/** deliverWebhook(): only public addresses, only the address that was checked, no redirects. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, Server } from 'node:https';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import type { ChiEnvelope } from '../src/middleware/validate';
import './receiptKey'; // first: config reads ROUTER_RECEIPT_KEY when it loads
import { deliverWebhook, isPublicAddress, WebhookNet } from '../src/services/delivery';
import type { PreferenceRecord } from '../src/services/preferences';
import { issueReceipt } from '../src/services/receipt';
import { createEnvelope, didFromPrivateKey, signEnvelope, signPreferences, verifyWebhook } from '../../../sdk/src';
import { ROUTER_KEY } from './receiptKey';

const fixture = (name: string) => readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
const ca = fixture('webhook.test.crt');
const message = { message_id: 'm1', sender_did: 'did:chi:x', sender_type: 'AA', intent: 'inform.test',
  payload_type: 'text/plain', payload: 'hi', created_at: 1 } as ChiEnvelope;

let seen: { host?: string; url?: string; body: string; headers?: import('node:http').IncomingHttpHeaders }[] = [];
let answer: (res: import('node:http').ServerResponse) => void;
const server: Server = createServer({ key: fixture('webhook.test.key'), cert: ca }, (req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => { seen.push({ host: req.headers.host, url: req.url, body, headers: req.headers }); answer(res); });
});
let port: number;
before(() => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => {
  port = (server.address() as import('node:net').AddressInfo).port;
  resolve();
})));
after(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => { seen = []; answer = (res) => res.end('ok'); });

/** A stand-in for public DNS: 127.0.0.1 (where the test server is) counts as public, nothing else does. */
function net(...answers: string[][]): WebhookNet & { asked: number } {
  const n = {
    asked: 0, ca, timeout_ms: 1000,
    resolve: async () => (answers[n.asked++] ?? answers[answers.length - 1]).map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
    isPublic: (address: string) => address === '127.0.0.1',
  };
  return n;
}
const hook = (host = 'webhook.test') => `https://${host}:${port}/hook?x=1`;

test('every kind of address that is not public is refused, public ones are not', () => {
  const refused = [
    '0.0.0.0', '0.1.2.3', '10.0.0.1', '100.64.0.1', '100.127.255.255', '127.0.0.1', '127.255.0.1',
    '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.8', '192.0.2.1', '192.88.99.1', '192.31.196.1', '192.52.193.1', '192.175.48.1',
    '192.168.1.1', '192.168.255.255', '10.255.255.255', '169.254.255.255', '198.19.255.255', '198.18.0.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '239.255.255.250',
    '240.0.0.1', '255.255.255.255',
    '::', '::1', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', 'fec0::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::127.0.0.1', '64:ff9b::a00:1', '64:ff9b:1::1',
    '2002:7f00:1::1', '2002:a00:1::1', '2001::1', '2001:0:4136:e378::1', '2001:db8::1', '3fff::1',
    'example.com', '', '1.2.3', '08.8.8.8',
  ];
  for (const address of refused) assert.equal(isPublicAddress(address), false, address);
  for (const address of ['8.8.8.8', '1.1.1.1', '100.128.0.1', '172.32.0.1', '2606:4700::1111', '2a00:1450:4001::1']) {
    assert.equal(isPublicAddress(address), true, address);
  }
});

test('a public name: POSTed to the checked address, TLS checked against the name', async () => {
  const result = await deliverWebhook(hook(), message, net(['127.0.0.1']));
  assert.deepEqual(result, { success: true, channel: 'webhook' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].host, `webhook.test:${port}`);
  assert.equal(seen[0].url, '/hook?x=1');
  assert.equal(JSON.parse(seen[0].body).message_id, 'm1');
});

