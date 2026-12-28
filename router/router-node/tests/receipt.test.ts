/**
 * A delivered message gets a receipt signed by the router, which the SDK's
 * verifyReceipt checks offline. A refusal gets none, and a receipt shows only
 * the rule that matched.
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
      { sender_type: 'AA', intent: 'inform', allowed_channels: ['agent-inbox'], blocklist: [BLOCKED] },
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

test('it shows the matched rule only, without its blocklist', async () => {
  const { receipt } = await delivered();
  assert.deepEqual(receipt.rule, { sender_type: 'AA', intent: 'inform', allowed_channels: ['agent-inbox'] });
  const text = JSON.stringify(receipt);
  assert.ok(!text.includes(BLOCKED.slice(8)), 'no blocked sender');
  assert.ok(!text.includes('escalate') && !text.includes('sms'), 'no other rule');
});

test('a default allow says so and names no rule', async () => {
  const { receipt, envelope } = await delivered(open.recipient_did);
  assert.equal(receipt.decision, 'DEFAULT_ALLOW');
  assert.equal('rule' in receipt, false);
  assert.equal(await verify(receipt, envelope, open), true);
});

test('a changed rule, envelope or signature fails', async () => {
  const { receipt, envelope } = await delivered();
  const changedRule = { ...receipt, rule: { ...receipt.rule!, allowed_channels: ['sms' as const] } };
  assert.equal(await verify(changedRule, envelope), false, 'rule');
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
