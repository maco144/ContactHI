/**
 * CHI/1.0 Protocol — Envelope Utilities
 *
 * Handles creation, signing, verification, and structural validation of
 * ContactHI message envelopes.
 *
 * Signing uses ed25519 via @noble/ed25519. The signature is computed over
 * the canonical JSON of the envelope with the `signature` field omitted.
 */

import { randomUUID } from './uuid'
import * as ed from '@noble/ed25519'
import type {
  ChiEnvelope,
  EntityType,
  Intent,
  PayloadType,
  Priority,
} from './types'
import { InvalidEnvelopeError, SignatureError } from './errors'

// ---------------------------------------------------------------------------
// Node.js SHA-512 shim for @noble/ed25519 v2
//
// @noble/ed25519 v2 uses Web Crypto (async) by default. In Node.js ≥ 15 the
// globalThis.crypto.subtle API is available and will be used automatically.
// For Node.js < 15 or environments without SubtleCrypto, register a
// synchronous SHA-512 fallback using the built-in `crypto` module so that
// sign/verify still work.
// ---------------------------------------------------------------------------
;(function shimSha512() {
  const edTyped = ed as unknown as {
    etc?: { sha512Sync?: (...msgs: Uint8Array[]) => Uint8Array }
  }
  if (edTyped.etc && !edTyped.etc.sha512Sync) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const nodeCrypto = require('crypto') as typeof import('crypto')
      edTyped.etc.sha512Sync = (...msgs: Uint8Array[]): Uint8Array => {
        const h = nodeCrypto.createHash('sha512')
        for (const msg of msgs) h.update(msg)
        return new Uint8Array(h.digest())
      }
    } catch {
      // Not in a Node.js environment — Web Crypto will be used instead.
    }
  }
})()

// ---------------------------------------------------------------------------
// Canonical JSON helpers
// ---------------------------------------------------------------------------

/**
 * Serialize parsed JSON with keys sorted at every level and no whitespace.
 * Must produce the same bytes as `canonicalize` in the router's verifySender.ts.
 * Built as a string because copying into an object loses a `__proto__` key and
 * moves numeric keys to the front.
 */
