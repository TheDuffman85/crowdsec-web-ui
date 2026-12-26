import type { IClientOptions, MqttClient } from 'mqtt';
import net, { type LookupFunction } from 'node:net';
import type { MqttConnectionSettings } from '../../shared/mqtt';

export type MqttConnectionConfig = MqttConnectionSettings & { password: string };

export interface MqttMessage {
  topic: string;
  payload: string;
  retain: boolean;
}

export interface MqttOpenOptions {
  /** What the broker publishes, retained, when this client is gone without signing off. */
  will?: { topic: string; payload: string };
  /** Resolves the broker host for the socket, e.g. to restrict which addresses may be reached. */
  lookup?: LookupFunction;
  /** Gives up connecting. */
  signal?: AbortSignal;
}

/** An open connection. It is never reopened: whoever needs it for longer opens a new one. */
export interface MqttLink {
  /** Ends the connection if the broker does not confirm a message in time. */
  publish: (messages: MqttMessage[]) => Promise<void>;
  /** Passes on what arrives on a topic until the returned function is called. */
  subscribe: (topic: string, onMessage: (payload: string) => void) => Promise<() => void>;
  /** Resolves once the connection is gone, with the reason if there is one. */
  closed: Promise<Error | null>;
  /** Signs off, so that the broker does not publish the will. */
  close: () => Promise<void>;
}

export type MqttOpen = (connection: MqttConnectionConfig, options?: MqttOpenOptions) => Promise<MqttLink>;

// Without a limit, a broker that connects but never confirms anything would hold up everything after it.
const REQUEST_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 2_000;

/** What went wrong with a connection, in a form that helps to fix it. */
export function describeMqttError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  // Node reports a host with several addresses as an AggregateError without a message.
  const { code } = error as NodeJS.ErrnoException;
  return error.message || (typeof code === 'string' ? code : 'The connection failed');
}

function withTimeout(ms: number, message: string, run: (done: (error?: Error | null) => void) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    run((error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    });
  });
}

export const openMqttLink: MqttOpen = async (connection, { will, lookup, signal } = {}) => {
  // The MQTT library is only needed once a broker is used.
  const { default: mqtt } = await import('mqtt');
  signal?.throwIfAborted();

  const options: IClientOptions = {
    username: connection.username || undefined,
    password: connection.password || undefined,
    clientId: connection.clientId || undefined,
    keepalive: connection.keepaliveSeconds,
    connectTimeout: connection.connectTimeoutMs,
    // Reconnecting by itself would skip the lookup, and keep an address that may be outdated.
    reconnectPeriod: 0,
    clean: true,
    ...(will ? { will: { topic: will.topic, payload: Buffer.from(will.payload), retain: true, qos: connection.qos } } : {}),
  };
  const url = new URL(connection.url);
  const client: MqttClient = lookup && url.protocol === 'mqtt:'
    // The library does not pass a lookup to plain TCP sockets, and would only try one address of the host.
    ? new mqtt.MqttClient(() => net.connect({
      host: url.hostname.replace(/^\[(.*)\]$/, '$1'), port: Number(url.port) || 1883, lookup,
    }), options)
    // TLS and WebSocket sockets resolve through the lookup and still verify the broker's hostname.
    : mqtt.connect(connection.url, { ...options, ...(lookup ? { lookup, wsOptions: { lookup } } : {}) } as IClientOptions);
  let failure: Error | null = null;
  // Stays for good: an error without a listener would stop the process.
  client.on('error', (error) => { failure = error; });
  const closed = new Promise<Error | null>((resolve) => client.on('close', () => resolve(failure)));

  let onAbort = () => {};
  try {
    await withTimeout(connection.connectTimeoutMs, 'The MQTT broker did not answer in time', (done) => {
      client.once('connect', () => done());
      client.once('error', done);
      client.once('close', () => done(new Error('The MQTT broker closed the connection or did not answer')));
      onAbort = () => done(new Error('Connecting was stopped'));
      signal?.addEventListener('abort', onAbort);
    });
  } catch (error) {
    client.end(true);
    throw error;
  } finally {
    // The signal outlives this attempt, and there can be many of them.
    signal?.removeEventListener('abort', onAbort);
  }

  let isClosed = false;
  client.on('close', () => { isClosed = true; });

  /** Without a confirmation, the library would keep the request for as long as the connection lasts. */
  const confirmed = async (what: string, run: (done: (error?: Error | null) => void) => void) => {
    let isAnswered = false;
    try {
      await withTimeout(REQUEST_TIMEOUT_MS, `The MQTT broker did not confirm ${what} in time`, (done) => run((error) => {
        isAnswered = true;
        done(error);
      }));
    } catch (error) {
      if (!isAnswered) {
        failure = error as Error;
        client.stream.destroy();
      }
      throw error;
    }
  };

  return {
    closed,
    async publish(messages) {
      for (const { topic, payload, retain } of messages) {
        await confirmed('a message', (done) => { client.publish(topic, payload, { qos: connection.qos, retain }, done); });
      }
    },
    async subscribe(topic, onMessage) {
      const listener = (received: string, payload: Buffer) => {
        if (received === topic) onMessage(payload.toString());
      };
      client.on('message', listener);
      const stop = () => {
        client.removeListener('message', listener);
        if (!isClosed) client.unsubscribe(topic, () => {});
      };
      try {
        await confirmed('a subscription', (done) => { client.subscribe(topic, { qos: 1 }, done); });
      } catch (error) {
        stop();
        throw error;
      }
      return stop;
    },
    async close() {
      if (isClosed) return;
      await withTimeout(CLOSE_TIMEOUT_MS, 'Closing took too long', (done) => { client.end(false, {}, done); })
        // Waiting for a missing confirmation, the library ignores another end(), even a forced one.
        .catch(() => { client.stream.destroy(); });
    },
  };
};
