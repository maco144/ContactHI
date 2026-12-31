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
import { signObject } from '../../../sdk/src/envelope';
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
/** router URL → everything it printed so far */
const logs = new Map<string, () => string>();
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
  logs.set(url, () => log);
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

/** What /v1/check-permission answers for every refusal: it is unsigned, so it says no more. */
const REFUSED = { allowed: false, allowed_channels: [], reason: 'PERMISSION_DENIED' };

async function assertRefused(reason: string, ...question: Parameters<typeof ask>): Promise<void> {
  const { check, send } = await ask(...question);
  assert.deepEqual([check.status, check.body], [200, REFUSED]);
  assert.deepEqual([send.status, send.body.error, send.body.reason], [403, 'PERMISSION_DENIED', reason]);
  assert.equal(db.messages.size, 0, 'nothing stored');
}

async function assertUnavailable(): Promise<void> {
  const { check, send } = await ask(reader);
  assert.deepEqual([check.status, check.body.error], [503, 'REGISTRY_UNAVAILABLE']);
  assert.deepEqual([send.status, send.body.error], [503, 'REGISTRY_UNAVAILABLE']);
  assert.equal(db.messages.size, 0, 'nothing stored');
}

const allowPerWindow = (count: number, period_seconds = 90 * 86_400): Preferences => ({
  default_policy: 'block', rules: [{ ...ALLOW_AA.rules[0], rate_limit: { count, period_seconds } }],
});
const enforcement = async () =>
  ((await (await fetch(`${url}/v1/health`)).json()) as any).registry.consent_enforcement;
const register = (prefs: Preferences) =>
  new ChiClient({ router_url: url, private_key: READER_KEY }).preferences.set(prefs);

/** A request for POST /v1/allowance, signed by `key` as the sender. */
async function allowanceRequest(url: string, changes: object = {}, key = KEY) {
  // Without NODE_ENDPOINT_URL a router calls itself http://localhost:<port>.
  const router = url.replace('//127.0.0.1:', '//localhost:');
  return signObject({ action: 'allowance.get', router, sender_did: sender, created_at: Date.now(), ...changes }, key);
}

// --- tests: one router throughout, started without any consent setting -------

let url: string;

before(async () => {
  [sender, reader] = await Promise.all([KEY, READER_KEY].map(didFromPrivateKey));
  dbUrl = await listen(db.server);
  url = await startRouter();
});
beforeEach(() => {
  db.records.clear();
  db.deleted.clear();
  db.messages.clear();
  db.inbox = [];
  db.broken = {};
  db.plans.clear();
  db.delivered.clear();
});
after(async () => {
  routers.forEach((router) => router.kill());
  await close(db.server);
});

test('health claims nothing before the first lookup', async () => {
  assert.equal(await enforcement(), 'unverified');
});

test('at startup the router puts back delivered acks that were marked expired', () => {
  assert.equal(db.repairs, 1);
});

test('no record: 403, nothing stored', () => assertRefused('RECIPIENT_NOT_FOUND', reader));

