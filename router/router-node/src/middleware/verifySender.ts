import { createPublicKey, verify } from 'crypto';
import { Request, Response, NextFunction } from 'express';

/** `did:chi:<Ed25519 public key>`: lowercase only, so one key is one DID (spec §4.2). */
const SENDER_DID = /^did:chi:([0-9a-f]{64})$/;
const SIGNATURE = /^[0-9a-f]{128}$/;

/**
 * The low-order points of Ed25519 in every encoding, sign bit cleared. No
 * private key belongs to them and Node accepts them, so they are refused here.
 */
const LOW_ORDER_KEYS = new Set([
  '00'.repeat(32),
  `01${'00'.repeat(31)}`,
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
  `ec${'ff'.repeat(30)}7f`,
  `ed${'ff'.repeat(30)}7f`,
  `ee${'ff'.repeat(30)}7f`,
]);

function isLowOrder(key: Buffer): boolean {
  const y = Buffer.from(key);
  y[31] &= 0x7f;
  return LOW_ORDER_KEYS.has(y.toString('hex'));
}

export function isSenderDid(did: unknown): did is string {
  return typeof did === 'string' && SENDER_DID.test(did);
}

/**
 * Canonical JSON (spec §6.6): keys sorted at every level, no whitespace.
 * Must produce the same bytes as `canonicalize` in sdk/src/envelope.ts.
 * Built as a string because copying into an object loses a `__proto__` key and
 * moves numeric keys to the front.
 */
export function canonicalize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const members = Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`);
    return `{${members.join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * True when `message.signature` is a valid Ed25519 signature, by the key in
 * `did`, over every other field of `message`. Works for any signed JSON object.
 */
export function isSignedBy(did: string, message: object): boolean {
  const { signature, ...signed } = message as Record<string, unknown>;
  const key = Buffer.from(SENDER_DID.exec(did)?.[1] ?? '', 'hex');
  if (key.length !== 32 || isLowOrder(key)) return false;
  if (typeof signature !== 'string' || !SIGNATURE.test(signature)) return false;

  try {
    const publicKey = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: key.toString('base64url') },
      format: 'jwk',
    });
    return verify(null, Buffer.from(canonicalize(signed)), publicKey, Buffer.from(signature, 'hex'));
  } catch {
    return false; // not a usable key, or nested too deeply to serialize
  }
}

/** Runs after `validateEnvelope`, before anything acts on `sender_did`. */
export function verifySender(req: Request, res: Response, next: NextFunction): void {
  if (!isSignedBy(req.body.sender_did, req.body)) {
    res.status(400).json({
      error: 'SIGNATURE_INVALID',
      message:
        'signature must be the hex Ed25519 signature of this envelope by the key in sender_did. ' +
        'See protocol-spec.md §6.6.',
    });
    return;
  }
  next();
}
