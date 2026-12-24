import { createPublicKey, verify } from 'crypto';
import { Request, Response, NextFunction } from 'express';

/** `did:chi:<Ed25519 public key>`: lowercase only, so one key is one DID (spec §4.2). */
const SENDER_DID = /^did:chi:([0-9a-f]{64})$/;
const SIGNATURE = /^[0-9a-f]{128}$/;

export function isSenderDid(did: unknown): did is string {
  return typeof did === 'string' && SENDER_DID.test(did);
}

/**
 * Canonical JSON (spec §6.6): keys sorted at every level, no whitespace.
 * Must produce the same bytes as `canonicalize` in sdk/src/envelope.ts.
 * Built as a string because copying into an object loses a `__proto__` key and
 * moves numeric keys to the front.
 */
function canonicalize(value: unknown): string {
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
  const key = SENDER_DID.exec(did)?.[1];
  if (!key || typeof signature !== 'string' || !SIGNATURE.test(signature)) return false;

  try {
    const publicKey = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(key, 'hex').toString('base64url') },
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