test('a recipient that holds no public key: 403 like one without a record', async () => {
  for (const recipient of [
    'did:chi:cosmos1qnk2n4nlkpw9xfqntladh74er2xa62wqxn3mzr', 'did:chi:nobody', 'did:chi:',
    reader.toUpperCase().replace('DID:CHI', 'did:chi'), `${reader}#nonsense`, `${reader}#ZZ`,
    `${reader}00`, reader.replace('chi', 'other'), `did:cosmos:${reader.slice(8)}`,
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

test('a deleted address refuses senders like one that never registered, and an old record cannot bring it back', async () => {
  const client = new ChiClient({ router_url: url.replace('//127.0.0.1:', '//localhost:'), private_key: READER_KEY });
  const old = await signPreferences(ALLOW_AA, READER_KEY);
  await register(ALLOW_AA);
  const delivered = await send({ sender_type: 'AA', intent: 'inform.test', recipient_did: reader });
  assert.equal(delivered.status, 202);

  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => realFetch(String(input).replace('//localhost:', '//127.0.0.1:'), init);
  try {
    assert.deepEqual(await client.inbox.deleteEverything(), { messages_deleted: 1 });
  } finally {
    globalThis.fetch = realFetch;
  }
  await assertRefused('RECIPIENT_NOT_FOUND', reader);
  // The sender still sees its message's status.
  assert.equal((await fetch(`${url}/v1/status/${delivered.body.message_id}`)).status, 200);

  const replayed = await post(`${url}/v1/preferences`, old);
  assert.deepEqual([replayed.status, replayed.body.error], [409, 'PREFERENCES_OUTDATED']);
  await assertRefused('RECIPIENT_NOT_FOUND', reader);
  // A record made after the deletion registers again.
  const fresh = await signObject({ ...old, created_at: Date.now() + 60_000 }, READER_KEY);
  assert.equal((await post(`${url}/v1/preferences`, fresh)).status, 200);
  assert.equal((await send({ sender_type: 'AA', intent: 'inform.test', recipient_did: reader })).status, 202);
  // The deleted message's id stays used.
  const again = await send({ sender_type: 'AA', intent: 'inform.test', recipient_did: reader }, delivered.body.message_id);
  assert.deepEqual([again.status, again.body.error], [409, 'DUPLICATE_MESSAGE']);
});

test('check-permission tells nobody why a sender is refused, signed or not', async () => {
  const own = await startRouter(); // many requests: not on the shared router's per-IP limit
  const register = (prefs: Preferences) =>
    new ChiClient({ router_url: own, private_key: READER_KEY }).preferences.set(prefs);
  const question = { sender_did: sender, sender_type: 'AA', recipient_did: reader, intent: 'inform.test' };
  // Signed by another key (the recipient's), or by the sender itself: neither changes the answer.
  const askers = async () => [question, await signObject(question, READER_KEY), await signObject(question, KEY)];
  // One at a time, so that each answer's database calls can be told apart.
  const answers = async () => {
    const all = [];
    for (const q of await askers()) {
      db.calls = [];
      all.push({ ...(await post(`${own}/v1/check-permission`, q)), calls: db.calls });
    }
    return all;
  };
  // Every answer, refused or not, asks the database the same: an answer that took a
  // call more or less than another would tell the cause by how long it took.
  const SAME_WORK = ['get_preferences', 'count_messages_since'];
  const refusedFor = async (why: string) => {
    for (const answer of await answers()) {
      assert.deepEqual([answer.status, answer.body, answer.calls], [200, REFUSED, SAME_WORK], why);
    }
  };

  await refusedFor('unknown recipient');
  await register({ ...ALLOW_AA, rules: [{ ...ALLOW_AA.rules[0], rate_limit: { count: 5, period_seconds: 60 } }] });
  for (const answer of await answers()) {
    assert.deepEqual(answer.body, { allowed: true, allowed_channels: ['agent-inbox'] }, 'no rate_limit numbers');
    assert.deepEqual(answer.calls, SAME_WORK);
  }
  await register({ ...ALLOW_AA, rules: [{ ...ALLOW_AA.rules[0], sender_type: 'LM' }] });
  await refusedFor('no rule matches');
  await register({ ...ALLOW_AA, default_policy: 'allow', blocklist: [sender] });
  await refusedFor('blocklisted');
  await register({ ...ALLOW_AA, rules: [{ ...ALLOW_AA.rules[0], blocklist: [sender] }] });
  await refusedFor('blocklisted by the rule');
  const hour = new Date().getUTCHours(); // a window that starts in two hours and lasts one
  await register({ ...ALLOW_AA, rules: [{ ...ALLOW_AA.rules[0], time_window: {
    start_hour: (hour + 2) % 24, start_minute: 0, end_hour: (hour + 3) % 24, end_minute: 0 } }] });
  await refusedFor('outside the time window');
  await register(allowPerWindow(1));
  const sent = await new ChiClient({ router_url: own, private_key: KEY, sender_did: sender, sender_type: 'AA' })
    .send({ to: reader, intent: 'inform.test', content: 'hi', ttl: 300 });
  assert.ok(sent.message_id);
  await refusedFor('rate limit used up');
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
    assert.deepEqual(check.body, { allowed: true, allowed_channels: ['agent-inbox'] }, recipient);
    assert.equal(send.status, 202, recipient);
  }
  for (const recipient of [...spellings, `did:cosmos:other-1:${key}#US`]) {
    const { check, send, calls } = await ask(recipient);
    assert.deepEqual(check.body, REFUSED, recipient);
    assert.deepEqual([send.status, send.body.error], [429, 'RATE_LIMIT_EXCEEDED'], recipient);
    assert.deepEqual(calls, ['get_preferences', 'submit_message_within_limit'], 'not delivered');
  }
  const bare = await post(`${url}/v1/check-permission`,
    { sender_did: sender, sender_type: 'AA', recipient_did: key, intent: 'inform.test' });
  assert.deepEqual(bare.body, REFUSED);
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

test('a refused retired receipt DID is skipped by position, never printed', async () => {
  const RECEIPT_KEY = 'd'.repeat(64); // test key, used nowhere else
  const RECEIPT_DID = await didFromPrivateKey(RECEIPT_KEY);
  const typo = 'did:chi:NOT-A-KEY-1307';
  const r = await startRouter({
    ROUTER_RECEIPT_KEY: RECEIPT_KEY,
    ROUTER_RECEIPT_RETIRED_DIDS: [typo, reader, KEY, `did:chi:${RECEIPT_KEY}`, RECEIPT_DID, reader].join(', '),
  });
  const registry = ((await (await fetch(`${r}/v1/health`)).json()) as any).registry;
  assert.equal(registry.receipt_did, RECEIPT_DID);
  assert.deepEqual(registry.receipt_retired_dids, [reader]);
  const lines = logs.get(r)!().split('\n').filter((l) => l.includes('ROUTER_RECEIPT_RETIRED_DIDS'));
  assert.deepEqual(lines.map((l) => l.match(/entry (\d+)/)?.[1]), ['1', '3', '4', '5', '6'], lines.join('\n'));
  for (const secret of ['NOT-A-KEY', KEY, RECEIPT_KEY, RECEIPT_DID.slice(8), reader.slice(8)]) {
    assert.ok(!lines.join('\n').includes(secret), lines.join('\n'));
  }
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

test('allowances off (the default): no plan or count is read, however much was delivered', async () => {
  await register(ALLOW_AA);
  db.delivered.set(sender, 1_000_000);
  db.broken.sender_month = [500, 'must not be asked'];
  const { check, send, calls } = await ask(reader);
  assert.deepEqual([check.body.allowed, 'allowance' in check.body], [true, false]);
  assert.deepEqual([send.status, send.body.status], [202, 'delivered']);
  assert.ok(!calls.includes('sender_month'));
  const mine = await post(`${url}/v1/allowance`, await allowanceRequest(url));
  assert.deepEqual([mine.status, mine.body.error], [404, 'NOT_FOUND'], 'no such route');
});

test('allowances on: delivered messages count per sender and plan, recipients are never asked', async () => {
  const billed = await startRouter({ SENDER_ALLOWANCES: 'on' });
  await register(ALLOW_AA);
  const question = { sender_did: sender, sender_type: 'AA', recipient_did: reader, intent: 'inform.test' };
  const sendVia = async (message_id = `a${nextId++}`) => post(`${billed}/v1/send`, await signEnvelope({
    ...question, version: '1.0', message_id, payload: 'hi', payload_type: 'text/plain',
    created_at: Date.now(), ttl_seconds: 300,
  } as any, KEY));
  const checkVia = () => post(`${billed}/v1/check-permission`, question);

  // One delivered message counts once; a repeated message_id is refused and does not count.
  assert.equal((await sendVia('once')).status, 202);
  assert.equal((await sendVia('once')).status, 409);
  assert.equal(db.delivered.get(sender), 1);
  const first = await checkVia();
  assert.deepEqual(first.body, { allowed: true, allowed_channels: ['agent-inbox'] },
    'check-permission is not signed: it tells nobody the numbers');
  const mine = await post(`${billed}/v1/allowance`, await allowanceRequest(billed));
  assert.equal(mine.status, 200);
  assert.deepEqual({ ...mine.body, resets_in: 0 },
    { sender_did: sender, plan: 'free', allowance: 1_000, allowance_remaining: 999, resets_in: 0 });
  assert.ok(mine.body.resets_in > 0 && mine.body.resets_in <= 31 * 86_400);

  // No plan is the free plan; at its allowance the sender is refused, nothing stored.
  db.delivered.set(sender, 1_000);
  // A repeat is still a repeat at the limit: 409 as below it, not 429, and nothing counted.
  const repeat = await sendVia('once');
  assert.deepEqual([repeat.status, repeat.body.error, db.delivered.get(sender)], [409, 'DUPLICATE_MESSAGE', 1_000]);
  db.broken.sql = [500, 'broken'];
  assert.deepEqual([(await sendVia('once')).status, (await sendVia()).status], [503, 503], 'no repeat check, no answer');
  db.broken = {};
  db.messages.clear();
  const work = async () => {
    db.calls = [];
    assert.deepEqual((await checkVia()).body, REFUSED);
    return [...db.calls];
  };
  const atAllowance = await work();
  assert.deepEqual(atAllowance, ['get_preferences', 'count_messages_since', 'sender_month']);
  await register({ ...ALLOW_AA, blocklist: [sender] });
  assert.deepEqual(await work(), atAllowance, 'a refusal by the rules asks the allowance too');
  await register(ALLOW_AA);
  const refused = await sendVia();
  assert.deepEqual([refused.status, refused.body.error, refused.body.allowance], [429, 'ALLOWANCE_EXCEEDED', 1_000]);
  assert.equal(refused.headers.get('retry-after'), String(refused.body.retry_after));
  assert.ok(refused.body.retry_after > 0 && refused.body.retry_after <= 31 * 86_400);
  assert.equal(db.messages.size, 0, 'nothing stored');

  // A plan the operator set raises it; an unknown plan is the free plan.
  db.plans.set(sender, 'pro');
  assert.equal((await sendVia()).status, 202);
  db.plans.set(sender, 'no-such-plan');
  assert.equal((await sendVia()).status, 429);

  // A failed delivery does not count.
  db.plans.set(sender, 'pro');
  db.broken.write_agent_inbox = [500, 'broken'];
  const before = db.delivered.get(sender);
  assert.equal((await sendVia()).body.status, 'pending');
  assert.equal(db.delivered.get(sender), before);
  db.broken = {};

  // A delivery whose ack cannot be written is not counted, and the log says so.
  db.broken.update_ack = [530, 'broken'];
  const lost = await sendVia('lost');
  db.broken = {};
  assert.deepEqual([lost.status, lost.body.status, db.delivered.get(sender)], [202, 'delivered', before]);
  const logged = new RegExp(`UNCOUNTED_DELIVERY message_id="lost" sender=${sender} channel=agent-inbox counted=no`);
  for (let i = 0; i < 50 && !logged.test(logs.get(billed)!()); i++) await new Promise((r) => setTimeout(r, 100));
  assert.match(logs.get(billed)!(), logged);

  // A count that cannot be read refuses, and stores nothing.
  db.messages.clear();
  for (const answer of [[500, 'broken'], [200, '[1,"refused"]'], [200, '[0,[[1,[]],"x"]]'], [200, '[0,7]']] as Array<[number, string]>) {
    db.broken.sender_month = answer;
    const read = await post(`${billed}/v1/allowance`, await allowanceRequest(billed));
    assert.deepEqual([(await sendVia()).status, (await checkVia()).status, read.status], [503, 503, 503], JSON.stringify(answer));
  }
  assert.equal(db.messages.size, 0, 'nothing stored');

  // The recipient's own requests are free: registering works with the count broken.
  await new ChiClient({ router_url: billed, private_key: READER_KEY }).preferences.set(ALLOW_AA); // throws if refused
});

test('allowances on: only the sender, in a signed request made for this router, reads its numbers', async () => {
  const billed = await startRouter({ SENDER_ALLOWANCES: 'on', NODE_ENDPOINT_URL: 'https://router.test' });
  db.plans.set(sender, 'pro');
  const ask = async (request: object) => post(`${billed}/v1/allowance`, request);
  const signed = await allowanceRequest('https://router.test');
  assert.deepEqual([(await ask(signed)).status, (await ask(signed)).body.error], [200, 'REQUEST_REPLAYED']);
  const refusals = [
    [await allowanceRequest('https://other.test'), 'WRONG_ROUTER'],
    [await allowanceRequest('https://router.test', { action: 'inbox.list' }), 'INVALID_ACTION'],
    [{ ...(await allowanceRequest('https://router.test')), sender_did: reader }, 'SIGNATURE_INVALID'],
    [await allowanceRequest('https://router.test', { created_at: Date.now() - 600_000 }), 'REQUEST_EXPIRED'],
    [await allowanceRequest('https://router.test', {}, READER_KEY), 'SIGNATURE_INVALID'],
  ] as const;
  for (const [request, error] of refusals) {
    const answer = await ask(request);
    assert.deepEqual([answer.status, answer.body.error, 'plan' in answer.body], [400, error, false], error);
  }
});

test('the /me page is off by default: it and its files are 404; ME_PAGE=on serves it, not to search engines', async () => {
  for (const file of ['/me', '/me/me.js', '/me/chi.js', '/me/me.css']) {
    assert.equal((await fetch(url + file)).status, 404, file);
  }
  const on = await startRouter({ ME_PAGE: 'on' });
  const page = await fetch(`${on}/me`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('x-robots-tag'), 'noindex');
  assert.equal((await fetch(`${on}/me/me.js`)).headers.get('x-robots-tag'), 'noindex');
});

test('every answer carries the security headers and no X-Powered-By; / and /me set their own CSP', async () => {
  const on = await startRouter({ ME_PAGE: 'on' });
  const answers = {
    root: await fetch(`${on}/`),
    health: await fetch(`${on}/v1/health`),
    notFound: await fetch(`${on}/nothing-here`),
    badJson: await fetch(`${on}/v1/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' }),
    me: await fetch(`${on}/me`),
  };
  for (const [name, res] of Object.entries(answers)) {
    assert.equal(res.headers.get('x-powered-by'), null, name);
    assert.equal(res.headers.get('strict-transport-security'), 'max-age=31536000', name);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', name);
    assert.match(res.headers.get('content-security-policy')!, /^default-src 'none';.*frame-ancestors 'none'/, name);
  }
  assert.equal(answers.badJson.status, 400);
  assert.equal(answers.notFound.status, 404);
  assert.match(answers.me.headers.get('content-security-policy')!, /script-src 'self';/);

  // The root page: its one style block is allowed by hash, nothing else; no claim of a status.
  const csp = answers.root.headers.get('content-security-policy')!;
  const page = await answers.root.text();
  const style = page.match(/<style>([\s\S]*?)<\/style>/)![1];
  const { createHash } = await import('node:crypto');
  assert.match(csp, new RegExp(`style-src 'sha256-${createHash('sha256').update(style).digest('base64').replace(/[+/]/g, '\\$&')}';`));
  assert.doesNotMatch(csp, /script-src|unsafe/);
  assert.doesNotMatch(page, /<script|style="|operational|fonts\.googleapis/);
  assert.match(page, /not ready yet/);
});

test('/privacy and /terms answer 200 with the security headers, one style allowed by hash and no script', async () => {
  const { createHash } = await import('node:crypto');
  for (const path of ['/privacy', '/terms']) {
    const res = await fetch(url + path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get('content-type')!, /^text\/html/, path);
    assert.equal(res.headers.get('x-powered-by'), null, path);
    assert.equal(res.headers.get('strict-transport-security'), 'max-age=31536000', path);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', path);
    const csp = res.headers.get('content-security-policy')!;
    const page = await res.text();
    const style = page.match(/<style>([\s\S]*?)<\/style>/)![1];
    assert.equal(
      csp,
      `default-src 'none'; style-src 'sha256-${createHash('sha256').update(style).digest('base64')}'; ` +
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      path,
    );
    assert.doesNotMatch(page, /<script|\son[a-z]+=|style="|<img|<form|<iframe|href="\/me/i, path);
    assert.match(page, /Rising Sun, 95 W\. Court St, Doylestown, PA 18901/, path);
    // A draft or a point still open is never served.
    assert.doesNotMatch(page, /<mark|DRAFT|OPEN:/, path);
  }
  // /me keeps the key in localStorage, and clearing it leaves the rules and messages.
  const privacy = await (await fetch(`${url}/privacy`)).text();
  assert.match(privacy, /<code>\/me<\/code> makes your private key in your browser and keeps it in that browser's <code>localStorage<\/code>/);
  assert.match(privacy, /Clearing the browser's data deletes the key but not your rules or messages on the router/);
  const root = await (await fetch(`${url}/`)).text();
  assert.match(root, /href="\/privacy"/);
  assert.match(root, /href="\/terms"/);
});