test('internal hosts, written as an address or as a name, are refused without connecting', async () => {
  for (const host of ['127.0.0.1', '[::1]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '0.0.0.0', 'localhost', '169.254.169.254', '[fe80::1]']) {
    const result = await deliverWebhook(hook(host), message);
    assert.deepEqual(result, { success: false, channel: 'webhook', error: 'WEBHOOK_FAILED' }, host);
  }
  const plain = await deliverWebhook(`http://webhook.test:${port}/`, message, net(['127.0.0.1']));
  assert.equal(plain.error, 'WEBHOOK_FAILED', 'http:// is refused');
  assert.equal(seen.length, 0);
});

test('a name with a public and a private address is refused', async () => {
  for (const both of [['127.0.0.1', '10.0.0.1'], ['10.0.0.1', '127.0.0.1'], ['127.0.0.1', '::1'], []]) {
    const result = await deliverWebhook(hook(), message, net(both));
    assert.equal(result.error, 'WEBHOOK_FAILED', both.join());
  }
  assert.equal(seen.length, 0);
});

test('a name that changes after the check: resolved once, the checked address is used', async () => {
  const changing = net(['127.0.0.1'], ['10.0.0.1']);
  assert.equal((await deliverWebhook(hook(), message, changing)).success, true);
  assert.equal(changing.asked, 1);
  assert.equal(seen.length, 1);
});

test('a certificate for another name is refused', async () => {
  const result = await deliverWebhook(hook('other.test'), message, net(['127.0.0.1']));
  assert.equal(result.error, 'WEBHOOK_FAILED');
  assert.equal(seen.length, 0);
});

test('a redirect to an internal address is not followed', async () => {
  answer = (res) => { res.writeHead(307, { location: `https://127.0.0.1:${port}/internal` }).end(); };
  const result = await deliverWebhook(hook(), message, net(['127.0.0.1']));
  assert.deepEqual(result, { success: false, channel: 'webhook', error: 'WEBHOOK_HTTP_307' });
  assert.deepEqual(seen.map((s) => s.url), ['/hook?x=1']);
});

test('the time limit covers DNS and the request; an endless answer is not read', async () => {
  const hanging = { ...net(), resolve: () => new Promise<never>(() => {}) };
  let start = Date.now();
  assert.equal((await deliverWebhook(hook(), message, hanging)).error, 'WEBHOOK_FAILED');
  assert.ok(Date.now() - start < 2000);

  answer = () => {}; // never answers
  start = Date.now();
  assert.equal((await deliverWebhook(hook(), message, net(['127.0.0.1']))).error, 'WEBHOOK_FAILED');
  assert.ok(Date.now() - start < 2000);

  answer = (res) => { res.writeHead(200); const more = (err?: unknown) => { if (!err) res.write('x'.repeat(65536), more); }; more(); };
  assert.equal((await deliverWebhook(hook(), message, net(['127.0.0.1']))).success, true);
});

test('a real delivery carries the envelope as signed, and the SDK accepts it at the receiver', async () => {
  const sender_key = 'a'.repeat(64); // test keys, used nowhere else
  const recipient_did = await didFromPrivateKey('c'.repeat(64));
  const signed = await signEnvelope(createEnvelope({
    sender_did: await didFromPrivateKey(sender_key),
    sender_type: 'AA',
    recipient_did: `${recipient_did}#AA`, // another spelling of the same recipient, signed as written
    intent: 'inform.test',
    content: 'hi',
    priority: 7,
  }), sender_key);
  assert.equal((await deliverWebhook(hook(), signed as ChiEnvelope, net(['127.0.0.1']))).success, true);
  const body = JSON.parse(seen[0].body);
  assert.deepEqual(body.envelope, signed, 'whole, with signature, recipient_did, ttl_seconds and priority');
  assert.deepEqual(
    [body.chi_version, body.message_id, body.sender_did, body.sender_type, body.intent, body.payload_type, body.payload, body.created_at],
    ['1.0', signed.message_id, signed.sender_did, 'AA', 'inform.test', signed.payload_type, signed.payload, signed.created_at],
    'the fields bodies had before are still there',
  );
  assert.equal(seen[0].headers?.['x-chi-message-id'], signed.message_id);
  assert.deepEqual(await verifyWebhook(seen[0].body, { recipient_did }), signed);
  assert.deepEqual(await verifyWebhook(body, { recipient_did }), signed);
  assert.equal(await verifyWebhook(body, { recipient_did: await didFromPrivateKey('d'.repeat(64)) }), null);
});

test('with a receipt key, the body carries the router\'s receipt, and a receiver that expects one checks it', async () => {
  const sender_key = 'a'.repeat(64); // test keys, used nowhere else
  const router_did = await didFromPrivateKey(ROUTER_KEY);
  const record = await signPreferences({ rules: [], default_policy: 'allow' }, 'c'.repeat(64));
  const recipient_did = record.recipient_did;
  const signed = await signEnvelope(createEnvelope({
    sender_did: await didFromPrivateKey(sender_key), sender_type: 'AA', recipient_did, intent: 'inform.test', content: 'hi',
  }), sender_key);
  const receipt = issueReceipt(signed, { record: record as PreferenceRecord }, 'webhook');
  assert.ok(receipt);

  const result = await deliverWebhook(hook(), signed as ChiEnvelope, net(['127.0.0.1']), receipt);
  assert.deepEqual(result, { success: true, channel: 'webhook', receipt }, 'the sender gets the same receipt');
  const body = JSON.parse(seen[0].body);
  assert.deepEqual(body.receipt, receipt);
  assert.deepEqual(body.envelope, signed, 'the other fields stay as they were');
  assert.equal(body.payload, signed.payload);
  assert.deepEqual(await verifyWebhook(seen[0].body, { recipient_did, router_did }), signed);

  // The same envelope posted straight to the URL, by a sender the rules block, has no receipt.
  const { receipt: _, ...direct } = body;
  assert.equal(await verifyWebhook(direct, { recipient_did, router_did }), null);
  assert.deepEqual(await verifyWebhook(direct, { recipient_did }), signed, 'a receiver that expects none still accepts it');
  // Another router's receipt is refused.
  assert.equal(await verifyWebhook(body, { recipient_did, router_did: await didFromPrivateKey('e'.repeat(64)) }), null);
});
