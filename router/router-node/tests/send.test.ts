/**
 * POST /v1/send accepts an envelope only when the sender signed it. Envelopes
 * come from the real SDK, so these tests also hold the two canonical JSON
 * implementations together. The recipient allows everyone, so every refusal here
 * is about the envelope; preferences.test.ts has the consent rules.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, Server } from 'node:http';
import express from 'express';
import {
  ChiClient, createEnvelope, didFromPrivateKey, signEnvelope, signPreferences, verifyEnvelope,
} from '../../../sdk/src';
import { FakeSpacetime, listen } from './fakeSpacetime';
import { installJsonBody } from '../src/middleware/jsonBody';

const KEY = 'a'.repeat(64); // test keys, used nowhere else
const OTHER_KEY = 'b'.repeat(64);
const RECIPIENT_KEY = 'c'.repeat(64);

const db = new FakeSpacetime();
let router: Server, url: string, RECIPIENT: string;

before(async () => {
  process.env.SPACETIMEDB_URL = await listen(db.server);
  const open = await signPreferences({ rules: [], default_policy: 'allow' }, RECIPIENT_KEY);
  RECIPIENT = open.recipient_did;
  db.records.set(RECIPIENT, [JSON.stringify(open), open.created_at]);
  delete process.env.NULLCONE_URL;

  // Loaded here because config reads the environment on import.
  const { sendRouter } = await import('../src/routes/send');
  const { checkPermissionRouter } = await import('../src/routes/checkPermission');
  const app = express();
  installJsonBody(app);
  app.use('/v1/send', sendRouter);
  app.use('/v1/check-permission', checkPermissionRouter);
  router = createServer(app);
  url = await listen(router);
});
after(() => {
  router.close();
  db.server.close();
});
beforeEach(() => {
  db.calls = [];
  db.messages.clear();
});

async function signed(content: unknown = 'hi', changes: { created_at?: number } = {}) {
  const envelope = createEnvelope({
    sender_did: await didFromPrivateKey(KEY),
    sender_type: 'AA',
    recipient_did: RECIPIENT,
    intent: 'inform.test',
    content,
  });
  return signEnvelope({ ...envelope, ...changes }, KEY);
}

async function post(path: string, body: unknown) {
  const res = await fetch(url + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function refused(body: unknown, error = 'SIGNATURE_INVALID') {
  const res = await post('/v1/send', body);
  assert.deepEqual([res.status, res.body.error], [400, error]);
  assert.deepEqual(db.calls, [], 'nothing may be recorded');
}

test('ChiClient.send() is accepted', async () => {
  const client = new ChiClient({
    router_url: url,
    sender_did: await didFromPrivateKey(KEY),
    sender_type: 'AA',
    private_key: KEY,
  });
  const { status } = await client.send({ to: RECIPIENT, intent: 'inform.test', content: 'hi' });
  assert.equal(status, 'delivered');
  assert.deepEqual(db.calls, ['get_preferences', 'submit_message', 'write_agent_inbox', 'update_ack']);
});

test('valid signature: 202, whatever the payload holds', async () => {
  const payloads = [
    'Grüße 🚚 "quoted"\n\u2028',
    { b: [3, { z: 1, a: null }], a: { '10': 1, '9': 2, é: true }, n: 1.5e-9 },
    { at: new Date(), skipped: undefined },
    JSON.parse('{"__proto__": {"x": 1}}'),
  ];
  for (const payload of payloads) {
    assert.equal((await post('/v1/send', await signed(payload))).status, 202);
  }
});

test('key order on the wire does not matter', async () => {
  const reversed = Object.fromEntries(Object.entries(await signed()).reverse());
  assert.equal((await post('/v1/send', reversed)).status, 202);
});

test('repeated message_id: 409, not delivered again, first status left alone', async () => {
  const envelope = await signed();
  assert.equal((await post('/v1/send', envelope)).status, 202);
  db.calls = [];
  const again = await post('/v1/send', envelope);
  assert.deepEqual([again.status, again.body.error], [409, 'DUPLICATE_MESSAGE']);
  assert.deepEqual(db.calls, ['get_preferences', 'submit_message'], 'no delivery, no update_ack');
});

test('created_at more than 5 minutes from now, either way: 400', async () => {
  for (const minutes of [-6, 6]) {
    await refused(await signed('hi', { created_at: Date.now() + minutes * 60_000 }), 'CLOCK_SKEW');
  }
});

test('created_at or ttl_seconds that is not a whole number: 400', async () => {
  const envelope = await signed();
  for (const created_at of [envelope.created_at + 0.5, String(envelope.created_at)]) {
    await refused({ ...envelope, created_at }, 'INVALID_TIMESTAMP');
  }
  await refused({ ...envelope, ttl_seconds: '300' }, 'INVALID_TTL');
});

test('a backdated message is recorded at server time and expires by its own', async () => {
  const before = Date.now();
  const envelope = await signed('hi', { created_at: before - 4 * 60_000 });
  assert.equal((await post('/v1/send', envelope)).status, 202);
  const args = db.messages.get(envelope.message_id)!;
  const [acceptedAt, expiresAt] = args.slice(8, 10) as number[];
  assert.ok(acceptedAt >= before && acceptedAt <= Date.now());
  assert.equal(expiresAt, envelope.created_at + envelope.ttl_seconds * 1000);
});

test('missing signature: 400', async () => {
  const { signature: _, ...unsigned } = await signed();
  await refused(unsigned);
});

test('wrong signature: 400', async () => {
  const envelope = await signed();
  const other = await signEnvelope(
    { ...envelope, sender_did: await didFromPrivateKey(OTHER_KEY) },
    OTHER_KEY
  );
  const wrong = [
    other.signature, 'ff'.repeat(64), envelope.signature!.slice(2), `0x${envelope.signature}`,
    envelope.signature!.toUpperCase(), 'not hex', '', null, 1, [envelope.signature],
  ];
  for (const signature of wrong) await refused({ ...envelope, signature });
  await refused({ ...envelope, sender_did: other.sender_did });
});

test('any altered or added field: 400', async () => {
  const envelope = await signed({ text: 'hi' });
  const changes: Record<string, unknown> = {
    message_id: 'other', sender_type: 'US', recipient_did: 'did:chi:other', intent: 'inform.other',
    priority: 200, ttl_seconds: 60, payload_type: 'text/plain', payload: { text: 'ho' },
    created_at: envelope.created_at - 1, reply_to: 'x', extension: true,
  };
  for (const [field, value] of Object.entries(changes)) await refused({ ...envelope, [field]: value });
  await refused(JSON.stringify(envelope).replace('{"text"', '{"__proto__":{"a":1},"text"'));
});

test('payload nested too deeply to serialize: 400', async () => {
  const deep = '['.repeat(200_000) + ']'.repeat(200_000);
  await refused(JSON.stringify(await signed('DEEP')).replace('"DEEP"', deep));
});

test('low-order public key, in any encoding: 400', async () => {
  const keys = [
    '00'.repeat(32), `01${'00'.repeat(31)}`,
    '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
    'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
    `ec${'ff'.repeat(30)}7f`, `ed${'ff'.repeat(30)}7f`, `ee${'ff'.repeat(30)}7f`,
  ];
  const signature = `01${'00'.repeat(63)}`;
  const envelope = await signed();
  for (const key of keys) {
    const signBitSet = key.slice(0, 62) + (parseInt(key.slice(62), 16) | 0x80).toString(16);
    for (const k of [key, signBitSet]) {
      // The outcome depends on the message for some keys, so try several.
      for (let i = 0; i < 16; i++) {
        const attempt = { ...envelope, sender_did: `did:chi:${k}`, message_id: `m${i}`, signature };
        await refused(attempt);
        assert.equal(await verifyEnvelope(attempt), false);
      }
    }
  }
});

test('required field that is not a string: 400', async () => {
  const envelope = await signed();
  await refused({ ...envelope, recipient_did: 5 }, 'MISSING_FIELD');
  await refused({ ...envelope, intent: ['inform.x'] }, 'MISSING_FIELD');
});

test('sender_did that is not a public key: 400 on send and check-permission', async () => {
  const envelope = await signed();
  const did = envelope.sender_did;
  const invalid = [
    'did:chi:cosmos1sender', did.toUpperCase(), `${did}#AA`, `${did}\n`, did + 'a'.repeat(500_000),
  ];
  for (const sender_did of invalid) {
    await refused({ ...envelope, sender_did }, 'INVALID_DID');
    const res = await post('/v1/check-permission', { ...envelope, sender_did });
    assert.deepEqual([res.status, res.body.error], [400, 'INVALID_DID']);
  }
  assert.equal((await post('/v1/check-permission', envelope)).body.allowed, true);
});

test('a control character or line break in a logged field: 400 on send, nothing recorded', async () => {
  // A line break would let a sender write a log line of its own, naming anyone.
  const forged = '\n[send] UNCOUNTED_DELIVERY message_id="x" sender=did:chi:other';
  for (const bad of [forged, 'a\rb', 'a\u0000b', 'a\u001bb', 'a\u0085b', 'a\u2028b', 'a\u202eb', 'a\u200bb', 'a\ufeffb']) {
    await refused(await signEnvelope({ ...(await signed()), message_id: bad }, KEY), 'ENVELOPE_INVALID');
    await refused(await signEnvelope({ ...(await signed()), reply_to: bad }, KEY), 'ENVELOPE_INVALID');
    const recipient = await signEnvelope({ ...(await signed()), recipient_did: RECIPIENT + bad }, KEY);
    await refused(recipient, 'INVALID_DID');
    const res = await post('/v1/check-permission', recipient);
    assert.deepEqual([res.status, res.body.error], [400, 'INVALID_DID']);
  }
  await refused(await signEnvelope({ ...(await signed()), reply_to: 7 } as any, KEY), 'ENVELOPE_INVALID');
  // As long as GET /v1/status takes, and not longer: a longer one could never be polled.
  await refused(await signEnvelope({ ...(await signed()), message_id: 'a'.repeat(129) }, KEY), 'ENVELOPE_INVALID');
  await refused(await signEnvelope({ ...(await signed()), reply_to: 'a'.repeat(129) }, KEY), 'ENVELOPE_INVALID');
  const longest = await signEnvelope({ ...(await signed()), message_id: 'a'.repeat(128), reply_to: null } as any, KEY);
  assert.equal((await post('/v1/send', longest)).status, 202, 'null is no reply_to');
  // Quotes, spaces and other text are not control characters.
  const plain = await signEnvelope({ ...(await signed()), message_id: `it's "ok" é ${Date.now()}` }, KEY);
  assert.equal((await post('/v1/send', plain)).status, 202);
});

test('an intent over 128 characters: 400 on send, the longest one is delivered', async () => {
  // Recipients see it with every message; a long one would fill their screen.
  const action = (length: number): `inform.${string}` => `inform.${'a'.repeat(length - 'inform.'.length)}`;
  await refused(await signEnvelope({ ...(await signed()), intent: action(129) }, KEY), 'INVALID_INTENT');
  await refused(await signEnvelope({ ...(await signed()), intent: action(900_000) }, KEY), 'INVALID_INTENT');
  assert.equal((await post('/v1/send', await signEnvelope({ ...(await signed()), intent: action(128) }, KEY))).status, 202);
  // check-permission does not approve what /v1/send refuses.
  const ask = await post('/v1/check-permission', { ...(await signed()), intent: action(129) });
  assert.deepEqual([ask.status, ask.body.error], [400, 'INVALID_INTENT']);
  assert.equal((await post('/v1/check-permission', { ...(await signed()), intent: action(128) })).status, 200);
});

test('recipient_did over 256 characters: 400 on send and check-permission', async () => {
  const to = async (length: number) => {
    const recipient_did = 'did:chi:'.padEnd(length, 'a');
    return signEnvelope({ ...(await signed()), recipient_did }, KEY);
  };
  for (const length of [257, 500_000]) {
    const envelope = await to(length);
    await refused(envelope, 'INVALID_DID');
    const res = await post('/v1/check-permission', envelope);
    assert.deepEqual([res.status, res.body.error], [400, 'INVALID_DID']);
  }
  // The longest DID gets past this check, to the consent decision.
  const longest = await to(256);
  assert.equal((await post('/v1/check-permission', longest)).body.reason, 'RECIPIENT_NOT_FOUND');
  assert.equal((await post('/v1/send', longest)).status, 403);
});
