import crypto from 'node:crypto';
import type { MqttSettingsResponse, MqttTestResponse } from '../../shared/mqtt';
import { getAppName } from '../branding';
import { createLookbackCondition, getLongestLookback } from '../app/lookback';
import type { RuntimeConfig } from '../config';
import type { CrowdsecDatabase } from '../database';
import type { NotificationOutboundGuard } from '../notifications/outbound-guard';
import type { NotificationSecretStore } from '../notifications/secret-store';
import type { DatabaseQueryWorker } from '../query-worker-client';
import type { DatabaseWrite } from '../sync-worker-client';
import { describeMqttError, openMqttLink, type MqttConnectionConfig, type MqttLink, type MqttMessage, type MqttOpen, type MqttOpenOptions } from './client';
import { collectDashboardData, type DashboardData } from './dashboard-data';
import { buildMessages, getPublishedScopes, getStatusTopic, isDashboardTopic } from './messages';
import { migrateMqttDestinations } from './migration';
import {
  MqttSettingsError, createMqttSettingsStore, readConnectionInput, readHomeAssistantInput, readPublishingInput,
  type MqttCleanup, type MqttDocument,
} from './settings';

const RECONNECT_MS = 5_000;
// Decisions also expire, and alerts also leave the lookback period, without a change of the cache.
const REFRESH_INTERVAL_MS = 60_000;
const CLEANUP_RETRY_MS = 60 * 60_000;
// A broker that is gone for good must not be asked forever.
const CLEANUP_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
const CLEANUP_CONNECT_TIMEOUT_MS = 5_000;
const PROBE_TIMEOUT_MS = 10_000;
// Between two addresses of a broker, such as the nodes of a cluster, messages can take a while.
const PROBE_GRACE_MS = 10_000;

export interface MqttServiceOptions {
  config: Pick<RuntimeConfig, 'instances' | 'lookbackMs' | 'lookbackPeriod' | 'simulationsEnabled' | 'version'>;
  database: CrowdsecDatabase;
  secretStore: NotificationSecretStore;
  outboundGuard: Pick<NotificationOutboundGuard, 'assertUrlAllowed' | 'lookup'>;
  queryWorker: Pick<DatabaseQueryWorker, 'all'>;
  writeDatabase: DatabaseWrite;
  /** Whether the cache has the whole history of these instances. */
  isComplete: (instanceIds: string[]) => boolean;
  /** Keeps the cache from changing until the returned function is called. */
  acquireRead: () => Promise<() => void>;
  open?: MqttOpen;
}

export interface MqttService {
  start: () => void;
  stop: () => Promise<void>;
  settings: () => MqttSettingsResponse;
  updateSettings: (input: unknown) => Promise<void>;
  /** Turns MQTT off without losing its settings, and on again. */
  setEnabled: (enabled: unknown) => Promise<void>;
  removeSettings: () => Promise<void>;
  test: (input: unknown) => Promise<MqttTestResponse>;
  /** Why nothing is sent although a broker is set up, or null while MQTT is turned on. */
  describeTurnedOff: () => string | null;
  /** Why notifications cannot be sent to a topic, or null if they can. */
  checkNotificationTopic: (topic: string) => string | null;
  /** Publishes a notification. */
  publish: (message: MqttMessage) => Promise<void>;
  /** Publishes what has changed in the cache. */
  refresh: () => void;
}

/** The permanent connection, which is open while dashboard data is published. */
interface Session {
  /** What it was opened with; it has to be opened again when that changes. */
  signature: string;
  connection: MqttConnectionConfig;
  statusTopic: string;
  link: MqttLink | null;
  error: string | null;
  abort: AbortController;
  /** Topic -> what was last published there since connecting. */
  sent: Map<string, string>;
  done: Promise<void>;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener('abort', done);
  });
}

/** The address for the log, without a path or query, which can hold secrets. */
function loggableAddress(url: string): string {
  const { protocol, host } = new URL(url);
  return `${protocol}//${host}`;
}

