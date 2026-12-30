/**
 * POST /v1/preferences stores only what the recipient signed, and the rules in a
 * record mean what protocol-spec.md §5.3 says. Records come from the real SDK.
 */
import assert from 'node:assert/strict';
import { createServer, Server } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import express from 'express';
import { didFromPrivateKey, Preferences, PreferenceRule, signPreferences } from '../../../sdk/src';
import { signObject } from '../../../sdk/src/envelope';
import { FakeSpacetime, listen } from './fakeSpacetime';
import { installJsonBody } from '../src/middleware/jsonBody';

const KEY = 'c'.repeat(64); // test keys, used nowhere else
const OTHER_KEY = 'd'.repeat(64);
const MINUTE = 60_000;

const db = new FakeSpacetime();
let router: Server, url: string, owner: string, sender: string;
let preferences: typeof import('../src/services/preferences');

const rule = (changes: Partial<PreferenceRule> = {}): PreferenceRule =>
  ({ sender_type: 'AA', intent: 'inform', allowed_channels: ['agent-inbox'], ...changes });
const PREFS: Preferences = { default_policy: 'block', rules: [rule()] };

before(async () => {
  process.env.SPACETIMEDB_URL = await listen(db.server);
  [owner, sender] = await Promise.all([KEY, OTHER_KEY].map(didFromPrivateKey));
  // Loaded here because config reads the environment on import.
  preferences = await import('../src/services/preferences');
  const { preferencesRouter } = await import('../src/routes/preferences');
  const app = express();
  installJsonBody(app);
  app.use('/v1/preferences', preferencesRouter);
  router = createServer(app);
  url = await listen(router);
});
after(() => {
  router.close();
  db.server.close();
});
beforeEach(() => {
  db.calls = [];
  db.records.clear();
  db.broken = {};
});

