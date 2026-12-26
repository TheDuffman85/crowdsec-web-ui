import type { MqttConnectionConfig, MqttMessage, MqttOpen } from '../../mqtt/client';

/** Stands in for the network with one broker, or several when `brokerOf` tells their addresses apart. */
export function createFakeBroker(brokerOf: (url: string) => string = () => 'broker', options: {
  /** How long messages take between two addresses of the same broker. */
  delayMs?: number;
  /** Whether a client at this address receives anything. */
  mayListen?: (url: string) => boolean;
} = {}) {
  const connections: MqttConnectionConfig[] = [];
  const messages: Array<MqttMessage & { broker: string }> = [];
  const retained = new Map<string, Map<string, string>>();
  const subscribers = new Set<{ broker: string; url: string; topic: string; onMessage: (payload: string) => void }>();
  const open = new Map<string, Set<(error: Error | null) => void>>();
  const down = new Set<string>();

  const retainedOn = (broker = 'broker') => {
    if (!retained.has(broker)) retained.set(broker, new Map());
    return retained.get(broker)!;
  };
  function receive(broker: string, message: MqttMessage, url = ''): void {
    messages.push({ ...message, broker });
    if (message.retain) {
      if (message.payload) retainedOn(broker).set(message.topic, message.payload);
      else retainedOn(broker).delete(message.topic);
    }
    for (const entry of subscribers) {
      if (entry.broker !== broker || entry.topic !== message.topic || options.mayListen?.(entry.url) === false) continue;
      if (options.delayMs && entry.url !== url) setTimeout(() => entry.onMessage(message.payload), options.delayMs);
      else entry.onMessage(message.payload);
    }
  }

  const connect: MqttOpen = async (connection, { will, signal } = {}) => {
    const broker = brokerOf(connection.url);
    await Promise.resolve();
    signal?.throwIfAborted();
    if (down.has(broker)) throw new Error('connect ECONNREFUSED');
    connections.push(connection);
    let end: (error: Error | null) => void = () => {};
    const closed = new Promise<Error | null>((resolve) => { end = resolve; });
    let isOpen = true;
    const drop = (error: Error | null) => {
      if (!isOpen) return;
      isOpen = false;
      open.get(broker)?.delete(drop);
      if (error && will) receive(broker, { ...will, retain: true });
      end(error);
    };
    if (!open.has(broker)) open.set(broker, new Set());
    open.get(broker)!.add(drop);
    return {
      closed,
      async publish(batch) {
        for (const message of batch) {
          if (!isOpen) throw new Error('client disconnecting');
          receive(broker, message, connection.url);
        }
      },
      async subscribe(topic, onMessage) {
        const entry = { broker, url: connection.url, topic, onMessage };
        subscribers.add(entry);
        return () => { subscribers.delete(entry); };
      },
      async close() { drop(null); },
    };
  };

  return {
    open: connect,
    /** Every connection that was made, in order. */
    connections,
    messages,
    /** What a new subscriber would get from the broker. */
    retained: retainedOn,
    openCount: (broker = 'broker') => open.get(broker)?.size ?? 0,
    /** Cuts all connections, and refuses new ones until `goUp`. */
    goDown(broker = 'broker') {
      down.add(broker);
      for (const drop of [...(open.get(broker) ?? [])]) drop(new Error('read ECONNRESET'));
    },
    goUp(broker = 'broker') { down.delete(broker); },
  };
}
