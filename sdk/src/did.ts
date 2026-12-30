/**
 * CHI/1.0 Protocol — DID Utilities
 *
 * A DID that can send, or receive under its own preferences, holds an Ed25519
 * public key: did:chi:<64 lowercase hex>. `didFromPrivateKey` makes one. Older
 * did:chi:cosmos1... DIDs still parse, but routers refuse messages to them.
 */

import { ChiError } from './errors'

const DID_METHOD = 'chi'
const DID_PREFIX = `did:${DID_METHOD}:`

// ---------------------------------------------------------------------------
// DID construction / parsing
// ---------------------------------------------------------------------------

/**
 * Create a did:chi: DID from the part after `did:chi:`.
 *
 * @example
 * createDID('e734…6b58')  // => 'did:chi:e734…6b58'
 */
export function createDID(address: string): string {
  if (!address || typeof address !== 'string') {
    throw new ChiError('INVALID_ENVELOPE', 'address must be a non-empty string')
  }
  const trimmed = address.trim()
  // If it's already a full DID, return as-is
  if (trimmed.startsWith(DID_PREFIX)) {
    return trimmed
  }
  return `${DID_PREFIX}${trimmed}`
}

/**
 * Parse a did:chi: DID into its components.
 *
 * @throws ChiError('INVALID_ENVELOPE') if the DID is malformed
 */
export function parseDID(did: string): { method: string; address: string } {
  if (!did || typeof did !== 'string') {
    throw new ChiError('INVALID_ENVELOPE', 'DID must be a non-empty string')
  }
  if (!did.startsWith(DID_PREFIX)) {
    throw new ChiError(
      'INVALID_ENVELOPE',
      `DID must start with "${DID_PREFIX}", got: ${did}`
    )
  }
  const address = did.slice(DID_PREFIX.length)
  if (!address) {
    throw new ChiError('INVALID_ENVELOPE', `DID has no address component: ${did}`)
  }
  return { method: DID_METHOD, address }
}

/**
 * Validate that a string is a well-formed did:chi: DID.
 */
export function isValidDID(did: string): boolean {
  try {
    parseDID(did)
    return true
  } catch {
    return false
  }
}

/**
 * The part after `did:chi:`. Returns the input unchanged if it is not a DID.
 */
export function addressFromDID(did: string): string {
  if (did.startsWith(DID_PREFIX)) {
    return parseDID(did).address
  }
  return did
}

/** The public key in a recipient DID, however the sender wrote it (`did:chi:X`, `did:cosmos:<chain>:X`, `X#AA` with an entity type of spec §4.3). */
const RECIPIENT_KEY = /^(?:did:chi:|did:cosmos:[^:#]+:)?([0-9a-f]{64})(?:#(?:CA|LM|GN|AA|RB|DR|VH|US|CP|HS))?$/

/** `did:chi:<key>` for any spelling of a recipient that holds a key, else null. Routers use the same form. */
export function canonicalRecipient(did: string): string | null {
  const key = typeof did === 'string' ? RECIPIENT_KEY.exec(did)?.[1] : undefined
  return key ? `${DID_PREFIX}${key}` : null
}
