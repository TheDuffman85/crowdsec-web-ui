import { getEventListeners, once } from 'node:events';
import net from 'node:net';
import { afterEach, expect, test, vi } from 'vitest';
import { DEFAULT_MQTT_CONNECTION } from '../../../shared/mqtt';
import { openMqttLink } from '../../mqtt/client';

// With the real library, because what happens when a connection ends depends on it.

let server: net.Server | null = null;
afterEach(() => { vi.useRealTimers(); server?.close(); server = null; });

/** Accepts every client, and then never answers anything. */
async function startSilentBroker() {
  const sockets: net.Socket[] = [];
  server = net.createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => {});
    socket.once('data', () => socket.write(Buffer.from([0x20, 0x02, 0x00, 0x00])));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as net.AddressInfo;
  return { sockets, connection: { ...DEFAULT_MQTT_CONNECTION, url: `mqtt://127.0.0.1:${port}`, password: '' } };
}
const lookup = (() => {}) as never;

test('ends the connection of a broker that never confirms a message', async () => {
  const { sockets, connection } = await startSilentBroker();
  const link = await openMqttLink(connection, { lookup });
  void link.publish([{ topic: 'alerts', payload: '1', retain: false }]).catch(() => {});
  const gone = once(sockets[0], 'close');
  await link.close();
  await link.closed;
  await gone;
});

test('resets the connection when a message is not confirmed in time', async () => {
  const { sockets, connection } = await startSilentBroker();
  const link = await openMqttLink(connection, { lookup });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const gone = once(sockets[0], 'close');
  const failed = expect(link.publish([{ topic: 'alerts', payload: '1', retain: false }])).rejects.toThrow('did not confirm a message in time');
  await vi.advanceTimersByTimeAsync(10_000);
  await failed;
  await expect(link.closed).resolves.toMatchObject({ message: 'The MQTT broker did not confirm a message in time' });
  await gone;
  // There is nothing left to sign off from.
  await link.close();
});

test('leaves nothing on the signal after an attempt', async () => {
  const { connection } = await startSilentBroker();
  const { signal } = new AbortController();
  const link = await openMqttLink(connection, { lookup, signal });
  await link.close();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await expect(openMqttLink({ ...connection, url: 'mqtt://127.0.0.1:1' }, { lookup, signal })).rejects.toThrow('ECONNREFUSED');
  }
  expect(getEventListeners(signal, 'abort')).toEqual([]);
});
