/**
 * CHI/1.0 Protocol — delivery receipts (protocol-spec.md §7.8)
 *
 * After a delivery, a router that has a receipt key answers /v1/send with a
 * receipt it signed: the hash of the envelope, a salted hash of the recipient's
 * signed preference record, the decision, the channel and the time.
 * `verifyReceipt` checks one offline. A receipt shows what the router decided;
 * it is not proof that the recipient consented.
 */

import { canonicalJSONOf, verifyObject } from './envelope'
import type { ChiEnvelope, DeliveryReceipt, PreferenceRecord } from './types'

const RECEIPT_ACTION = 'receipt.delivery'

/** Hex SHA-256 of the canonical JSON of `value`, with its signature. */
async function hashOf(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJSONOf(value))
  type Subtle = { digest(algorithm: string, data: Uint8Array): Promise<ArrayBuffer> }
  const subtle = (globalThis as { crypto?: { subtle?: Subtle } }).crypto?.subtle
  let digest: Uint8Array
  if (subtle) {
    digest = new Uint8Array(await subtle.digest('SHA-256', bytes))
  } else {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const nodeCrypto = require('crypto') as typeof import('crypto')
    digest = new Uint8Array(nodeCrypto.createHash('sha256').update(bytes).digest())
  }
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** The public key in a recipient DID, however the sender wrote it (`did:chi:X`, `did:cosmos:<chain>:X`, `X#AA`). */
const RECIPIENT_KEY = /^(?:did:chi:|did:cosmos:[^:#]+:)?([0-9a-f]{64})(?:#[A-Z]{2})?$/

/**
 * True when `receipt` is signed by `router_did` and is for `envelope` and its
 * recipient; with `preferences`, also that it names that record and the
 * recipient signed it. It does not re-check the router's decision against the
 * record: the router vouches for that with its signature, and a receipt is not
 * proof of the recipient's consent. Makes no network request.
 *
 * @param router_did  - the router you trust, as its /v1/health shows in
 *                      `registry.receipt_did`, or for an older receipt in
 *                      `registry.receipt_retired_dids`. Any key can sign a
 *                      receipt, so this is required.
 * @param envelope    - the signed envelope that was sent
 * @param preferences - the recipient's signed record, when you have it
 */
export async function verifyReceipt(
  receipt: DeliveryReceipt,
  expected: { router_did: string; envelope: ChiEnvelope; preferences?: PreferenceRecord }
): Promise<boolean> {
  if (typeof receipt !== 'object' || receipt === null) return false
  if (receipt.action !== RECEIPT_ACTION || receipt.router_did !== expected.router_did) return false
  if (receipt.message_id !== expected.envelope.message_id) return false
  const key = RECIPIENT_KEY.exec(expected.envelope.recipient_did)?.[1]
  if (!key || receipt.recipient_did !== `did:chi:${key}`) return false
  if (receipt.envelope_hash !== (await hashOf(expected.envelope))) return false
  const prefs = expected.preferences
  if (prefs) {
    if (prefs.recipient_did !== receipt.recipient_did) return false
    if (typeof receipt.preferences_salt !== 'string') return false
    const hash = await hashOf({ record: prefs, salt: receipt.preferences_salt })
    if (receipt.preferences_hash !== hash) return false
    if (!(await verifyObject(prefs, prefs.recipient_did))) return false
  }
  return verifyObject(receipt, receipt.router_did)
}
