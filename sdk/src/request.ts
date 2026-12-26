/**
 * CHI/1.0 Protocol — signed requests from a recipient
 *
 * Preferences and the agent inbox belong to the key in `recipient_did`. Each
 * request is one flat JSON object with an `action` and a `created_at`, signed
 * like an envelope (protocol-spec.md §6.6).
 */

import { didFromPrivateKey, signObject } from './envelope'
import { RouterError, SignatureError } from './errors'

/**
 * Sign `fields` as a request from the DID of `private_key`, made now. The
 * `recipient_did` and `created_at` in `fields`, if any, are replaced.
 *
 * @param expected_did - when given, refuse unless it is the DID of `private_key`
 */
export async function signRequest<T extends { action: string }>(
  fields: T,
  private_key: string,
  expected_did?: string
): Promise<T & { recipient_did: string; created_at: number; signature: string }> {
  const recipient_did = await didFromPrivateKey(private_key)
  if (expected_did && expected_did !== recipient_did) {
    throw new SignatureError(
      'SIGNING_FAILED',
      `sender_did does not belong to private_key: expected ${recipient_did}, got ${expected_did}`
    )
  }
  return signObject({ ...fields, recipient_did, created_at: Date.now() }, private_key)
}

/** POST JSON to a router and return the JSON answer, or throw RouterError. */
export async function postJSON(base_url: string, path: string, body: unknown): Promise<unknown> {
  const res = await fetch(`${base_url}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new RouterError(res.status, await res.text())
  return res.json()
}
