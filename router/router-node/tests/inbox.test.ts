/**
 * /v1/inbox answers only the owner of the inbox: a request must be signed by the
 * key in `recipient_did`, recent, and new. SpacetimeDB is a local stub that
 * answers the three procedures the way the module does;
 * scripts/test-spacetime.sh runs the same checks against the real module.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { generateKeyPairSync, sign } from 'node:crypto';
import express from 'express';
import { ChiClient, didFromPrivateKey } from '../../../sdk/src';

const MINUTE = 60_000;
const ROUTER = 'https://router.example';

let router: Server, database: Server, url: string;
let calls: string[] = [];
let used = new Set<string>();
let inbox: Array<{ id: string; to: string; read: boolean }> = [];

const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
    )
  );

const procedures: Record<string, (...args: any[]) => unknown> = {
  use_request: (signature) => !used.has(signature) && !!used.add(signature),
  list_inbox: (did, unreadOnly, after) => after === 'unknown' ? [1, []] : [0, [
    inbox
      .filter((m) => m.to === did && !(unreadOnly && m.read))
      .map((m) => [m.id, m.to, 'did:chi:a', 'AA', 'inform.x', 'application/json', '{"a":1}', 7, m.read]),
    false,
  ]],
  mark_inbox_read: (did, id) => {
    const message = inbox.find((m) => m.id === id && m.to === did);
    if (message) message.read = true;
    return !!message;
  },
};

before(async () => {
  database = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const name = req.url!.split('/').pop()!;
    calls.push(name);
    res.end(JSON.stringify([0, procedures[name](...JSON.parse(body))]));
  });
  process.env.SPACETIMEDB_URL = await listen(database);
  process.env.NODE_ENDPOINT_URL = ROUTER;

  // Loaded here because config reads the environment on import.
  const { inboxRouter } = await import('../src/routes/inbox');
  const app = express();
  app.use(express.json());
  app.use('/v1/inbox', inboxRouter);
  router = createServer(app);
  url = await listen(router);
});
after(() => {
  router.close();
  database.close();
});

function identity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const did = `did:chi:${Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('hex')}`;
  // A request is flat, so sorting its own keys makes it canonical (spec §6.6).
  const request = (action: string, fields: Record<string, unknown> = {}) => {
    const body: Record<string, unknown> = { action, router: ROUTER, recipient_did: did, created_at: Date.now(), ...fields };
    const canonical = JSON.stringify(body, Object.keys(body).sort());
    return { ...body, signature: sign(null, Buffer.from(canonical), privateKey).toString('hex') };
  };
  return { did, request };
}
const owner = identity();
const other = identity();

beforeEach(() => {
  calls = [];
  used = new Set();
  inbox = [
    { id: 'm1', to: owner.did, read: false },
    { id: 'm2', to: owner.did, read: false },
    { id: 'theirs', to: other.did, read: false },
  ];
});

async function post(route: 'list' | 'read', body: unknown) {
  const res = await fetch(`${url}/v1/inbox/${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}
const ids = (res: { body: any }) => res.body.messages.map((m: any) => m.message_id);

/** Both routes must refuse what `make` builds, before the inbox is touched. */
async function refused(status: number, error: string, make: (action: string) => unknown) {
  for (const route of ['list', 'read'] as const) {
    const res = await post(route, make(`inbox.${route}`));
    assert.deepEqual([res.status, res.body.error], [status, error], route);
  }
  assert.deepEqual(calls, []);
}

test('the owner lists its messages and marks one read', async () => {
  const first = await post('list', owner.request('inbox.list'));
  assert.equal(first.status, 200);
  assert.deepEqual(ids(first), ['m1', 'm2']);
  assert.deepEqual(first.body.messages[0], {
    message_id: 'm1', sender_did: 'did:chi:a', sender_type: 'AA', intent: 'inform.x',
    payload_type: 'application/json', payload_json: '{"a":1}', created_at: 7, read: false,
  });

  const read = await post('read', owner.request('inbox.read', { message_id: 'm1' }));
  assert.deepEqual([read.status, read.body], [200, { message_id: 'm1', read: true }]);
  assert.deepEqual(ids(await post('list', owner.request('inbox.list', { unread_only: true }))), ['m2']);
});

