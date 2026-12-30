/**
 * CHI/1.0 Protocol — receiving a webhook delivery (protocol-spec.md §8.7)
 *
 * A router POSTs `{ ...copies of some fields, envelope }` to a recipient's
 * `webhook_url`, where `envelope` is the message exactly as the sender signed
 * it. Anyone who knows the URL can POST to it, so a receiver checks the
 * envelope with `verifyWebhook` and trusts only what it returns. A router with
 * a receipt key adds `receipt`, its delivery receipt (§7.8); with `router_did`
 * given, `verifyWebhook` requires it, so a sender cannot post a message to the
 * URL that the router did not let through.
 */

import { canonicalRecipient } from './did'
import { isExpired, validateEnvelope, verifyEnvelope } from './envelope'
import { verifyReceipt } from './receipt'
import type { ChiEnvelope, DeliveryReceipt } from './types'

/** Routers accept a message up to 5 minutes old and deliver at once; the rest is clock difference. */
const DEFAULT_MAX_AGE_MS = 10 * 60 * 1000
/** How far ahead of this clock `created_at` may be, as routers allow (spec §6.1). */
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000

/**
 * The signed envelope in a webhook body, or null when it is not one this
 * receiver should accept: not signed by the key in its `sender_did`, meant for
 * another recipient, older than `max_age_ms`, from the future, or past its TTL.
 * With `router_did`, also null unless the body carries a webhook delivery
 * receipt for this envelope signed by that router (or one of them).
 *
 * It does not remember messages. A body that passes can be posted again by
 * anyone who saw it, until it is too old; keep the `message_id`s you have
 * handled for `max_age_ms` and drop repeats.
 *
 * @param body          - the request body, parsed or as the raw string
 * @param recipient_did - your own DID, `did:chi:<public key>`
 * @param max_age_ms    - oldest `created_at` to accept, default 10 minutes
 * @param router_did    - the router you trust, as its /v1/health shows in
 *                        `registry.receipt_did`, or several (other routers,
 *                        `registry.receipt_retired_dids`); when given, a body
 *                        without a valid receipt from one of them is refused
 * @param now           - the current time in Unix ms, for tests
 */
export async function verifyWebhook(
  body: unknown,
  expected: { recipient_did: string; max_age_ms?: number; router_did?: string | string[]; now?: number }
): Promise<ChiEnvelope | null> {
  let parsed = body
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed)
    } catch {
      return null
    }
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const envelope = (parsed as { envelope?: unknown }).envelope
  if (!validateEnvelope(envelope)) return null

  const me = canonicalRecipient(expected.recipient_did)
  if (!me || canonicalRecipient(envelope.recipient_did) !== me) return null

  const now = expected.now ?? Date.now()
  const age = now - envelope.created_at
  if (age > (expected.max_age_ms ?? DEFAULT_MAX_AGE_MS) || age < -MAX_CLOCK_SKEW_MS) return null
  if (isExpired(envelope, now)) return null

  if (!(await verifyEnvelope(envelope))) return null

  if (expected.router_did !== undefined) {
    const receipt = (parsed as { receipt?: DeliveryReceipt }).receipt
    if (typeof receipt !== 'object' || receipt === null || receipt.channel !== 'webhook') return null
    const trusted = ([] as string[]).concat(expected.router_did)
    if (!trusted.includes(receipt.router_did)) return null
    if (!(await verifyReceipt(receipt, { router_did: receipt.router_did, envelope }))) return null
  }
  return envelope
}
