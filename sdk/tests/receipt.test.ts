/**
 * verifyReceipt offline. The router suite (receipt.test.ts there) checks real
 * receipts from /v1/send; these check the SDK on its own.
 */
import { createHash } from 'crypto'
import { createEnvelope, didFromPrivateKey, signEnvelope, signPreferences, verifyReceipt } from '../src'
import { canonicalize, signObject } from '../src/envelope'
import type { DeliveryReceipt } from '../src'

const ROUTER_KEY = 'd'.repeat(64) // test keys, used nowhere else
const SENDER_KEY = 'a'.repeat(64)
const RECIPIENT_KEY = 'c'.repeat(64)
const sha256 = (v: unknown) => createHash('sha256').update(canonicalize(v)).digest('hex')

async function fixture() {
  const router_did = await didFromPrivateKey(ROUTER_KEY)
  const prefs = await signPreferences({ rules: [], default_policy: 'allow' }, RECIPIENT_KEY)
  const envelope = await signEnvelope(createEnvelope({
    sender_did: await didFromPrivateKey(SENDER_KEY),
    sender_type: 'AA',
    recipient_did: prefs.recipient_did.slice('did:chi:'.length), // a bare key is the same recipient
    intent: 'inform.test',
    content: 'hi',
  }), SENDER_KEY)
  const preferences_salt = '5a'.repeat(32)
  const receipt: DeliveryReceipt = await signObject({
    action: 'receipt.delivery' as const,
    router_did,
    message_id: envelope.message_id,
    recipient_did: prefs.recipient_did,
    envelope_hash: sha256(envelope),
    preferences_hash: sha256({ record: prefs, salt: preferences_salt }),
    preferences_salt,
    decision: 'DEFAULT_ALLOW' as const,
    channel: 'agent-inbox' as const,
    issued_at: Date.now(),
  }, ROUTER_KEY)
  return { router_did, prefs, envelope, receipt }
}

test('a receipt verifies; a changed field, another router or another record does not', async () => {
  const { router_did, prefs, envelope, receipt } = await fixture()
  expect(await verifyReceipt(receipt, { router_did, envelope, preferences: prefs })).toBe(true)
  expect(await verifyReceipt({ ...receipt, channel: 'sms' }, { router_did, envelope })).toBe(false)
  expect(await verifyReceipt(receipt, { router_did: envelope.sender_did, envelope })).toBe(false)
  expect(await verifyReceipt(receipt, { router_did, envelope: { ...envelope, payload: 'x' } })).toBe(false)
  const other = await signPreferences({ rules: [], default_policy: 'block' }, RECIPIENT_KEY)
  expect(await verifyReceipt(receipt, { router_did, envelope, preferences: other })).toBe(false)
  // The salt is part of the hash.
  const resalted = await signObject({ ...receipt, preferences_salt: '00'.repeat(32) }, ROUTER_KEY)
  expect(await verifyReceipt(resalted, { router_did, envelope })).toBe(true)
  expect(await verifyReceipt(resalted, { router_did, envelope, preferences: prefs })).toBe(false)
  // The record must still be signed by the recipient.
  expect(await verifyReceipt(receipt, { router_did, envelope, preferences: { ...prefs, signature: '0'.repeat(128) } })).toBe(false)
})

test('a receipt for another recipient than the envelope names fails', async () => {
  const { router_did, envelope, receipt } = await fixture()
  const elsewhere = await signObject({ ...receipt, recipient_did: `did:chi:${'e'.repeat(64)}` }, ROUTER_KEY)
  expect(await verifyReceipt(elsewhere, { router_did, envelope })).toBe(false)
})
