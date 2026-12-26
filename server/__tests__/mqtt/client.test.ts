import type { LookupAddress } from 'node:dns';
import { EventEmitter, once } from 'node:events';
import net from 'node:net';
import { afterEach, expect, test, vi } from 'vitest';
import mqtt from 'mqtt';
import { DEFAULT_MQTT_CONNECTION } from '../../../shared/mqtt';
import { describeMqttError, openMqttLink, type MqttConnectionConfig } from '../../mqtt/client';

vi.mock('mqtt', () => ({ default: { connect: vi.fn(), MqttClient: vi.fn() } }));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const connection: MqttConnectionConfig = {
  ...DEFAULT_MQTT_CONNECTION, url: 'mqtt://broker.example:1883', username: 'ops', password: 'secret', connectTimeoutMs: 1000,
};

type Done = (error?: Error) => void;

function createClient(answers = true) {
  const answer = (done: Done) => { if (answers) done(); };
  return Object.assign(new EventEmitter(), {
    publish: vi.fn((_topic: string, _payload: string, _options: object, done: Done) => answer(done)),
    subscribe: vi.fn((_topic: string, _options: object, done: Done) => answer(done)),
    unsubscribe: vi.fn(),
    stream: { destroy: vi.fn() },
    end: vi.fn((_force?: boolean, _options?: object, done?: Done) => { if (done) answer(done); }),
  });
}

function connectWith(client: EventEmitter, event = 'connect', ...args: unknown[]) {
  vi.mocked(mqtt.connect).mockImplementation(() => {
    queueMicrotask(() => client.emit(event, ...args));
    return client as unknown as ReturnType<typeof mqtt.connect>;
  });
}

test('publishes messages with the settings of the connection and signs off', async () => {
  const client = createClient();
  connectWith(client);
  const link = await openMqttLink(connection, { will: { topic: 'crowdsec/status', payload: 'offline' } });
  await link.publish([{ topic: 'one', payload: '1', retain: true }, { topic: 'two', payload: '2', retain: false }]);
  await link.close();

  expect(vi.mocked(mqtt.connect).mock.calls.at(-1)).toEqual(['mqtt://broker.example:1883', expect.objectContaining({
    username: 'ops', password: 'secret', clientId: undefined, keepalive: 60, reconnectPeriod: 0,
    will: { topic: 'crowdsec/status', payload: Buffer.from('offline'), retain: true, qos: 1 },
  })]);
  expect(client.publish.mock.calls.map(([topic, payload, options]) => [topic, payload, options])).toEqual([
    ['one', '1', { qos: 1, retain: true }], ['two', '2', { qos: 1, retain: false }],
  ]);
  expect(client.end).toHaveBeenCalledExactlyOnceWith(false, {}, expect.any(Function));
});

test('reports a login the broker refuses', async () => {
  const client = createClient();
  connectWith(client, 'error', new Error('Connection refused: Not authorized'));
  await expect(openMqttLink(connection)).rejects.toThrow('Connection refused: Not authorized');
  expect(client.end).toHaveBeenCalledExactlyOnceWith(true);
  // Late socket events must not become unhandled errors.
  client.emit('error', new Error('late socket failure'));
});

test('gives up on a broker that does not answer', async () => {
  vi.useFakeTimers();
  const client = createClient();
  connectWith(client, 'something-else');
  const failed = expect(openMqttLink(connection)).rejects.toThrow('did not answer in time');
  await vi.advanceTimersByTimeAsync(1000);
  await failed;
  expect(vi.getTimerCount()).toBe(0);
});

test('stops connecting when it is no longer needed', async () => {
  const client = createClient();
  connectWith(client, 'something-else');
  const abort = new AbortController();
  const failed = expect(openMqttLink(connection, { signal: abort.signal })).rejects.toThrow('Connecting was stopped');
  await vi.waitFor(() => expect(mqtt.connect).toHaveBeenCalled());
  abort.abort();
  await failed;
  expect(client.end).toHaveBeenCalledExactlyOnceWith(true);
});

test('gives up on a connected broker that never confirms a message or the end', async () => {
  vi.useFakeTimers();
  const client = createClient(false);
  connectWith(client);
  const link = await openMqttLink(connection);
  const failed = expect(link.publish([{ topic: 'alerts', payload: '', retain: false }])).rejects.toThrow('did not confirm a message in time');
  await vi.advanceTimersByTimeAsync(10_000);
  await failed;
  expect(client.stream.destroy).toHaveBeenCalledOnce();
  const closed = link.close();
  await vi.advanceTimersByTimeAsync(2_000);
  await closed;
  expect(client.stream.destroy).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

test('tells why a connection is gone', async () => {
  const client = createClient();
  connectWith(client);
  const link = await openMqttLink(connection);
  client.emit('error', new Error('read ECONNRESET'));
  client.emit('close');
  await expect(link.closed).resolves.toMatchObject({ message: 'read ECONNRESET' });
});

test('passes on messages of a topic until it is stopped', async () => {
  const client = createClient();
  connectWith(client);
  const link = await openMqttLink(connection);
  const received: string[] = [];
  const stop = await link.subscribe('probe', (payload) => received.push(payload));
  client.emit('message', 'probe', Buffer.from('one'));
  client.emit('message', 'other', Buffer.from('two'));
  stop();
  client.emit('message', 'probe', Buffer.from('three'));
  expect(received).toEqual(['one']);
  expect(client.unsubscribe).toHaveBeenCalledExactlyOnceWith('probe', expect.any(Function));
});

test('connects through the lookup that validates addresses', async () => {
  const server = net.createServer((socket) => socket.destroy()).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as net.AddressInfo;
  // Nothing listens on the first address of the host.
  const lookup = vi.fn((_host: string, _options: unknown, callback: (error: Error | null, addresses: LookupAddress[]) => void) => callback(null, [
    { address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 },
  ]));
  vi.mocked(mqtt.MqttClient).mockImplementation(function (buildStream: () => net.Socket) {
    const client = createClient();
    buildStream().once('connect', () => client.emit('connect')).on('error', (error) => client.emit('error', error));
    return client;
  } as never);
  await openMqttLink({ ...connection, url: `mqtt://broker.example:${port}` }, { lookup: lookup as never });
  expect(lookup).toHaveBeenCalledWith('broker.example', expect.anything(), expect.any(Function));
  server.close();

  // TLS checks the name of the broker, so it stays and the socket gets the lookup.
  connectWith(createClient());
  await openMqttLink({ ...connection, url: 'mqtts://broker.example' }, { lookup: lookup as never });
  expect(vi.mocked(mqtt.connect).mock.calls.at(-1)).toEqual(['mqtts://broker.example', expect.objectContaining({ lookup, wsOptions: { lookup } })]);
});

test('describes errors without a message by their code', () => {
  expect(describeMqttError(Object.assign(new AggregateError([]), { code: 'ECONNREFUSED' }))).toBe('ECONNREFUSED');
  expect(describeMqttError('refused')).toBe('refused');
});
