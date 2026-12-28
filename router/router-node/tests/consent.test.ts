/**
 * Consent decisions of a real router process, against a fake SpacetimeDB on
 * localhost. No network, no mocks inside the router.
 */
import assert from 'node:assert/strict';
import { ChildProcess, spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { ChiClient, didFromPrivateKey, Preferences, signEnvelope, signPreferences } from '../../../sdk/src';
import { FakeSpacetime, listen } from './fakeSpacetime';

// --- helpers ----------------------------------------------------------------

async function close(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

async function freePort(): Promise<number> {
  const server = http.createServer();
  const port = Number(new URL(await listen(server)).port);
  await close(server);
  return port;
}

const routers: ChildProcess[] = [];
const db = new FakeSpacetime();
let dbUrl: string;

const [KEY, READER_KEY] = ['a', 'c'].map((c) => c.repeat(64)); // test keys, used nowhere else
let sender: string, reader: string;
const ALLOW_AA: Preferences = {
  default_policy: 'block',
  rules: [{ sender_type: 'AA', intent: 'inform', allowed_channels: ['agent-inbox'] }],
};

async function startRouter(env: Record<string, string> = {}): Promise<string> {
  const port = await freePort();
  const router = spawn(process.execPath, ['-r', 'ts-node/register', 'src/index.ts'], {
    cwd: path.join(__dirname, '..'),
    // A clean environment: nothing from the caller's shell may configure the router.
    env: {
      PATH: process.env.PATH, PORT: String(port), SPACETIMEDB_TOKEN: 'test',
      SPACETIMEDB_URL: dbUrl, NULLCONE_URL: 'http://127.0.0.1:9', ...env,
    },
  });
  routers.push(router);
  let log = '';
  router.stdout.on('data', (d) => (log += d));
  router.stderr.on('data', (d) => (log += d));
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 300; i++) {
    if (router.exitCode !== null) break;
    if (await fetch(`${url}/v1/health`).then((r) => r.ok, () => false)) return url;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`router did not start:\n${log}`);
}

async function post(url: string, body: unknown): Promise<{ status: number; body: any; headers: Headers }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json(), headers: res.headers };
}

let nextId = 0;

async function send(question: { sender_type: string; intent: string; recipient_did: string }, message_id = `m${nextId++}`) {
  const envelope = {
    ...question, sender_did: sender, version: '1.0', message_id, payload: 'hi',
    payload_type: 'text/plain', created_at: Date.now(), ttl_seconds: 300,
  };
  return post(`${url}/v1/send`, await signEnvelope(envelope as any, KEY));
}

/** Ask both endpoints about one recipient. `calls` is what the send asked the database. */
async function ask(recipient_did: string, changes: { sender_type?: string; intent?: string } = {}) {
  const question = { sender_did: sender, sender_type: 'AA', recipient_did, intent: 'inform.test', ...changes };
  const check = await post(`${url}/v1/check-permission`, question);
  db.calls = [];
  return { check, send: await send(question), calls: db.calls };
}

async function assertRefused(reason: string, ...question: Parameters<typeof ask>): Promise<void> {
  const { check, send } = await ask(...question);
  assert.deepEqual([check.status, check.body.allowed, check.body.reason], [200, false, reason]);
  assert.deepEqual([send.status, send.body.error, send.body.reason], [403, 'PERMISSION_DENIED', reason]);
  assert.equal(db.messages.size, 0, 'nothing stored');
}

async function assertUnavailable(): Promise<void> {
  const { check, send } = await ask(reader);
  assert.deepEqual([check.status, check.body.error], [503, 'REGISTRY_UNAVAILABLE']);
  assert.deepEqual([send.status, send.body.error], [503, 'REGISTRY_UNAVAILABLE']);
  assert.equal(db.messages.size, 0, 'nothing stored');
}

