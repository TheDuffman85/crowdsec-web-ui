import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  DEFAULT_HEALTHCHECK_PORT,
  HEALTHCHECK_PORT_FILE_ENV,
  checkHealth,
  parsePort,
  resolveHealthCheckPort,
  writeHealthPortFile,
} from '../../container-health';

describe('container health check', () => {
  let directory: string;
  let portFile: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crowdsec-web-ui-health-'));
    portFile = path.join(directory, 'port');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  test('accepts only whole TCP port numbers', () => {
    expect(parsePort('8080\n')).toBe(8080);
    expect(parsePort(' 1 ')).toBe(1);
    expect(parsePort('65535')).toBe(65_535);
    for (const value of [undefined, '', '0', '65536', '-1', '80.5', '0x50', 'abc']) {
      expect(parsePort(value)).toBeNull();
    }
  });

  test('reads back the port the server recorded, ahead of the environment', () => {
    writeHealthPortFile(8443, portFile);

    expect(fs.readFileSync(portFile, 'utf8')).toBe('8443\n');
    expect(fs.readdirSync(directory)).toEqual(['port']);
    expect(resolveHealthCheckPort({ [HEALTHCHECK_PORT_FILE_ENV]: portFile, CONFIG_SERVER_PORT: '9000' })).toBe(8443);
  });

  test('replaces a port recorded by an earlier start', () => {
    writeHealthPortFile(8443, portFile);
    writeHealthPortFile(9443, portFile);

    expect(resolveHealthCheckPort({ [HEALTHCHECK_PORT_FILE_ENV]: portFile })).toBe(9443);
  });

  test('writes nothing when no port file is configured', () => {
    writeHealthPortFile(8443, undefined);

    expect(fs.readdirSync(directory)).toEqual([]);
  });

  test('warns instead of failing when the port file cannot be written', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(() => writeHealthPortFile(8443, path.join(directory, 'missing', 'port'))).not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not write the health-check port file'));
    expect(fs.readdirSync(directory)).toEqual([]);
  });

  test('falls back to CONFIG_SERVER_PORT, then PORT, then 3000', () => {
    const missing = { [HEALTHCHECK_PORT_FILE_ENV]: portFile };
    expect(resolveHealthCheckPort({ ...missing, CONFIG_SERVER_PORT: '9000', PORT: '9100' })).toBe(9000);
    expect(resolveHealthCheckPort({ ...missing, PORT: '9100' })).toBe(9100);
    expect(resolveHealthCheckPort(missing)).toBe(DEFAULT_HEALTHCHECK_PORT);
    expect(resolveHealthCheckPort({})).toBe(DEFAULT_HEALTHCHECK_PORT);

    fs.writeFileSync(portFile, 'garbage');
    expect(resolveHealthCheckPort({ ...missing, PORT: '9100' })).toBe(9100);
  });

  describe('against a running server', () => {
    let server: http.Server;
    let status: number;

    beforeEach(async () => {
      status = 200;
      server = http.createServer((request, response) => {
        response.statusCode = request.url === '/api/health' ? status : 404;
        response.end('{}');
      });
      await new Promise<void>((resolve) => server.listen(0, resolve));
      writeHealthPortFile((server.address() as AddressInfo).port, portFile);
    });

    afterEach(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    test('passes on the recorded port and fails when the endpoint is not ok', async () => {
      const env = { [HEALTHCHECK_PORT_FILE_ENV]: portFile };
      await expect(checkHealth(env)).resolves.toBe(true);

      status = 503;
      await expect(checkHealth(env)).resolves.toBe(false);
    });

    test('fails when nothing listens on the port', async () => {
      const port = (server.address() as AddressInfo).port;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server = http.createServer();
      await new Promise<void>((resolve) => server.listen(0, resolve));

      await expect(checkHealth({ [HEALTHCHECK_PORT_FILE_ENV]: '', PORT: String(port) })).resolves.toBe(false);
    });
  });
});