function sameLogin(one: MqttConnectionConfig, other: MqttConnectionConfig): boolean {
  return one.url === other.url && one.username === other.username && one.password === other.password;
}

/** Owns the broker: its settings, the connection, and what is published there. */
export function createMqttService(options: MqttServiceOptions): MqttService {
  const { config, database, outboundGuard, writeDatabase } = options;
  const openLink = options.open ?? openMqttLink;
  const store = createMqttSettingsStore(database, options.secretStore);
  const migrate = () => migrateMqttDestinations({ database, secretStore: options.secretStore, store });
  migrate();

  let started = false;
  let session: Session | null = null;
  let queue: Promise<void> = Promise.resolve();
  let refreshQueued = false;
  let cleanupTimer: ReturnType<typeof setTimeout> | null = null;
  const shortLivedClientIds = new Set<string>();

  /** Runs one after the other whatever changes the connection or the broker. */
  function enqueue(task: () => Promise<void>): Promise<void> {
    queue = queue.then(task).catch((error) => {
      if (started) console.warn(`[mqtt] Could not update the broker: ${describeMqttError(error)}`);
    });
    return queue;
  }

  /** Counts up when MQTT is turned off or on or gets another connection. What was connecting before that must not send. */
  let connectionVersion = 0;
  const change = (update: (document: MqttDocument) => MqttDocument) => writeDatabase(() => {
    const before = store.get();
    store.save(update(before));
    const after = store.get();
    if (after.enabled !== before.enabled || JSON.stringify(after.connection) !== JSON.stringify(before.connection)) connectionVersion += 1;
  });

  async function open(connection: MqttConnectionConfig, openOptions: MqttOpenOptions = {}): Promise<MqttLink> {
    await outboundGuard.assertUrlAllowed(connection.url, 'MQTT broker URL');
    return openLink(connection, { lookup: outboundGuard.lookup, ...openOptions });
  }

  /** Connects for one task. */
  async function withLink<T>(connection: MqttConnectionConfig, run: (link: MqttLink) => Promise<T>): Promise<T> {
    // A broker disconnects a client when another one connects with the same client ID.
    let { clientId } = connection;
    for (let number = 2; clientId && (clientId === session?.connection.clientId || shortLivedClientIds.has(clientId)); number += 1) {
      clientId = `${connection.clientId}-${number}`;
    }
    shortLivedClientIds.add(clientId);
    try {
      const link = await open({ ...connection, clientId });
      try {
        return await run(link);
      } finally {
        await link.close();
      }
    } finally {
      shortLivedClientIds.delete(clientId);
    }
  }

  // --- What is published ---

  function signatureOf({ enabled, connection, publishing }: MqttDocument): string | null {
    return enabled && connection && publishing.enabled ? JSON.stringify([connection, publishing.baseTopic]) : null;
  }

  function buildAll(document: MqttDocument, dataOf: (index: number) => DashboardData | null) {
    const parts = getPublishedScopes(document, config.instances).map((scope, index) => buildMessages({
      document: document.homeAssistant.name
        ? document
        : { ...document, homeAssistant: { ...document.homeAssistant, name: getAppName(database) } },
      scope,
      data: dataOf(index),
      version: config.version,
      period: getLongestLookback(config, scope.instanceIds).period,
    }));
    return {
      topics: [getStatusTopic(document), ...parts.flatMap((part) => part.topics)],
      messages: parts.flatMap((part) => part.messages),
    };
  }

  /** The data of each scope, or null for one whose instances are not completely in the cache yet. */
  async function readData(document: MqttDocument): Promise<Array<DashboardData | null>> {
    const release = await options.acquireRead();
    try {
      const data: Array<DashboardData | null> = [];
      for (const { instanceIds } of getPublishedScopes(document, config.instances)) {
        // Until then, the broker keeps the last numbers instead of ones that are too low.
        data.push(!options.isComplete(instanceIds) ? null : await collectDashboardData({
          queryWorker: options.queryWorker,
          publishing: document.publishing,
          instanceIds,
          createLookback: (now) => createLookbackCondition(config, instanceIds, now),
          simulationsEnabled: config.simulationsEnabled,
        }));
      }
      return data;
    } finally {
      release();
    }
  }

  function listDestinations(): Array<{ name: string; isOn: boolean; topic: string; isRetained: boolean }> {
    return database.listNotificationChannels().filter(({ type }) => type === 'mqtt').flatMap((row) => {
      try {
        const { config: { topic, retainEvents } } = options.secretStore.parseConfig(String(row.config_json || '{}'));
        return [{ name: String(row.name), isOn: row.enabled === 1, topic: String(topic), isRetained: retainEvents === true }];
      } catch {
        return [];
      }
    });
  }

  /** Removes old dashboard data, but not from a topic that a destination has taken over since. One that is turned off sends nothing there. */
  async function removeRetained(link: MqttLink, topics: string[]): Promise<void> {
    const taken = new Set(listDestinations().filter(({ isOn, isRetained }) => isOn && isRetained).map(({ topic }) => topic));
    await link.publish(topics.filter((topic) => !taken.has(topic)).map((topic) => ({ topic, payload: '', retain: true })));
  }

  async function synchronize(): Promise<void> {
    const current = session;
    const link = current?.link;
    const document = store.get();
    if (!current || !link || current.signature !== signatureOf(document)) return;
    const isOutdated = () => current.abort.signal.aborted || current.link !== link || store.get() !== document;

    let data: Array<DashboardData | null> = [];
    try {
      data = await readData(document);
    } catch (error) {
      console.warn(`[mqtt] Could not read the dashboard data: ${describeMqttError(error)}`);
    }
    // Another run follows a change of the settings or a new connection.
    if (isOutdated()) return;

    const { topics, messages } = buildAll(document, (index) => data[index] ?? null);
    const outdated = document.topics.filter((topic) => !topics.includes(topic));
    const isNew = topics.some((topic) => !document.topics.includes(topic));
    // Remembered before they are published, so that none is forgotten when this is interrupted.
    if (isNew) {
      await change((latest) => (latest === document ? { ...latest, topics: [...new Set([...latest.topics, ...topics])] } : latest));
      // The settings changed at the same moment, and these topics may belong to the old broker.
      if (topics.some((topic) => !store.get().topics.includes(topic))) return;
    }

    await removeRetained(link, outdated);
    for (const topic of outdated) current.sent.delete(topic);
    if (outdated.length > 0) {
      await change((latest) => ({ ...latest, topics: latest.topics.filter((topic) => !outdated.includes(topic)) }));
    }

    const status = { topic: current.statusTopic, payload: 'online', retain: true };
    for (const message of [...messages, status]) {
      if (current.sent.get(message.topic) === message.payload) continue;
      // Each one waits for the broker, and MQTT or publishing may have been turned off by now.
      if (current.abort.signal.aborted || current.signature !== signatureOf(store.get())) return;
      await link.publish([message]);
      current.sent.set(message.topic, message.payload);
    }
  }

  function refresh(): void {
    if (!started || refreshQueued || !session?.link) return;
    refreshQueued = true;
    void enqueue(() => {
      refreshQueued = false;
      return synchronize();
    });
  }

  const TOPIC_IN_USE = 'is used for the published dashboard data. Choose another one.';

  const describeTurnedOff = () => {
    const { enabled, connection } = store.get();
    return connection && !enabled ? 'MQTT is turned off. Turn it on under Settings → Integrations.' : null;
  };

  /** The connection to send with. Throws if there is none, or MQTT is turned off. */
  function requireConnection(): MqttConnectionConfig {
    const { connection } = store.get();
    if (!connection) throw new Error('MQTT is not set up. Do that under Settings → Integrations.');
    const turnedOff = describeTurnedOff();
    if (turnedOff) throw new Error(turnedOff);
    return connection;
  }

  /** The name of a destination that is turned on and would overwrite dashboard data. */
  function findOverlappingDestination(document: MqttDocument): string | null {
    return listDestinations().find(({ isOn, topic }) => isOn && isDashboardTopic(document, topic))?.name ?? null;
  }

  // --- The permanent connection ---

  function openSession(document: MqttDocument, signature: string): Session {
    const opened: Session = {
      signature,
      connection: document.connection!,
      statusTopic: getStatusTopic(document),
      link: null,
      error: null,
      abort: new AbortController(),
      sent: new Map(),
      done: Promise.resolve(),
    };
    opened.done = keepConnected(opened);
    return opened;
  }

  async function keepConnected(current: Session): Promise<void> {
    const { signal } = current.abort;
    const refreshTimer = setInterval(refresh, REFRESH_INTERVAL_MS);
    refreshTimer.unref?.();
    signal.addEventListener('abort', () => clearInterval(refreshTimer));
    const fail = (message: string) => {
      // It is tried again every few seconds.
      if (message !== current.error) console.warn(`[mqtt] Not connected to ${loggableAddress(current.connection.url)}: ${message}`);
      current.error = message;
    };
    while (!signal.aborted) {
      try {
        const link = await open(current.connection, {
          // The broker publishes this when the web UI is gone, so that nothing looks up to date.
          will: { topic: current.statusTopic, payload: 'offline' },
          signal,
        });
        if (signal.aborted) {
          await link.close();
          return;
        }
        console.log(`[mqtt] Connected to ${loggableAddress(current.connection.url)}.`);
        current.sent.clear();
        current.link = link;
        current.error = null;
        void enqueue(synchronize);
        // Some may have waited for this connection.
        if (store.get().cleanups.length > 0) void enqueue(cleanUp);
        const reason = await link.closed;
        current.link = null;
        if (!signal.aborted) fail(reason ? describeMqttError(reason) : 'The MQTT broker closed the connection');
      } catch (error) {
        if (!signal.aborted) fail(describeMqttError(error));
      }
      await pause(RECONNECT_MS, signal);
    }
  }

  async function closeSession(current: Session): Promise<void> {
    const { link } = current;
    current.abort.abort();
    if (link) {
      // Signing off keeps the broker from publishing this by itself.
      await Promise.race([
        link.publish([{ topic: current.statusTopic, payload: 'offline', retain: true }]).catch(() => {}),
        new Promise((resolve) => { setTimeout(resolve, 2_000).unref?.(); }),
      ]);
      await link.close();
    }
    await current.done;
  }

  /** Makes the connection match the settings. */
  async function apply(): Promise<void> {
    if (session && session.signature !== signatureOf(store.get())) {
      const previous = session;
      session = null;
      await closeSession(previous);
    }
    if (!started) return;
    const signature = signatureOf(store.get());
    if (signature && !session) {
      const statusTopic = getStatusTopic(store.get());
      // The broker may publish the will at any time from now on.
      if (!store.get().topics.includes(statusTopic)) {
        await change((latest) => ({ ...latest, topics: [...latest.topics, statusTopic] }));
      }
      if (started && signature === signatureOf(store.get())) session = openSession(store.get(), signature);
    }
    await synchronize();
    await cleanUp();
  }

  // --- Removing what is no longer published ---

  /** Moves what is on the broker now to the cleanups, before nothing or another broker is used. */
  function withLeftovers(document: MqttDocument): MqttDocument {
    const { connection, topics } = document;
    if (!connection || topics.length === 0) return document;
    return {
      ...document,
      topics: [],
      cleanups: [...document.cleanups, { connection, topics, createdAt: new Date().toISOString() }],
    };
  }

  /**
   * Whether two connections lead to the same broker, which can have several addresses. Both send a
   * message and listen: the brokers are different if both get their own message, but neither gets the
   * other one for a while. Null if that is not certain, for example because a login may not listen.
   */
  async function isSameBroker(own: MqttLink, other: MqttLink, topic: string): Promise<boolean | null> {
    const token = crypto.randomUUID();
    let finish = (_result: boolean | null) => {};
    const result = new Promise<boolean | null>((resolve) => { finish = resolve; });
    let timer = setTimeout(() => finish(null), PROBE_TIMEOUT_MS);
    const waiting = new Set([own, other]);
    const stops: Array<() => void> = [];
    try {
      for (const link of [own, other]) {
        void link.closed.then(() => finish(null));
        stops.push(await link.subscribe(topic, (payload) => {
          if (payload === `${token}:${link === own ? 'other' : 'own'}`) finish(true);
          if (payload !== `${token}:${link === own ? 'own' : 'other'}` || !waiting.delete(link) || waiting.size > 0) return;
          clearTimeout(timer);
          timer = setTimeout(() => finish(false), PROBE_GRACE_MS);
        }));
      }
      await own.publish([{ topic, payload: `${token}:own`, retain: false }]);
      await other.publish([{ topic, payload: `${token}:other`, retain: false }]);
      return await result;
    } finally {
      clearTimeout(timer);
      for (const stop of stops) stop();
    }
  }

  /** Removes what was left on a broker. False if that has to wait. */
  async function cleanUpBroker(cleanup: MqttCleanup): Promise<boolean> {
    const document = store.get();
    const current = session;
    const used = new Set(current ? [...document.topics, ...buildAll(document, () => null).topics] : []);
    const unused = cleanup.topics.filter((topic) => !used.has(topic));
    const isOverlapping = unused.length < cleanup.topics.length;
    // Without a connection, nobody knows whether these are the topics that are used now.
    if (isOverlapping && !current?.link) return false;

    if (current?.link && sameLogin(current.connection, cleanup.connection)) {
      await removeRetained(current.link, unused);
      return true;
    }
    return withLink({
      ...cleanup.connection,
      connectTimeoutMs: Math.min(cleanup.connection.connectTimeoutMs, CLEANUP_CONNECT_TIMEOUT_MS),
      // Whatever is published after this must come later on the broker as well.
      qos: 1,
    }, async (link) => {
      let topics = cleanup.topics;
      if (isOverlapping) {
        const isSame = cleanup.connection.url === current!.connection.url
          || await isSameBroker(current!.link!, link, `${current!.statusTopic}/probe`);
        if (isSame === null) return false;
        // Home Assistant would forget the entities if they were removed and added again.
        if (isSame) topics = unused;
      }
      await removeRetained(link, topics);
      if (isOverlapping && topics !== unused) {
        // Should the brokers have been the same after all, this brings everything back.
        current!.sent.clear();
        refresh();
      }
      return true;
    });
  }

  async function cleanUp(): Promise<void> {
    if (cleanupTimer) clearTimeout(cleanupTimer);
    cleanupTimer = null;
    for (const cleanup of store.get().cleanups) {
      if (!started) return;
      // The settings have changed since. Applying them cleans up as well, and only then is it known what is still used.
      if ((session?.signature ?? null) !== signatureOf(store.get())) return;
      const address = loggableAddress(cleanup.connection.url);
      let isDone = !(Date.now() - Date.parse(cleanup.createdAt) < CLEANUP_MAX_AGE_MS);
      if (isDone) {
        console.warn(`[mqtt] Giving up on removing old data from ${address}.`);
      } else {
        try {
          isDone = await cleanUpBroker(cleanup);
        } catch (error) {
          console.warn(`[mqtt] Could not remove old data from ${address} yet: ${describeMqttError(error)}`);
        }
      }
      if (isDone) await change((latest) => ({ ...latest, cleanups: latest.cleanups.filter((entry) => entry !== cleanup) }));
    }
    if (started && store.get().cleanups.length > 0) {
      cleanupTimer = setTimeout(() => void enqueue(cleanUp), CLEANUP_RETRY_MS);
      cleanupTimer.unref?.();
    }
  }

  return {
    start() {
      if (started) return;
      started = true;
      void enqueue(apply);
    },
    async stop() {
      started = false;
      if (cleanupTimer) clearTimeout(cleanupTimer);
      const current = session;
      session = null;
      if (current) await closeSession(current);
      await queue;
    },
    settings() {
      const document = store.get();
      const { enabled, connection, publishing, homeAssistant } = document;
      // Until a change is applied, the connection is still the previous one.
      const current = session?.signature === signatureOf(document) ? session : null;
      const { password, ...visible } = connection ?? { password: '' };
      return {
        enabled,
        connection: connection ? { ...(visible as Omit<MqttConnectionConfig, 'password'>), passwordStored: Boolean(password) } : null,
        publishing,
        homeAssistant: { ...homeAssistant, name: homeAssistant.name || getAppName(database) },
        status: !enabled || !publishing.enabled || !connection ? 'idle' : current?.link ? 'connected' : 'disconnected',
        error: current?.error ?? null,
      };
    },
    async updateSettings(input) {
      const body = (input ?? {}) as Record<string, unknown>;
      await change((document) => {
        const connection = readConnectionInput(body.connection, document.connection);
        const publishing = body.publishing === undefined
          ? document.publishing
          : readPublishingInput(body.publishing, config.instances.map(({ id }) => id), document.publishing.instanceIds ?? []);
        const homeAssistant = body.homeAssistant === undefined ? document.homeAssistant : readHomeAssistantInput(body.homeAssistant);
        if (homeAssistant.enabled && !publishing.enabled) {
          throw new MqttSettingsError('Home Assistant needs publishing to be turned on');
        }
        const isLeft = connection.url !== document.connection?.url || !publishing.enabled;
        // The first broker is used right away, even if an earlier one was turned off before it was removed.
        const enabled = document.connection ? document.enabled : true;
        const next = { ...(isLeft ? withLeftovers(document) : document), enabled, connection, publishing, homeAssistant };
        const overlapping = findOverlappingDestination(next);
        if (overlapping !== null) throw new MqttSettingsError(`The topic of the notification destination "${overlapping}" ${TOPIC_IN_USE}`);
        return next;
      });
      // Destinations that could not be moved before can be compared with this broker now.
      await writeDatabase(migrate);
      void enqueue(apply);
    },
    async setEnabled(enabled) {
      if (typeof enabled !== 'boolean') throw new MqttSettingsError('enabled must be a boolean');
      await change((document) => {
        if (!document.connection) throw new MqttSettingsError('MQTT is not set up');
        return { ...(enabled ? document : withLeftovers(document)), enabled };
      });
      void enqueue(apply);
    },
    async removeSettings() {
      await change((document) => ({
        ...withLeftovers(document),
        connection: null,
        publishing: { ...document.publishing, enabled: false },
        homeAssistant: { ...document.homeAssistant, enabled: false },
      }));
      void enqueue(apply);
    },
    async test(input) {
      const connection = readConnectionInput(input, store.get().connection);
      try {
        await withLink(connection, async () => {});
        return { success: true };
      } catch (error) {
        return { success: false, error: describeMqttError(error) };
      }
    },
    describeTurnedOff,
    checkNotificationTopic: (topic) => (isDashboardTopic(store.get(), topic) ? `The topic "${topic}" ${TOPIC_IN_USE}` : null),
    async publish(message) {
      const problem = this.checkNotificationTopic(message.topic);
      if (problem) throw new Error(problem);
      const connection = requireConnection();
      if (session?.link && JSON.stringify(session.connection) === JSON.stringify(connection)) {
        await session.link.publish([message]);
        return;
      }
      const version = connectionVersion;
      await withLink(connection, (link) => {
        // It may have been turned off, removed, or replaced while this connected, even if it is on again by now.
        requireConnection();
        if (version !== connectionVersion) throw new Error('The MQTT settings were changed before this was sent.');
        return link.publish([message]);
      });
    },
    refresh,
  };
}