const allowPerWindow = (count: number, period_seconds = 1_000_000_000): Preferences => ({
  default_policy: 'block', rules: [{ ...ALLOW_AA.rules[0], rate_limit: { count, period_seconds } }],
});
const enforcement = async () =>
  ((await (await fetch(`${url}/v1/health`)).json()) as any).registry.consent_enforcement;
const register = (prefs: Preferences) =>
  new ChiClient({ router_url: url, private_key: READER_KEY }).preferences.set(prefs);

// --- tests: one router throughout, started without any consent setting -------

let url: string;

before(async () => {
  [sender, reader] = await Promise.all([KEY, READER_KEY].map(didFromPrivateKey));
  dbUrl = await listen(db.server);
  url = await startRouter();
});
beforeEach(() => {
  db.records.clear();
  db.messages.clear();
  db.inbox = [];
  db.broken = {};
});
after(async () => {
  routers.forEach((router) => router.kill());
  await close(db.server);
});

test('health claims nothing before the first lookup', async () => {
  assert.equal(await enforcement(), 'unverified');
});

test('no record: 403, nothing stored', () => assertRefused('RECIPIENT_NOT_FOUND', reader));

test('a recipient that holds no public key: 403 like one without a record', async () => {
  for (const recipient of [
    'did:chi:cosmos1qnk2n4nlkpw9xfqntladh74er2xa62wqxn3mzr', 'did:chi:nobody', 'did:chi:',
    reader.toUpperCase().replace('DID:CHI', 'did:chi'), `${reader}#nonsense`, `${reader}#ZZ`,
    `${reader}\n`, `${reader}00`, reader.replace('chi', 'other'), `did:cosmos:${reader.slice(8)}`,
  ]) await assertRefused('RECIPIENT_NOT_FOUND', recipient);
});

test('signed registration: an allowed sender gets 202, others 403', async () => {
  await register({ ...ALLOW_AA, blocklist: [reader] });
  const { check, send, calls } = await ask(reader);
  assert.deepEqual([check.body.allowed, check.body.allowed_channels], [true, ['agent-inbox']]);
  assert.deepEqual([send.status, send.body.status, send.body.channel], [202, 'delivered', 'agent-inbox']);
  assert.deepEqual(calls, ['get_preferences', 'submit_message', 'write_agent_inbox', 'update_ack']);
  assert.equal(await enforcement(), 'router');

  db.messages.clear();
  await assertRefused('NO_MATCHING_RULE_DEFAULT_BLOCK', reader, { sender_type: 'LM' });
  await assertRefused('NO_MATCHING_RULE_DEFAULT_BLOCK', reader, { intent: 'collect.test' });
  await register({ ...ALLOW_AA, blocklist: [sender] }); // counts from the next message on
  await assertRefused('SENDER_GLOBALLY_BLOCKED', reader);
});

test('a stored record that the recipient did not sign like this: 403', async () => {
  const record = await signPreferences(ALLOW_AA, READER_KEY);
  const theirs = await signPreferences(ALLOW_AA, KEY);
  const { signature: _, ...unsigned } = record;
  for (const stored of [
    { ...record, default_policy: 'allow' },
    { ...record, created_at: record.created_at + 1 },
    theirs, // valid, but another DID's
    { ...theirs, recipient_did: reader },
    unsigned, null, 'text',
  ]) {
    db.records.set(reader, [JSON.stringify(stored), 1]);
    await assertRefused('PREFERENCES_INVALID', reader);
  }
  db.records.set(reader, ['{not json', 1]);
  await assertRefused('PREFERENCES_INVALID', reader);
});

