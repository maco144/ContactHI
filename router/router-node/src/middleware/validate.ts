import { Request, Response, NextFunction } from 'express';
import { isSenderDid } from './verifySender';

// CHI/1.0 envelope structure
export interface ChiEnvelope {
  version: '1.0';
  message_id: string;
  sender_did: string;
  sender_type: string;
  recipient_did: string;
  intent: string;
  priority?: number;     // 0–255, default 128
  ttl_seconds: number;
  payload_type: string;
  payload: unknown;
  created_at: number;    // Unix ms
  reply_to?: string;     // message_id being responded to (spec §9.3)
  signature: string;     // checked by verifySender
}

/** Entity Identity codes, protocol-spec.md §4.3. Preference rules use the same ones. */
export const VALID_ENTITY_TYPES = new Set([
  'CA', 'LM', 'GN', 'AA', 'RB', 'DR', 'VH', 'US', 'CP', 'HS',
]);

/**
 * Envelopes carry a granular intent, preference rules only its class: the part
 * before the dot. So `inform.shipping_update` matches rules for `inform`, and an
 * intent with a class outside this set could never match a rule.
 */
export const VALID_INTENT_CLASSES = new Set([
  'inform', 'collect', 'authorize', 'escalate', 'result',
]);
const VALID_INTENTS = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/; // e.g. "inform.shipping_update"
/** Recipients see the intent with every message; a class and an action fit easily. */
export const MAX_INTENT_LENGTH = 128;
const MAX_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
/** For recipient_did; a sender_did has one fixed length. Real DIDs stay below 100. */
export const MAX_DID_LENGTH = 256;
/** How far `created_at` of anything signed may be from this router's clock, either way. */
export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * Control characters, line separators and the invisible or text-direction
 * characters. The router logs message_id and recipient_did as the sender wrote
 * them; a line break in one could write a whole log line of its own, a direction
 * override could make a line read differently, so a field with one is refused.
 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/;
/** As GET /v1/status takes it: a longer id could be sent but never polled. */
export const MAX_MESSAGE_ID_LENGTH = 128;
export function hasControlChars(value: string): boolean {
  return CONTROL_CHARS.test(value);
}

export function validateEnvelope(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const body = req.body as Partial<ChiEnvelope>;

  // Version check
  if (body.version !== '1.0') {
    res.status(400).json({
      error: 'INVALID_VERSION',
      message: `Unsupported CHI version "${body.version}". Only "1.0" is supported.`,
    });
    return;
  }

  // Required string fields
  const required: (keyof ChiEnvelope)[] = [
    'message_id', 'sender_did', 'sender_type', 'recipient_did',
    'intent', 'payload_type', 'payload',
  ];
  for (const field of required) {
    const value = body[field];
    const wrongType = field !== 'payload' && typeof value !== 'string';
    if (value === undefined || value === null || value === '' || wrongType) {
      res.status(400).json({
        error: 'MISSING_FIELD',
        message: `Required field "${field}" is missing, empty or not a string.`,
      });
      return;
    }
  }

  // Logged fields the sender chooses freely; sender_did and intent have fixed patterns
  // (required: message_id and recipient_did are strings already). null is no reply_to.
  for (const field of ['message_id', 'recipient_did', 'reply_to'] as const) {
    const value = body[field];
    if (field === 'reply_to' && (value === undefined || value === null)) continue;
    const tooLong = field !== 'recipient_did' && typeof value === 'string' && value.length > MAX_MESSAGE_ID_LENGTH;
    if (typeof value !== 'string' || hasControlChars(value) || tooLong) {
      res.status(400).json({
        error: field === 'recipient_did' ? 'INVALID_DID' : 'ENVELOPE_INVALID',
        message: field === 'recipient_did'
          ? 'recipient_did must not contain control characters or line breaks.'
          : `"${field}" must be a string of at most ${MAX_MESSAGE_ID_LENGTH} characters, without control characters or line breaks.`,
      });
      return;
    }
  }

  // The sender's DID carries its public key; a recipient's only has to be a DID
  if (!isSenderDid(body.sender_did)) {
    res.status(400).json({
      error: 'INVALID_DID',
      message:
        'sender_did must be did:chi:<Ed25519 public key as 64 lowercase hex characters>. ' +
        'See protocol-spec.md §4.2.',
    });
    return;
  }
  const recipient = body.recipient_did!;
  if (!recipient.startsWith('did:') || recipient.length > MAX_DID_LENGTH) {
    res.status(400).json({
      error: 'INVALID_DID',
      message: `recipient_did must be a DID of at most ${MAX_DID_LENGTH} characters.`,
    });
    return;
  }

  // sender_type
  if (!VALID_ENTITY_TYPES.has(body.sender_type!)) {
    res.status(400).json({
      error: 'INVALID_SENDER_TYPE',
      message:
        `sender_type must be an Entity Identity code: ${[...VALID_ENTITY_TYPES].join(', ')}. ` +
        'See protocol-spec.md §4.3.',
    });
    return;
  }

  // intent format
  if (body.intent!.length > MAX_INTENT_LENGTH || !VALID_INTENTS.test(body.intent!)) {
    res.status(400).json({
      error: 'INVALID_INTENT',
      message:
        `intent must match pattern "namespace.action" (e.g. "inform.shipping_update"), ` +
        `with at most ${MAX_INTENT_LENGTH} characters.`,
    });
    return;
  }

  // intent namespace must be a class that rules can name, or no rule can ever match
  const namespace = body.intent!.split('.')[0];
  if (!VALID_INTENT_CLASSES.has(namespace)) {
    res.status(400).json({
      error: 'INVALID_INTENT',
      message:
        `intent namespace "${namespace}" is not an intent class. ` +
        `Must be one of: ${[...VALID_INTENT_CLASSES].join(', ')}. See protocol-spec.md §6.3.`,
    });
    return;
  }

  // TTL
  const ttl = body.ttl_seconds as number;
  if (!Number.isInteger(ttl) || ttl <= 0 || ttl > MAX_TTL_SECONDS) {
    res.status(400).json({
      error: 'INVALID_TTL',
      message: `ttl_seconds must be an integer between 1 and ${MAX_TTL_SECONDS}.`,
    });
    return;
  }

  // created_at
  const createdAt = body.created_at as number;
  if (!Number.isInteger(createdAt) || createdAt <= 0) {
    res.status(400).json({
      error: 'INVALID_TIMESTAMP',
      message: `created_at must be a Unix timestamp in whole milliseconds.`,
    });
    return;
  }

  // TTL expiry check
  const nowMs = Date.now();
  const expiresAt = createdAt + ttl * 1000;
  if (expiresAt <= nowMs) {
    res.status(400).json({
      error: 'MESSAGE_EXPIRED',
      message: `Message TTL has already elapsed (created_at=${createdAt}, ttl=${ttl}s).`,
    });
    return;
  }

  // Clock skew: created_at must be close to now, in both directions
  if (Math.abs(createdAt - nowMs) > MAX_CLOCK_SKEW_MS) {
    res.status(400).json({
      error: 'CLOCK_SKEW',
      message:
        'created_at must be within 5 minutes of the current time. ' +
        'Check your system clock, and sign a message just before sending it.',
    });
    return;
  }

  // Priority range
  if (body.priority !== undefined) {
    const pri = Number(body.priority);
    if (!Number.isInteger(pri) || pri < 0 || pri > 255) {
      res.status(400).json({
        error: 'INVALID_PRIORITY',
        message: `priority must be an integer between 0 and 255.`,
      });
      return;
    }
  }

  next();
}
