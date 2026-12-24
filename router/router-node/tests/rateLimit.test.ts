/**
 * The per-IP request limit counts the right address: the one a trusted proxy
 * reports, or else the one the connection comes from.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import express from 'express';

const LIMIT = 200;
const PROXY = '127.0.0.1';

let server: http.Server;
let peer = PROXY; // where the next connection appears to come from

before(async () => {
  delete process.env.TRUSTED_PROXIES;
  // Loaded here because config reads the environment on import.
  const { installRateLimit } = await import('../src/middleware/rateLimit');
  const app = express();
  installRateLimit(app);
  app.get('/', (_req, res) => { res.end(); });
  server = http.createServer(app);
  server.on('connection', (socket) =>
    Object.defineProperty(socket, 'remoteAddress', { value: peer })
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});
after(() => server.close());

/** One request on a new connection from `from`; resolves to the status code. */
function request(from: string, forwardedFor?: string): Promise<number> {
  peer = from;
  return new Promise((resolve, reject) => {
    http.get({
      port: (server.address() as AddressInfo).port,
      host: '127.0.0.1',
      agent: false,
      headers: forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor },
    }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    }).on('error', reject);
  });
}

/** Use up one client's allowance; every request in it must pass. */
async function exhaust(from: string, forwardedFor: (i: number) => string | undefined) {
  for (let i = 0; i < LIMIT; i++) assert.equal(await request(from, forwardedFor(i)), 200);
}

test('direct caller: a changed X-Forwarded-For gives no new allowance', async () => {
  const caller = '203.0.113.1';
  await exhaust(caller, (i) => `198.51.100.${i}`);
  assert.equal(await request(caller, '198.51.100.250'), 429);
  assert.equal(await request(caller), 429);
  assert.equal(await request('203.0.113.2'), 200, 'another caller is not affected');
});

test('behind the proxy: each client has its own allowance', async () => {
  await exhaust(PROXY, () => '192.0.2.1');
  assert.equal(await request(PROXY, '192.0.2.1'), 429);
  assert.equal(await request(PROXY, '192.0.2.2'), 200);
  assert.equal(await request('::ffff:127.0.0.1', '192.0.2.1'), 429, 'same proxy, dual-stack socket');
  assert.equal(await request('::1', '192.0.2.1'), 429, 'same proxy over IPv6');
});

test('behind a proxy that appends: the address it added counts, not the client\'s own', async () => {
  await exhaust(PROXY, (i) => `198.51.100.${i}, 192.0.2.3`);
  assert.equal(await request(PROXY, '198.51.100.250, 192.0.2.3'), 429);
});