test('every spelling of one recipient shares one limit and one inbox', async () => {
  await register(allowPerWindow(3));
  const key = reader.slice(8);
  const spellings = [reader, `did:cosmos:hub:${key}`, `${reader}#AA`];
  for (const [used, recipient] of spellings.entries()) {
    const { check, send } = await ask(recipient);
    assert.deepEqual([check.body.allowed, check.body.rate_limit_remaining], [true, 3 - used], recipient);
    assert.equal(send.status, 202, recipient);
  }
  for (const recipient of [...spellings, `did:cosmos:other-1:${key}#US`]) {
    const { check, send, calls } = await ask(recipient);
    assert.deepEqual([check.body.allowed, check.body.reason], [false, 'RATE_LIMIT_EXCEEDED'], recipient);
    assert.deepEqual([send.status, send.body.error], [429, 'RATE_LIMIT_EXCEEDED'], recipient);
    assert.deepEqual(calls, ['get_preferences', 'submit_message_within_limit'], 'not delivered');
  }
  const bare = await post(`${url}/v1/check-permission`,
    { sender_did: sender, sender_type: 'AA', recipient_did: key, intent: 'inform.test' });
  assert.equal(bare.body.reason, 'RATE_LIMIT_EXCEEDED');
  assert.deepEqual([...db.messages.values()].map((m) => m[3]), [reader, reader, reader]);
  assert.deepEqual(db.inbox.map((entry) => entry[1]), [reader, reader, reader]);
});

test('limit used up by this same message: 409', async () => {
  await register(allowPerWindow(1));
  const question = { sender_type: 'AA', intent: 'inform.test', recipient_did: reader };
  assert.equal((await send(question, 'same')).status, 202);
  const again = await send(question, 'same');
  assert.deepEqual([again.status, again.body.error], [409, 'DUPLICATE_MESSAGE']);
});

test('a refused sender is told when the window ends', async () => {
  const period = 3_600;
  const untilEnd = () => Math.ceil((period * 1_000 - (Date.now() % (period * 1_000))) / 1_000);
  await register(allowPerWindow(1, period));
  const question = { sender_type: 'AA', intent: 'inform.test', recipient_did: reader };
  assert.equal((await send(question)).status, 202);
  const latest = untilEnd();
  const refused = await send(question);
  const earliest = untilEnd();
  assert.deepEqual([refused.status, refused.body.error], [429, 'RATE_LIMIT_EXCEEDED']);
  const { retry_after } = refused.body;
  assert.ok(Number.isInteger(retry_after) && retry_after >= earliest && retry_after <= latest, `${retry_after}`);
  assert.equal(refused.headers.get('retry-after'), String(retry_after));
});

test('messages sent at the same moment do not pass the limit together', async () => {
  await register(allowPerWindow(3));
  const question = { sender_type: 'AA', intent: 'inform.test', recipient_did: reader };
  const answers = await Promise.all(Array.from({ length: 10 }, () => send(question)));
  assert.deepEqual(answers.map((a) => a.status).sort(), [202, 202, 202, ...Array(7).fill(429)]);
  assert.deepEqual([db.messages.size, db.inbox.length], [3, 3]);
});

test('a lookup that fails: 503, nothing stored, and health stops claiming', async () => {
  await register(ALLOW_AA);
  for (const answer of [
    [500, 'broken'], [404, 'no such procedure'], [200, '[1,"not an authorized router"]'],
    [200, ''], [200, '[0,7]'], [200, '[0,[0,7]]'], [200, '[0]'], 'silent', // silent: no answer in 8 s
  ] as Array<[number, string] | 'silent'>) {
    db.broken = {};
    assert.equal((await ask(reader)).send.status, 202);
    assert.equal(await enforcement(), 'router');
    db.messages.clear();
    db.broken.get_preferences = answer;
    await assertUnavailable();
    assert.equal(await enforcement(), 'unverified');
  }
});

const ready = async (at = url) => {
  const res = await fetch(`${at}/v1/ready`);
  return [res.status, ((await res.json()) as any).status];
};

test('ready: 200 only while the database answers this router', async () => {
  assert.deepEqual(await ready(), [200, 'ready']);
  for (const answer of [
    [500, 'broken'], [404, 'no such procedure'], [200, '[1,"not an authorized router"]'], [200, ''], 'silent',
  ] as Array<[number, string] | 'silent'>) {
    db.broken.get_preferences = answer;
    assert.deepEqual(await ready(), [503, 'unavailable'], JSON.stringify(answer));
  }
  db.broken = {};
  assert.deepEqual(await ready(), [200, 'ready']);
  // No database at all: health still says ok, ready does not.
  const down = await startRouter({ SPACETIMEDB_URL: `http://127.0.0.1:${await freePort()}` });
  assert.equal((await fetch(`${down}/v1/health`)).status, 200);
  assert.deepEqual(await ready(down), [503, 'unavailable']);
});

