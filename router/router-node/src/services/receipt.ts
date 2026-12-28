import { createHash, createPrivateKey, createPublicKey, KeyObject, sign } from 'crypto';
import { config } from '../config';
import { canonicalize } from '../middleware/verifySender';
import type { PreferenceRule } from './preferences';

/**
 * Delivery receipts (protocol-spec.md §7.8): after a delivery, this router signs
 * what it checked. The sender can verify a receipt offline with `verifyReceipt`
 * in the SDK. It names the one rule that allowed the message, and of the rest of
 * the recipient's record only its hash.
 */

/** Part of what is signed, so no other signed message can pass for a receipt. */
export const RECEIPT_ACTION = 'receipt.delivery' as const;

/** The matched rule as a receipt shows it: without the blocklist, which names other senders. */
export type ReceiptRule = Omit<PreferenceRule, 'blocklist'>;

export interface Consent {
  /** SHA-256 of the recipient's signed record, canonical JSON with its signature. */
  preferences_hash: string;
  decision: 'RULE_MATCH' | 'DEFAULT_ALLOW';
  rule?: ReceiptRule;
}

export interface Receipt extends Consent {
  action: typeof RECEIPT_ACTION;
  router_did: string;
  message_id: string;
  recipient_did: string;
  /** SHA-256 of the envelope as the sender signed it, canonical JSON with its signature. */
  envelope_hash: string;
  channel: string;
  issued_at: number; // Unix ms
  signature: string;
}

/** Hex SHA-256 of the canonical JSON of `value`. */
export function hashOf(value: unknown): string {
  return createHash('sha256').update(canonicalize(value)).digest('hex');
}

// PKCS#8 wrapping of a raw 32-byte Ed25519 private key (RFC 8410).
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

/** The receipt key and its DID, or null when ROUTER_RECEIPT_KEY is unset. Throws when it is not a key. */
export function loadReceiptKey(hex: string): { key: KeyObject; did: string } | null {
  if (!hex) return null;
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('ROUTER_RECEIPT_KEY must be 64 hex characters');
  const key = createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, Buffer.from(hex, 'hex')]),
    format: 'der',
    type: 'pkcs8',
  });
  const { x } = createPublicKey(key).export({ format: 'jwk' });
  return { key, did: `did:chi:${Buffer.from(x as string, 'base64url').toString('hex')}` };
}

let signer: ReturnType<typeof loadReceiptKey> | undefined;
function receiptSigner() {
  if (signer === undefined) signer = loadReceiptKey(config.receipt_key);
  return signer;
}

/** This router's receipt DID, or null when it issues no receipts. */
export function receiptDid(): string | null {
  return receiptSigner()?.did ?? null;
}

/** A signed receipt for a delivered envelope, or undefined when this router has no receipt key. */
export function issueReceipt(
  envelope: object & { message_id: string },
  recipient_did: string,
  consent: Consent,
  channel: string
): Receipt | undefined {
  const s = receiptSigner();
  if (!s) return undefined;
  const unsigned = {
    action: RECEIPT_ACTION,
    router_did: s.did,
    message_id: envelope.message_id,
    recipient_did,
    envelope_hash: hashOf(envelope),
    ...consent,
    channel,
    issued_at: Date.now(),
  };
  const signature = sign(null, Buffer.from(canonicalize(unsigned)), s.key).toString('hex');
  return { ...unsigned, signature };
}