async function put(body: unknown) {
  const res = await fetch(`${url}/v1/preferences`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

/** A record with any fields, valid or not, correctly signed. */
const signed = async (changes: Record<string, unknown> = {}, key = KEY) => {
  const { signature: _, ...record } = await signPreferences(PREFS, KEY);
  return signObject({ ...record, ...changes }, key);
};

async function refused(status: number, error: string, body: unknown) {
  const stored = new Map(db.records);
  const res = await put(body);
  assert.deepEqual([res.status, res.body.error], [status, error], JSON.stringify(body)?.slice(0, 300));
  assert.deepEqual(db.records, stored, 'the stored record stays');
}

// --- registration ------------------------------------------------------------

test('a signed record is stored as signed, and a newer one replaces it', async () => {
  const first = await signed({ created_at: Date.now() - MINUTE });
  assert.deepEqual(await put(first), { status: 200, body: { recipient_did: owner, created_at: first.created_at } });
  assert.deepEqual(JSON.parse(db.records.get(owner)![0]), first);
  const second = await signed({ rules: [] });
  assert.equal((await put(second)).status, 200);
  assert.deepEqual(JSON.parse(db.records.get(owner)![0]), second);
});

test('older, or as old: 409', async () => {
  const [older, stored] = [await signed({ created_at: Date.now() - MINUTE }), await signed()];
  assert.equal((await put(stored)).status, 200);
  await refused(409, 'PREFERENCES_OUTDATED', older);
  await refused(409, 'PREFERENCES_OUTDATED', stored);
  await refused(409, 'PREFERENCES_OUTDATED', await signed({ created_at: stored.created_at, rules: [] }));
});

test('forged, altered or unsigned: 400', async () => {
  const record = await signed();
  assert.equal((await put(record)).status, 200);
  db.calls = [];
  const newer = await signed({ created_at: record.created_at + 1 });
  await refused(400, 'SIGNATURE_INVALID', await signed({}, OTHER_KEY));
  await refused(400, 'SIGNATURE_INVALID', { ...newer, signature: record.signature });
  await refused(400, 'SIGNATURE_INVALID', { ...newer, default_policy: 'allow' });
  await refused(400, 'SIGNATURE_INVALID', { ...newer, rules: [rule({ sender_type: 'any' })] });
  await refused(400, 'SIGNATURE_INVALID', { ...newer, recipient_did: sender });
  await refused(400, 'SIGNATURE_INVALID', { ...newer, signature: '' });
  const { signature: _, ...unsigned } = newer;
  await refused(400, 'PREFERENCES_INVALID', unsigned);
  assert.deepEqual(db.calls, []);
});

test('signed more than 5 minutes from now, either way: 400', async () => {
  for (const offset of [-5 * MINUTE - 1000, 5 * MINUTE + 5000]) {
    await refused(400, 'REQUEST_EXPIRED', await signed({ created_at: Date.now() + offset }));
  }
});

test('a record that does not say exactly what the router enforces: 400', async () => {
  const window = { start_hour: 9, start_minute: 0, end_hour: 17, end_minute: 0 };
  const invalid: Record<string, unknown>[] = [
    { action: 'inbox.list' }, { action: undefined }, { blocklst: [sender] }, { constructor: 1 },
    { recipient_did: `${owner}#AA` }, { recipient_did: 'did:chi:cosmos1x' }, { created_at: 1.5 },
    { default_policy: undefined }, { default_policy: 'Allow' }, { rules: undefined }, { rules: {} },
    { blocklist: ['*'] }, { blocklist: [`${sender}#AA`] }, { blocklist: sender }, { blocklist: null },
    { webhook_url: 'http://example.com' }, { webhook_url: 'https://' }, { webhook_url: 1 },
    ...[
      { sender_type: 'human' }, { sender_type: ['AA'] }, { intent: 'inform.x' }, { intent: undefined },
      { allowed_channels: [] }, { allowed_channels: ['fax'] }, { allowed_channels: undefined },
      { rate_limit: { count: 0, period_seconds: 1 } }, { rate_limit: { count: 1, period_seconds: 0 } },
      { rate_limit: { count: 1, period: 'day' } }, { rate_limit: { count: '1', period_seconds: 1 } },
      // Longer than messages are kept: the count would miss deleted ones.
      { rate_limit: { count: 1, period_seconds: 90 * 86_400 + 1 } },
      { rate_limit: null }, { time_window: { ...window, end_hour: 24 } },
      { time_window: { ...window, start_minute: 60 } }, { time_window: { ...window, end_hour: 9 } }, { time_window: { start: '09:00', end: '17:00' } },
      { time_window: { ...window, timezone: 'Europe/Berlin' } }, { blocklist: ['*.example.com'] },
      { policy: 'block' },
    ].map((changes) => ({ rules: [rule(changes as any)] })),
    { rules: [null] },
  ];
  for (const changes of invalid) await refused(400, 'PREFERENCES_INVALID', await signed(changes));
  for (const body of [[], {}]) await refused(400, 'PREFERENCES_INVALID', body);
  const blocklist = Array(1000).fill(sender);
  await refused(400, 'PREFERENCES_INVALID', await signed({ blocklist }));
  assert.equal((await put(await signed({ blocklist: blocklist.slice(500) }))).status, 200);
});

test('a rate-limit window as long as messages are kept is accepted', async () => {
  const rules = [rule({ rate_limit: { count: 1, period_seconds: 90 * 86_400 } })];
  assert.equal((await put(await signed({ rules }))).status, 200);
});

test('database down: 503', async () => {
  db.broken.put_preferences = [500, 'broken'];
  await refused(503, 'SPACETIMEDB_UNAVAILABLE', await signed());
});

// --- rules -------------------------------------------------------------------

/** What these preferences answer, `granted` or the reason for refusing. */
async function decide(prefs: Partial<Preferences>, sender_type = 'AA', intent = 'inform.x') {
  const record = await signPreferences({ ...PREFS, ...prefs }, KEY);
  db.records.set(owner, [JSON.stringify(record), record.created_at]);
  return preferences.checkPermission(sender, sender_type, owner, intent);
}
const reason = async (...args: Parameters<typeof decide>) => {
  const result = await decide(...args);
  return result.granted ? 'granted' : result.reason;
};

test('a stored record with a window longer than messages are kept refuses everyone', async () => {
  const limited = (period_seconds: number) => ({ rules: [rule({ rate_limit: { count: 5, period_seconds } })] });
  assert.equal(await reason(limited(90 * 86_400)), 'granted');
  assert.equal(await reason(limited(90 * 86_400 + 1)), 'PREFERENCES_INVALID');
});

test('the most specific rule applies, whatever the order', async () => {
  // Each rule permits another channel, so the answer shows which one matched.
  const tiers = [
    rule({ allowed_channels: ['push'] }),
    rule({ intent: 'any', allowed_channels: ['sms'] }),
    rule({ sender_type: 'any', allowed_channels: ['email'] }),
    rule({ sender_type: 'any', intent: 'any', allowed_channels: ['webhook'] }),
  ];
  for (let first = 0; first < tiers.length; first++) {
    const left = tiers.slice(first);
    for (const rules of [left, [...left].reverse()]) {
      const result = await decide({ rules });
      assert.deepEqual(result.granted && result.allowed_channels, tiers[first].allowed_channels);
    }
  }
  const twice = await decide({ rules: [tiers[0], rule({ allowed_channels: ['in-app'] })] });
  assert.deepEqual(twice.granted && twice.allowed_channels, ['push'], 'the first of two equal ones');
});

test('no rule matches: default_policy decides', async () => {
  for (const [type, intent] of [['LM', 'inform.x'], ['AA', 'collect.x']]) {
    assert.equal(await reason({}, type, intent), 'NO_MATCHING_RULE_DEFAULT_BLOCK');
    const open = await decide({ default_policy: 'allow' }, type, intent);
    assert.deepEqual(open.granted && open.allowed_channels, ['agent-inbox']);
  }
  assert.equal(await reason({ default_policy: 'allow' }, 'any'), 'UNKNOWN_SENDER_TYPE');
  assert.equal(await reason({ default_policy: 'allow' }, 'AA', 'any'), 'UNKNOWN_INTENT');
});

test('blocklists win over rules and over default_policy', async () => {
  assert.equal(await reason({ blocklist: [sender] }), 'SENDER_GLOBALLY_BLOCKED');
  assert.equal(await reason({ default_policy: 'allow', rules: [], blocklist: [sender] }), 'SENDER_GLOBALLY_BLOCKED');
  assert.equal(await reason({ default_policy: 'allow', rules: [rule({ blocklist: [sender] })] }), 'SENDER_RULE_BLOCKED');
  assert.equal(await reason({ blocklist: [owner], rules: [rule({ blocklist: [owner] })] }), 'granted');
});

test('time windows are UTC, without their end, and may pass midnight', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const at = async (time: string, [start_hour, start_minute, end_hour, end_minute]: number[]) => {
    t.mock.timers.setTime(Date.parse(`2026-12-24T${time}Z`));
    return reason({ rules: [rule({ time_window: { start_hour, start_minute, end_hour, end_minute } })] });
  };
  const [day, night] = [[9, 30, 17, 0], [22, 0, 6, 15]];
  for (const time of ['09:30:00', '16:59:59']) assert.equal(await at(time, day), 'granted');
  for (const time of ['09:29:59', '17:00:00']) assert.equal(await at(time, day), 'OUTSIDE_TIME_WINDOW');
  for (const time of ['22:00:00', '00:00:00', '06:14:59']) assert.equal(await at(time, night), 'granted');
  for (const time of ['21:59:59', '06:15:00']) assert.equal(await at(time, night), 'OUTSIDE_TIME_WINDOW');
});

test('webhook_url reaches delivery from the record that was checked', async () => {
  const result = await decide({ webhook_url: 'https://example.com/hook', rules: [rule({ allowed_channels: ['webhook'] })] });
  assert.equal(result.granted && result.webhook_url, 'https://example.com/hook');
});
