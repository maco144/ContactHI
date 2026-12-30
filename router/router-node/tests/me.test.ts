/**
 * The page at /me: its own script (public/chi.js, run here as the browser runs
 * it) makes a key, saves a rule, gets a message and reads it, through the real
 * routes against a fake SpacetimeDB.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, request, Server } from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';
import vm from 'node:vm';
import express from 'express';
import { didFromPrivateKey } from '../../../sdk/src';
import { FakeSpacetime, listen } from './fakeSpacetime';

const ROUTER = 'https://router.example/"<x>';
const db = new FakeSpacetime();
let app: Server, url: string;

/** public/chi.js with only what a browser gives it. */
const context = vm.createContext({ crypto: globalThis.crypto, TextEncoder, atob });
vm.runInContext(readFileSync(path.join(__dirname, '..', 'public', 'chi.js'), 'utf8'), context);
const Chi = context.Chi;

before(async () => {
  process.env.SPACETIMEDB_URL = await listen(db.server);
  process.env.NODE_ENDPOINT_URL = ROUTER;
  process.env.NULLCONE_URL = 'http://127.0.0.1:9';
  // Loaded here because config reads the environment on import.
  const { installJsonBody } = await import('../src/middleware/jsonBody');
  const { preferencesRouter } = await import('../src/routes/preferences');
  const { sendRouter } = await import('../src/routes/send');
  const { inboxRouter } = await import('../src/routes/inbox');
  const { meRouter } = await import('../src/routes/me');
  const server = express();
  installJsonBody(server);
  server.use('/v1/preferences', preferencesRouter);
  server.use('/v1/send', sendRouter);
  server.use('/v1/inbox', inboxRouter);
  server.use('/me', meRouter);
  server.use((_req, res) => void res.status(404).end());
  app = createServer(server);
  url = await listen(app);
});

after(() => {
  app.closeAllConnections();
  app.close();
  db.server.close();
});

async function post(route: string, body: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(url + route, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('the page names this router, runs only its own script, and does not serve its template', async () => {
  const page = await fetch(`${url}/me`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy')!, /script-src 'self';/);
  const html = await page.text();
  assert.match(html, /<meta name="chi-router" content="https:\/\/router\.example\/&quot;&lt;x&gt;"\/>/);
  assert.match(html, /href="\/privacy"[\s\S]*href="\/terms"/);
  for (const asset of ['chi.js', 'me.js', 'me.css']) assert.equal((await fetch(`${url}/me/${asset}`)).status, 200, asset);
  assert.equal((await fetch(`${url}/me/me.html`)).status, 404);
  assert.equal(page.headers.get('x-robots-tag'), 'noindex');
});

test('www. of this router redirects to the address the page signs for', async () => {
  const location = await new Promise<[number, string]>((resolve, reject) => {
    request(`${url}/me/me.js?v=1`, { headers: { host: 'WWW.router.example:443' } }, (res) => {
      res.resume();
      resolve([res.statusCode!, res.headers.location!]);
    }).on('error', reject).end();
  });
  assert.deepEqual(location, [301, 'https://router.example/me/me.js?v=1']);
});

test('a recipient reads back its own rules with a signed request, and nobody else can', async () => {
  const me = await Chi.newKey();
  const ask = async (key: any, fields = {}) =>
    post('/v1/preferences/get', await Chi.request(key, 'preferences.get', ROUTER, fields));
  assert.deepEqual((await ask(me)).body, { record: null });

  const record = await Chi.preferences(me, 'allow', []);
  assert.equal((await post('/v1/preferences', record)).status, 200);
  assert.deepEqual((await ask(me)).body, { record: JSON.parse(JSON.stringify(record)) });

  const other = await Chi.newKey();
  const theirs = await post('/v1/preferences/get', { ...(await Chi.request(other, 'preferences.get', ROUTER, {})), recipient_did: me.did });
  assert.equal(theirs.status, 400);
  assert.equal(theirs.body.error, 'SIGNATURE_INVALID');
  const wrongAction = await post('/v1/preferences/get', await Chi.request(me, 'inbox.list', ROUTER, {}));
  assert.equal(wrongAction.body.error, 'INVALID_ACTION');
  // A stored record the recipient did not sign is not handed out as theirs.
  db.records.set(me.did, [JSON.stringify({ ...record, default_policy: 'block' }), Date.now() + 1]);
  assert.deepEqual((await ask(me)).body, { record: null });
});

test('a key from the page is the same identity in the SDK, and its JSON is the router\'s', async () => {
  const key = await Chi.newKey();
  assert.match(key.did, /^did:chi:[0-9a-f]{64}$/);
  assert.equal(key.did, await didFromPrivateKey(key.seed));
  assert.equal((await Chi.loadKey(key.seed)).did, key.did);
  await assert.rejects(Chi.loadKey('xyz'));

  const { canonicalize } = await import('../src/middleware/verifySender');
  const tricky = JSON.parse('{"b":[1,{"z":null,"a":"é\\u2028"}],"10":true,"a":{"__proto__":1}}');
  assert.equal(Chi.canonicalize(tricky), canonicalize(tricky));
});

test('a new person makes a key, saves a rule, gets a message and reads it', async () => {
  const me = await Chi.newKey();
  const rules = [{ sender_type: 'any', intent: 'inform', allowed_channels: ['agent-inbox'],
    rate_limit: { count: 10, period_seconds: 86400 } }];
  assert.equal((await post('/v1/preferences', await Chi.preferences(me, 'block', rules))).status, 200);

  const agent = await Chi.newKey();
  const sent = await post('/v1/send', await Chi.envelope(agent, 'AA', me.did, 'inform.test', 'hello'));
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.equal(sent.body.status, 'delivered');

  const list = await post('/v1/inbox/list', await Chi.request(me, 'inbox.list', ROUTER, {}));
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.messages.length, 1);
  const [message] = list.body.messages;
  assert.equal(JSON.parse(message.payload_json), 'hello');
  assert.equal(message.sender_did, agent.did);
  assert.equal(message.read, false);

  const read = await post('/v1/inbox/read', await Chi.request(me, 'inbox.read', ROUTER, { message_id: message.message_id }));
  assert.equal(read.status, 200, JSON.stringify(read.body));
  const again = await post('/v1/inbox/list', await Chi.request(me, 'inbox.list', ROUTER, {}));
  assert.equal(again.body.messages[0].read, true);

  // Another key cannot read this inbox, and the rules refuse what they do not allow.
  const other = await post('/v1/inbox/list', { ...(await Chi.request(agent, 'inbox.list', ROUTER, {})), recipient_did: me.did });
  assert.equal(other.status, 400);
  const asked = await post('/v1/send', await Chi.envelope(agent, 'AA', me.did, 'collect.survey', 'a question'));
  assert.equal(asked.status, 403);
});
