import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { fetchCrowdsecMetricsSamples } from '../../metrics';

test('an error response whose body never ends does not hold up a request with TLS settings', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-metrics-'));
  const caFile = path.join(dir, 'ca.pem');
  // The settings alone create the separate connection pool; the server itself needs no TLS.
  writeFileSync(caFile, '');
  const server = http.createServer((_request, response) => {
    response.writeHead(500);
    response.write('partial error page');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/metrics`;
    await expect(fetchCrowdsecMetricsSamples({ url, timeoutMs: 1_000, tls: { caFile } })).rejects.toThrow('HTTP 500');
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 5_000);