export function canonicalize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const members = Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`)
    return `{${members.join(',')}}`
  }
  return JSON.stringify(value)
}

/**
 * Produce the canonical JSON string for signing: the envelope or record serialized
 * with all keys sorted alphabetically at every nesting level, with the
 * `signature` field omitted. The round trip through JSON signs what is sent:
 * a Date in the payload, for example, reaches the router as a string.
 */
function canonicalJSON(message: object): string {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { signature: _sig, ...withoutSig } = message as { signature?: unknown }
  return canonicalJSONOf(withoutSig)
}

/** Canonical JSON of `value` as it is sent: after a round trip through JSON. */
export function canonicalJSONOf(value: unknown): string {
  return canonicalize(JSON.parse(JSON.stringify(value)))
}

// ---------------------------------------------------------------------------
// Sender DID
// ---------------------------------------------------------------------------

/** `did:chi:<Ed25519 public key>`: lowercase only, so one key is one DID. */
const SENDER_DID_PATTERN = /^did:chi:([0-9a-f]{64})$/

/**
 * The sender DID that belongs to a private key (protocol-spec.md §4.2).
 *
 * @param private_key - hex-encoded 32-byte ed25519 private key
 * @throws SignatureError if the key is invalid
 */
export async function didFromPrivateKey(private_key: string): Promise<string> {
  return `did:chi:${bytesToHex(await ed.getPublicKeyAsync(parsePrivateKey(private_key)))}`
}

function parsePrivateKey(private_key: string): Uint8Array {
  let bytes: Uint8Array
  try {
    bytes = hexToBytes(private_key)
  } catch {
    throw new SignatureError('SIGNING_FAILED', 'private_key must be a valid hex string')
  }
  if (bytes.length !== 32) {
    throw new SignatureError(
      'SIGNING_FAILED',
      `ed25519 private key must be 32 bytes, got ${bytes.length}`
    )
  }
  return bytes
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

/**
 * Create a new CHI/1.0 message envelope.
 * The envelope is not yet signed — call `signEnvelope` before sending.
 */
export function createEnvelope(params: {
  sender_did: string
  sender_type: EntityType
  recipient_did: string
  intent: Intent
  /** Message body. A string is sent as-is; anything else is sent structured. */
  content: unknown
  payload_type?: PayloadType
  priority?: Priority
  ttl?: number
  reply_to?: string
}): ChiEnvelope {
  const {
    sender_did,
    sender_type,
    recipient_did,
    intent,
    content,
    priority = 128,
    ttl = 86400, // 24 hours default
    reply_to,
  } = params

  const payload_type =
    params.payload_type ?? (typeof content === 'string' ? 'text/plain' : 'application/json')

  if (!sender_did) throw new InvalidEnvelopeError('sender_did is required', 'sender_did')
  if (!sender_type) throw new InvalidEnvelopeError('sender_type is required', 'sender_type')
  if (!recipient_did) throw new InvalidEnvelopeError('recipient_did is required', 'recipient_did')
  if (!intent) throw new InvalidEnvelopeError('intent is required', 'intent')
  if (intent.length > MAX_INTENT_LENGTH) {
    throw new InvalidEnvelopeError(`intent must be at most ${MAX_INTENT_LENGTH} characters`, 'intent')
  }
  if (content === undefined || content === null || content === '') {
    throw new InvalidEnvelopeError('content is required', 'payload')
  }
  if (ttl <= 0) throw new InvalidEnvelopeError('ttl must be a positive integer', 'ttl_seconds')
  if (priority < 0 || priority > 255) {
    throw new InvalidEnvelopeError('priority must be between 0 and 255', 'priority')
  }

  const envelope: ChiEnvelope = {
    version: '1.0',
    message_id: randomUUID(),
    sender_did,
    sender_type,
    recipient_did,
    intent,
    priority,
    ttl_seconds: ttl,
    payload_type,
    payload: content,
    created_at: Date.now(),
    ...(reply_to !== undefined && { reply_to }),
  }

  return envelope
}

// ---------------------------------------------------------------------------
// Sign
// ---------------------------------------------------------------------------

/**
 * Sign a CHI envelope with an ed25519 private key.
 *
 * @param envelope    - Unsigned (or previously signed) envelope
 * @param private_key - hex-encoded 32-byte ed25519 private key
 * @returns           - New envelope object with `signature` field set
 *
 * @throws SignatureError if the key is invalid or is not the key in `sender_did`
 */
export async function signEnvelope(
  envelope: ChiEnvelope,
  private_key: string
): Promise<ChiEnvelope> {
  const did = await didFromPrivateKey(private_key)
  if (envelope.sender_did !== did) {
    throw new SignatureError(
      'SIGNING_FAILED',
      `sender_did does not belong to private_key: expected ${did}, got ${envelope.sender_did}`
    )
  }

  return signObject(envelope, private_key)
}

/** Sign any JSON object as an envelope is signed: over all fields but `signature`. */
export async function signObject<T extends object>(
  message: T,
  private_key: string
): Promise<T & { signature: string }> {
  const privKeyBytes = parsePrivateKey(private_key)
  const bytes = new TextEncoder().encode(canonicalJSON(message))

  let sigBytes: Uint8Array
  try {
    sigBytes = await ed.signAsync(bytes, privKeyBytes)
  } catch (err) {
    throw new SignatureError('SIGNING_FAILED', `Signing failed: ${String(err)}`)
  }

  return { ...message, signature: bytesToHex(sigBytes) }
}

// ---------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------

/**
 * Verify the ed25519 signature on a CHI envelope.
 *
 * @param public_key - hex public key to check against; defaults to the key in
 *                     `sender_did`, which is what a router checks
 * @returns true if the signature is valid, false otherwise
 */
export async function verifyEnvelope(
  envelope: ChiEnvelope,
  public_key?: string
): Promise<boolean> {
  const key = public_key ?? SENDER_DID_PATTERN.exec(envelope.sender_did)?.[1]
  return key ? verifySignature(envelope, key) : false
}

/** True when `message.signature` is valid by the key in `did` (`did:chi:<key>`), over every other field. */
export async function verifyObject(message: object, did: string): Promise<boolean> {
  const key = SENDER_DID_PATTERN.exec(did)?.[1]
  return key ? verifySignature(message, key) : false
}

async function verifySignature(message: object, public_key: string): Promise<boolean> {
  const { signature } = message as { signature?: unknown }
  if (typeof signature !== 'string' || !signature) return false

  try {
    const sigBytes = hexToBytes(signature)
    if (sigBytes.length !== 64) return false
    const pubKeyBytes = hexToBytes(public_key)
    const messageBytes = new TextEncoder().encode(canonicalJSON(message))
    return await ed.verifyAsync(sigBytes, messageBytes, pubKeyBytes, { zip215: false })
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Validate
// ---------------------------------------------------------------------------

// These mirror the router's `validate.ts`. If SDK-side
// validation and router-side validation disagree, the SDK's job — telling you
// before you spend a round trip — is worthless.
const VALID_ENTITY_TYPES = new Set([
  'CA', 'LM', 'GN', 'AA', 'RB', 'DR', 'VH', 'US', 'CP', 'HS',
])
const VALID_INTENT_NAMESPACES = new Set([
  'inform', 'collect', 'authorize', 'escalate', 'result',
])
const INTENT_PATTERN = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/
const MAX_TTL_SECONDS = 604_800 // 7 days
const MAX_DID_LENGTH = 256
/** Routers refuse a longer intent (spec §6.1). */
const MAX_INTENT_LENGTH = 128

/**
 * Type guard: validate that an unknown value is a structurally valid ChiEnvelope.
 *
 * This checks all required fields are present with correct types and values.
 * It does NOT verify the signature, and an envelope that is not signed yet passes.
 */
export function validateEnvelope(envelope: unknown): envelope is ChiEnvelope {
  if (typeof envelope !== 'object' || envelope === null) return false

  const msg = envelope as Record<string, unknown>

  // Protocol version
  if (msg['version'] !== '1.0') return false

  // Identifiers
  if (typeof msg['message_id'] !== 'string' || !msg['message_id']) return false
  if (typeof msg['sender_did'] !== 'string' || !msg['sender_did']) return false
  if (typeof msg['recipient_did'] !== 'string' || !msg['recipient_did']) return false
  if (!SENDER_DID_PATTERN.test(msg['sender_did'] as string)) return false
  if (!(msg['recipient_did'] as string).startsWith('did:')) return false
  if ((msg['recipient_did'] as string).length > MAX_DID_LENGTH) return false

  // Sender entity type
  if (!VALID_ENTITY_TYPES.has(msg['sender_type'] as string)) return false

  // Intent: `class.action`, where the class is one a rule can match
  const intent = msg['intent']
  if (typeof intent !== 'string' || intent.length > MAX_INTENT_LENGTH || !INTENT_PATTERN.test(intent)) return false
  if (!VALID_INTENT_NAMESPACES.has(intent.split('.')[0])) return false

  // Priority — optional, 0–255
  if (msg['priority'] !== undefined) {
    const priority = msg['priority']
    if (typeof priority !== 'number' || !Number.isInteger(priority)) return false
    if (priority < 0 || priority > 255) return false
  }

  // TTL
  const ttl = msg['ttl_seconds']
  if (typeof ttl !== 'number' || !Number.isInteger(ttl)) return false
  if (ttl < 1 || ttl > MAX_TTL_SECONDS) return false

  // Payload
  if (typeof msg['payload_type'] !== 'string' || !msg['payload_type']) return false
  if (msg['payload'] === undefined || msg['payload'] === null) return false

  // created_at — Unix milliseconds
  if (typeof msg['created_at'] !== 'number' || !Number.isFinite(msg['created_at'])) {
    return false
  }

  // Optional fields — type-check when present
  if (msg['reply_to'] !== undefined && typeof msg['reply_to'] !== 'string') return false
  if (msg['signature'] !== undefined && typeof msg['signature'] !== 'string') return false

  return true
}

/**
 * Check whether a CHI message envelope is expired (TTL elapsed).
 */
export function isExpired(envelope: ChiEnvelope, now: number = Date.now()): boolean {
  const created = envelope.created_at
  if (typeof created !== 'number' || Number.isNaN(created)) return true
  return now > created + envelope.ttl_seconds * 1000
}

// ---------------------------------------------------------------------------
// Hex utilities
// ---------------------------------------------------------------------------

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex
  if (!/^([0-9a-f]{2})*$/i.test(clean)) {
    throw new Error('Expected an even number of hex characters')
  }
  const bytes = new Uint8Array(clean.length / 2)
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  return bytes
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

// Re-export for use in tests
export { hexToBytes, bytesToHex }