test('the SDK lists the inbox and marks a message read', async () => {
  const private_key = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }).d!;
  const key = Buffer.from(private_key, 'base64url').toString('hex');
  const did = await didFromPrivateKey(key);
  inbox.push({ id: 'sdk', to: did, read: false });
  const client = new ChiClient({ router_url: ROUTER, sender_did: did, private_key: key });

  // The client signs for ROUTER, the URL this router advertises; it listens on `url`.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => realFetch(String(input).replace(ROUTER, url), init);
  try {
    assert.deepEqual((await client.inbox.list()).messages.map((m) => m.message_id), ['sdk']);
    await client.inbox.markRead('sdk');
    assert.deepEqual(await client.inbox.list({ unread_only: true }), { messages: [], has_more: false });
    await assert.rejects(client.inbox.markRead('m1'), /404/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('another DID sees only its own inbox and cannot mark the message read', async () => {
  assert.deepEqual(ids(await post('list', other.request('inbox.list'))), ['theirs']);
  const read = await post('read', other.request('inbox.read', { message_id: 'm1' }));
  assert.deepEqual([read.status, read.body.error], [404, 'MESSAGE_NOT_FOUND']);
  assert.equal(inbox[0].read, false);
});

test('signed by another key: 400', () =>
  refused(400, 'SIGNATURE_INVALID', (action) =>
    other.request(action, { recipient_did: owner.did, message_id: 'm1' })));

test('unsigned: 400', () =>
  refused(400, 'SIGNATURE_INVALID', (action) => {
    const { signature: _, ...unsigned } = owner.request(action, { message_id: 'm1' });
    return unsigned;
  }));

test('changed after signing: 400', () =>
  refused(400, 'SIGNATURE_INVALID', (action) => ({ ...owner.request(action, { message_id: 'm1' }), message_id: 'm2' })));

test('older than 5 minutes, or that far in the future: 400', async () => {
  for (const offset of [-5 * MINUTE - 1000, 5 * MINUTE + 5000]) {
    await refused(400, 'REQUEST_EXPIRED', (action) =>
      owner.request(action, { created_at: Date.now() + offset, message_id: 'm1' }));
  }
  const recent = owner.request('inbox.list', { created_at: Date.now() - 4 * MINUTE });
  assert.equal((await post('list', recent)).status, 200);
});

test('created_at missing or not an integer: 400', async () => {
  for (const created_at of [undefined, null, '1788390000000', 1.5]) {
    await refused(400, 'INVALID_TIMESTAMP', (action) => owner.request(action, { created_at, message_id: 'm1' }));
  }
});

test('repeated: 409', async () => {
  for (const route of ['list', 'read'] as const) {
    const request = owner.request(`inbox.${route}`, { message_id: 'm1' });
    assert.equal((await post(route, request)).status, 200);
    // Other key order and an upper-case signature are not a new request.
    const reordered = Object.fromEntries(Object.entries(request).reverse());
    const again = await post(route, reordered);
    assert.deepEqual([again.status, again.body.error], [409, 'REQUEST_REPLAYED']);
    const upper = await post(route, { ...request, signature: request.signature.toUpperCase() });
    assert.equal(upper.status, 400);
  }
});

test('signed for the other route, or for no route: 400', async () => {
  const swap: Record<string, string> = { 'inbox.list': 'inbox.read', 'inbox.read': 'inbox.list' };
  await refused(400, 'INVALID_ACTION', (action) => owner.request(swap[action], { message_id: 'm1' }));
  await refused(400, 'INVALID_ACTION', () => owner.request('inbox.list', { action: undefined, message_id: 'm1' }));
});

test('a DID that holds no key: 400', () =>
  refused(400, 'INVALID_DID', (action) => owner.request(action, { recipient_did: 'did:chi:cosmos1x', message_id: 'm1' })));

test('signed for another router, or for none: 400', async () => {
  for (const router of ['https://other.example', undefined, 1]) {
    await refused(400, 'WRONG_ROUTER', (action) => owner.request(action, { router, message_id: 'm1' }));
  }
  assert.equal((await post('list', owner.request('inbox.list', { router: `${ROUTER}/` }))).status, 200);
});

test('a malformed field: 400, and the request is not used up', async () => {
  for (const fields of [{ unread_only: 'yes' }, { after: 1 }]) {
    const res = await post('list', owner.request('inbox.list', fields));
    assert.deepEqual([res.status, res.body.error], [400, 'INVALID_FIELD']);
  }
  for (const message_id of [undefined, '', 1]) {
    const res = await post('read', owner.request('inbox.read', { message_id }));
    assert.deepEqual([res.status, res.body.error], [400, 'INVALID_FIELD']);
  }
  assert.deepEqual(calls, []);
});

test('listing after a message that is not in this inbox: 404', async () => {
  const res = await post('list', owner.request('inbox.list', { after: 'unknown' }));
  assert.deepEqual([res.status, res.body.error], [404, 'MESSAGE_NOT_FOUND']);
});
