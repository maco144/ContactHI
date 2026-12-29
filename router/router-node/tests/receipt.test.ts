/**
 * A delivered message gets a receipt signed by the router, which the SDK's
 * verifyReceipt checks offline. A refusal gets none, and a receipt shows no
 * rule, hour or limit of the recipient's record.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, Server } from 'node:http';
import express from 'express';
import {
  createEnvelope, didFromPrivateKey, signEnvelope, signPreferences, verifyReceipt,
} from '../../../sdk/src';
import type { ChiEnvelope, DeliveryReceipt, PreferenceRecord } from '../../../sdk/src';
import { FakeSpacetime, listen } from './fakeSpacetime';
import { installJsonBody } from '../src/middleware/jsonBody';

const ROUTER_KEY = 'd'.repeat(64); // test keys, used nowhere else
const SENDER_KEY = 'a'.repeat(64);
const BLOCKED_KEY = 'b'.repeat(64);
const RECIPIENT_KEY = 'c'.repeat(64);
const OPEN_KEY = 'e'.repeat(64);

const db = new FakeSpacetime();
let router: Server, url: string, ROUTER_DID: string, BLOCKED: string;
let record: PreferenceRecord, open: PreferenceRecord;

before(async () => {
  process.env.SPACETIMEDB_URL = await listen(db.server);
  process.env.ROUTER_RECEIPT_KEY = ROUTER_KEY;
  delete process.env.NULLCONE_URL;
  ROUTER_DID = await didFromPrivateKey(ROUTER_KEY);
  BLOCKED = await didFromPrivateKey(BLOCKED_KEY);

  record = await signPreferences({
    default_policy: 'block',
    rules: [
      {
        sender_type: 'AA', intent: 'inform', allowed_channels: ['agent-inbox'], blocklist: [BLOCKED],
        time_window: { start_hour: 0, start_minute: 0, end_hour: 23, end_minute: 59 },
        rate_limit: { count: 1000, period_seconds: 3600 },
      },
      { sender_type: 'any', intent: 'escalate', allowed_channels: ['sms'] },
    ],
  }, RECIPIENT_KEY);
  open = await signPreferences({ rules: [], default_policy: 'allow' }, OPEN_KEY);
  for (const r of [record, open]) db.records.set(r.recipient_did, [JSON.stringify(r), r.created_at]);

  const { sendRouter } = await import('../src/routes/send');
  const app = express();
  installJsonBody(app);
  app.use('/v1/send', sendRouter);
  router = createServer(app);
  url = await listen(router);
});
after(() => {
  delete process.env.ROUTER_RECEIPT_KEY;
  router.close();
  db.server.close();
});

async function send(to: string, key = SENDER_KEY, intent = 'inform.test' as const) {
  const envelope = await signEnvelope(createEnvelope({
    sender_did: await didFromPrivateKey(key),
    sender_type: 'AA',
    recipient_did: to,
    intent,
    content: 'hi',
  }), key);
  const res = await fetch(`${url}/v1/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(envelope),
  });
  const body = (await res.json()) as { status: string; receipt?: DeliveryReceipt };
  return { status: res.status, body, envelope };
}

async function delivered(to = record.recipient_did) {
  const { status, body, envelope } = await send(to);
  assert.equal(status, 202);
  assert.equal(body.status, 'delivered');
  assert.ok(body.receipt, 'a delivery has a receipt');
  return { receipt: body.receipt, envelope };
}

const verify = (receipt: DeliveryReceipt, envelope: ChiEnvelope, preferences?: PreferenceRecord) =>
  verifyReceipt(receipt, { router_did: ROUTER_DID, envelope, preferences });

test('the receipt of a delivery verifies, with and without the record', async () => {
  const { receipt, envelope } = await delivered();
  assert.equal(await verify(receipt, envelope), true);
  assert.equal(await verify(receipt, envelope, record), true);
  assert.deepEqual(
    [receipt.router_did, receipt.message_id, receipt.recipient_did, receipt.channel, receipt.decision],
    [ROUTER_DID, envelope.message_id, record.recipient_did, 'agent-inbox', 'RULE_MATCH'],
  );
  assert.ok(Math.abs(receipt.issued_at - Date.now()) < 60_000);
});

test('it shows the decision and channel, no rule, and a new salt every time', async () => {
  const first = await delivered();
  const second = await delivered();
  assert.deepEqual(
    Object.keys(first.receipt).sort(),
    ['action', 'channel', 'decision', 'envelope_hash', 'issued_at', 'message_id', 'preferences_hash',
      'preferences_salt', 'recipient_did', 'router_did', 'signature'],
  );
  const text = JSON.stringify(first.receipt);
  for (const hidden of [BLOCKED.slice(8), 'blocklist', 'time_window', 'start_hour', 'rate_limit', 'period_seconds', 'escalate', 'sms']) {
    assert.ok(!text.includes(hidden), `shows ${hidden}`);
  }
  assert.match(first.receipt.preferences_salt, /^[0-9a-f]{64}$/);
  assert.notEqual(first.receipt.preferences_salt, second.receipt.preferences_salt);
  assert.notEqual(first.receipt.preferences_hash, second.receipt.preferences_hash, 'one record, two hashes');
  assert.equal(await verify(second.receipt, second.envelope, record), true);
});

test('the key may have spaces around it; a refused retired DID is skipped by position', async () => {
  const { loadReceiptKey, retiredReceiptDids } = await import('../src/services/receipt');
  assert.equal(loadReceiptKey(` ${ROUTER_KEY}\n`)?.did, ROUTER_DID);
  assert.equal(loadReceiptKey('  '), null);
  const { config } = await import('../src/config');
  const c = config as { receipt_retired_dids: string };
  const before = c.receipt_retired_dids;
  const OLD = open.recipient_did;
  try {
    c.receipt_retired_dids = ` ${BLOCKED} , ${OLD},`;
    assert.deepEqual(retiredReceiptDids(), { dids: [BLOCKED, OLD], skipped: [] });
    c.receipt_retired_dids = [
      'did:chi:ABC', BLOCKED, ROUTER_KEY, `did:chi:${ROUTER_KEY.toUpperCase()}`, ROUTER_DID, OLD, BLOCKED,
    ].join(',');
    assert.deepEqual(retiredReceiptDids(), {
      dids: [BLOCKED, OLD],
      skipped: [
        { entry: 1, reason: 'is not did:chi:<64 lowercase hex>' },
        { entry: 3, reason: 'holds ROUTER_RECEIPT_KEY' },
        { entry: 4, reason: 'holds ROUTER_RECEIPT_KEY' },
        { entry: 5, reason: 'is the current receipt DID' },
        { entry: 7, reason: 'repeats an earlier entry' },
      ],
    });
  } finally {
    c.receipt_retired_dids = before;
  }
});

test('a default allow says so and names no rule', async () => {
  const { receipt, envelope } = await delivered(open.recipient_did);
  assert.equal(receipt.decision, 'DEFAULT_ALLOW');
  assert.equal(await verify(receipt, envelope, open), true);
});

test('a changed rule, envelope or signature fails', async () => {
  const { receipt, envelope } = await delivered();
  assert.equal(await verify({ ...receipt, preferences_salt: '0'.repeat(64) }, envelope), false, 'salt');
  assert.equal(await verify({ ...receipt, decision: 'DEFAULT_ALLOW' }, envelope), false, 'decision');
  assert.equal(await verify({ ...receipt, channel: 'email' }, envelope), false, 'channel');
  assert.equal(await verify({ ...receipt, issued_at: receipt.issued_at + 1 }, envelope), false, 'time');

  assert.equal(await verify(receipt, { ...envelope, payload: 'changed' }), false, 'envelope');
  const otherSig = (envelope.signature![0] === '0' ? '1' : '0') + envelope.signature!.slice(1);
  assert.equal(await verify(receipt, { ...envelope, signature: otherSig }), false, 'envelope signature');

  const badSig = (receipt.signature[0] === '0' ? '1' : '0') + receipt.signature.slice(1);
  assert.equal(await verify({ ...receipt, signature: badSig }, envelope), false, 'receipt signature');
});

test('another record or another router fails', async () => {
  const { receipt, envelope } = await delivered();
  assert.equal(await verify(receipt, envelope, open), false, 'other record');
  assert.equal(
    await verifyReceipt(receipt, { router_did: await didFromPrivateKey(SENDER_KEY), envelope }),
    false,
    'other router',
  );
  // A receipt re-signed by someone else is refused for the router you trust.
  const forged = { ...receipt, router_did: await didFromPrivateKey(SENDER_KEY) };
  assert.equal(await verify(forged, envelope), false, 'forged');
});

test('a refusal has no receipt', async () => {
  for (const { to, key } of [
    { to: record.recipient_did, key: BLOCKED_KEY }, // blocklisted by the rule
    { to: `did:chi:${'f'.repeat(64)}`, key: SENDER_KEY }, // no record
  ]) {
    const { status, body } = await send(to, key);
    assert.equal(status, 403);
    assert.equal('receipt' in body, false);
  }
});