test('a rate-limit count that fails: 503, nothing stored', async () => {
  await register(allowPerWindow(5, 60));
  for (const answer of [[500, 'broken'], [200, '[1,"refused"]'], [200, '[0,"x"]'], [200, '[0,null]'], [200, '[0]']] as Array<[number, string]>) {
    db.broken.count_messages_since = answer;
    const check = await post(`${url}/v1/check-permission`,
      { sender_did: sender, sender_type: 'AA', recipient_did: reader, intent: 'inform.test' });
    assert.deepEqual([check.status, check.body.error], [503, 'REGISTRY_UNAVAILABLE']);
  }
  // 404: a module without this reducer. The limit must not be dropped instead.
  for (const answer of [[500, 'broken'], [404, 'no such reducer'], [530, 'another reason']] as Array<[number, string]>) {
    db.broken.submit_message_within_limit = answer;
    const { send } = await ask(reader);
    assert.deepEqual([send.status, send.body.error], [503, 'SPACETIMEDB_UNAVAILABLE']);
    assert.deepEqual([db.messages.size, db.inbox.length], [0, 0]);
  }
});

test('invalid field types are 400', async () => {
  for (const recipient_did of [7, [reader]]) {
    const { check, send } = await ask(recipient_did as any);
    assert.deepEqual([check.status, check.body.error], [400, 'MISSING_FIELD']);
    assert.deepEqual([send.status, send.body.error], [400, 'MISSING_FIELD']);
  }
});

test('a body that is not JSON is 400, a body over 1 MB is 413, another unreadable body keeps its 4xx', async () => {
  const raw = (body: string) => fetch(`${url}/v1/send`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body,
  }).then(async (r) => [r.status, ((await r.json()) as any).error]);
  const sized = (bytes: number) => JSON.stringify({ payload: 'x'.repeat(bytes - '{"payload":""}'.length) });

  assert.deepEqual(await raw('{"version": "1.0",'), [400, 'INVALID_JSON']);
  assert.deepEqual(await raw(sized(1024 * 1024 + 1)), [413, 'ENVELOPE_TOO_LARGE']);
  assert.deepEqual(await raw(sized(1024 * 1024)), [400, 'INVALID_VERSION'], 'exactly 1 MB is read');
  const brotli = await fetch(`${url}/v1/send`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'content-encoding': 'br' }, body: '{}',
  });
  assert.deepEqual([brotli.status, ((await brotli.json()) as any).error], [415, 'INVALID_BODY']);
  assert.equal(db.messages.size, 0, 'nothing stored');
});

test('requests with an invalid body count toward the per-IP limit', async () => {
  const router = await startRouter();
  const invalid = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' };
  for (let i = 0; i < 200; i++) await (await fetch(`${router}/v1/send`, invalid)).text();
  assert.equal((await fetch(`${router}/v1/send`, invalid)).status, 429);
});

test('a webhook to an internal address fails and the next channel is tried, without saying why', async () => {
  const via = (allowed_channels: string[]): Preferences => ({
    default_policy: 'block', webhook_url: 'https://127.0.0.1/hook',
    rules: [{ sender_type: 'AA', intent: 'inform', allowed_channels: allowed_channels as any }],
  });
  await register(via(['webhook', 'agent-inbox']));
  const { send } = await ask(reader);
  assert.deepEqual([send.status, send.body.status, send.body.channel], [202, 'delivered', 'agent-inbox']);

  await register(via(['webhook']));
  const only = await ask(reader);
  assert.deepEqual([only.send.status, only.send.body.status, only.send.body.delivery_error], [202, 'pending', 'WEBHOOK_FAILED']);
});
