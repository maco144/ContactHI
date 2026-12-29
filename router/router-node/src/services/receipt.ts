import { createHash, createPrivateKey, createPublicKey, KeyObject, randomBytes, sign } from 'crypto';
import { config } from '../config';
import { canonicalize, isSenderDid } from '../middleware/verifySender';
import type { PreferenceRecord, PreferenceRule } from './preferences';

/**
 * Delivery receipts (protocol-spec.md §7.8): after a delivery, this router signs
 * what it decided. The sender can verify a receipt offline with `verifyReceipt`
 * in the SDK. It shows the decision and the channel; of the recipient's record
 * only a salted hash, so no rule, hour or limit can be read from it.
 */

/** Part of what is signed, so no other signed message can pass for a receipt. */
export const RECEIPT_ACTION = 'receipt.delivery' as const;

export interface Receipt {
  /** SHA-256 of `{record, salt}` in canonical JSON: the recipient's signed record and `preferences_salt`. */
  preferences_hash: string;
  /** 32 random bytes, hex, new for every receipt: one record does not give two receipts the same hash. */
  preferences_salt: string;
  decision: 'RULE_MATCH' | 'DEFAULT_ALLOW';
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
export function loadReceiptKey(value: string): { key: KeyObject; did: string } | null {
  const hex = value.trim();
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

/**
 * The DIDs of keys this router signed receipts with before (ROUTER_RECEIPT_RETIRED_DIDS,
 * comma-separated public DIDs), so receipts from before a key change can still be
 * checked. The list is only informative, so a refused entry is left out rather than
 * stopping the router: one that is not a `did:chi:` key, one that holds the signing
 * key (ROUTER_RECEIPT_KEY), the current receipt DID, or a repeat. `skipped` names a
 * refused entry by its position (from 1) and why, never by its value, which could be
 * a secret pasted into the wrong setting.
 */
export function retiredReceiptDids(): { dids: string[]; skipped: Array<{ entry: number; reason: string }> } {
  const entries = config.receipt_retired_dids.split(',').map((d) => d.trim()).filter(Boolean);
  const key = config.receipt_key.trim().toLowerCase();
  const current = receiptDid();
  const seen = new Set<string>();
  const dids: string[] = [];
  const skipped: Array<{ entry: number; reason: string }> = [];
  entries.forEach((did, i) => {
    const reason =
      key && did.toLowerCase().includes(key) ? 'holds ROUTER_RECEIPT_KEY'
      : !isSenderDid(did) ? 'is not did:chi:<64 lowercase hex>'
      : did === current ? 'is the current receipt DID'
      : seen.has(did) ? 'repeats an earlier entry'
      : null;
    seen.add(did);
    if (reason) skipped.push({ entry: i + 1, reason });
    else dids.push(did);
  });
  return { dids, skipped };
}

/** This router's receipt DID, or null when it issues none. Throws when the key is malformed. */
export function checkReceiptKey(): string | null {
  return receiptSigner()?.did ?? null;
}

/** This router's receipt DID, or null when it issues no receipts. */
export function receiptDid(): string | null {
  try {
    return checkReceiptKey();
  } catch {
    return null;
  }
}

/**
 * A signed receipt for a delivered envelope, or undefined when this router has
 * no receipt key or cannot make one: the message is delivered either way.
 */
export function issueReceipt(
  envelope: object & { message_id: string },
  consent: { record: PreferenceRecord; rule?: PreferenceRule },
  channel: string
): Receipt | undefined {
  try {
    return signReceipt(envelope, consent, channel);
  } catch (err) {
    console.error('[receipt] could not issue a receipt:', err);
    return undefined;
  }
}

function signReceipt(
  envelope: object & { message_id: string },
  { record, rule }: { record: PreferenceRecord; rule?: PreferenceRule },
  channel: string
): Receipt | undefined {
  const s = receiptSigner();
  if (!s) return undefined;
  const preferences_salt = randomBytes(32).toString('hex');
  const unsigned = {
    action: RECEIPT_ACTION,
    router_did: s.did,
    message_id: envelope.message_id,
    recipient_did: record.recipient_did,
    envelope_hash: hashOf(envelope),
    preferences_hash: hashOf({ record, salt: preferences_salt }),
    preferences_salt,
    // The rule itself is not shown: its hours and limits would let a sender rebuild the record.
    decision: rule ? ('RULE_MATCH' as const) : ('DEFAULT_ALLOW' as const),
    channel,
    issued_at: Date.now(),
  };
  const signature = sign(null, Buffer.from(canonicalize(unsigned)), s.key).toString('hex');
  return { ...unsigned, signature };
}
