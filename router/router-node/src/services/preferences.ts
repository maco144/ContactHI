import { VALID_ENTITY_TYPES, VALID_INTENT_CLASSES } from '../middleware/validate';
import { generateKeyPairSync, sign } from 'crypto';
import { canonicalize, isSenderDid, isSignedBy } from '../middleware/verifySender';
import { getPreferenceRecord, MESSAGE_KEEP_SECONDS } from './spacetime';

/**
 * Consent: a recipient's preferences are one JSON record, signed with the key in
 * the recipient's DID and stored in SpacetimeDB (protocol-spec.md §5). This
 * router checks the signature and applies the rules itself, on every request.
 *
 * Everything but a valid record that allows the sender is a refusal. Nothing is
 * cached, so a new record and the edge of a time window count immediately.
 */

// ---------------------------------------------------------------------------
// The record
// ---------------------------------------------------------------------------

const CHANNELS = new Set(['push', 'sms', 'email', 'webhook', 'in-app', 'agent-inbox']);

export interface RateLimitPolicy {
  count: number;
  period_seconds: number;
}

/** UTC. The end is not included; a window may pass midnight. */
interface TimeWindow {
  start_hour: number;
  start_minute: number;
  end_hour: number;
  end_minute: number;
}

export interface PreferenceRule {
  sender_type: string; // Entity Identity code or 'any'
  intent: string; // intent class or 'any'
  allowed_channels: string[];
  rate_limit?: RateLimitPolicy;
  time_window?: TimeWindow;
  /** Sender DIDs this rule does not apply to: they are refused. */
  blocklist?: string[];
}

export interface PreferenceRecord {
  action: 'preferences.put';
  recipient_did: string;
  created_at: number; // Unix ms; of two records the newer one counts
  default_policy: 'block' | 'allow'; // when no rule matches
  rules: PreferenceRule[];
  blocklist?: string[]; // sender DIDs refused before any rule
  webhook_url?: string;
  signature: string;
}

/** Part of what is signed, so no other signed message can pass for a record. */
export const PUT_ACTION = 'preferences.put';
export const MAX_RECORD_BYTES = 64 * 1024;

type Check = (value: unknown) => boolean;

const integer = (min: number, max = Number.MAX_SAFE_INTEGER): Check => (v) =>
  Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max;
const listOf = (check: Check, min = 0): Check => (v) =>
  Array.isArray(v) && v.length >= min && v.every(check);
const oneOf = (values: Set<string>, ...more: string[]): Check => (v) =>
  typeof v === 'string' && (values.has(v) || more.includes(v));
const optional = (check: Check): Check => (v) => v === undefined || check(v);

/** An object with these fields only: a misspelled restriction must not be ignored. */
const object = (fields: Record<string, Check>): Check => (v) =>
  typeof v === 'object' && v !== null && !Array.isArray(v) &&
  Object.keys(v).every((key) => Object.keys(fields).includes(key)) &&
  Object.entries(fields).every(([key, check]) => check((v as Record<string, unknown>)[key]));

const isWindow = object({
  start_hour: integer(0, 23), start_minute: integer(0, 59),
  end_hour: integer(0, 23), end_minute: integer(0, 59),
});
/** Start and end the same: "all day" to some, "never" to others, so refused. */
const isEmpty = (w: TimeWindow) => w.start_hour === w.end_hour && w.start_minute === w.end_minute;

const isRule = object({
  sender_type: oneOf(VALID_ENTITY_TYPES, 'any'),
  intent: oneOf(VALID_INTENT_CLASSES, 'any'),
  allowed_channels: listOf(oneOf(CHANNELS), 1),
  // A longer window would count messages that are already deleted.
  rate_limit: optional(object({ count: integer(1), period_seconds: integer(1, MESSAGE_KEEP_SECONDS) })),
  time_window: optional((v) => isWindow(v) && !isEmpty(v as TimeWindow)),
  blocklist: optional(listOf(isSenderDid)),
});

const RECORD_FIELDS: Record<keyof PreferenceRecord, Check> = {
  action: (v) => v === PUT_ACTION,
  recipient_did: isSenderDid,
  created_at: integer(1),
  default_policy: (v) => v === 'block' || v === 'allow',
  rules: listOf(isRule),
  blocklist: optional(listOf(isSenderDid)),
  webhook_url: optional((v) => typeof v === 'string' && v.startsWith('https://') && URL.canParse(v)),
  signature: (v) => typeof v === 'string',
};
const isRecord = object(RECORD_FIELDS);

/** Why `body` is not a well-formed record, or null. Does not check the signature. */
export function recordProblem(body: unknown): string | null {
  if (isRecord(body)) {
    return Buffer.byteLength(JSON.stringify(body)) > MAX_RECORD_BYTES
      ? `A preference record must be at most ${MAX_RECORD_BYTES} bytes.`
      : null;
  }
  if (typeof body !== 'object' || body === null) return 'A preference record must be a JSON object.';
  const fields = RECORD_FIELDS as Record<string, Check>;
  const bad =
    Object.keys(body).find((key) => !Object.keys(fields).includes(key)) ??
    Object.keys(fields).find((key) => !fields[key]((body as Record<string, unknown>)[key]));
  return `Preference record: "${bad?.slice(0, 40)}" is missing, invalid or unknown. See protocol-spec.md §5.2.`;
}

/** The stored text as a record, or null unless this recipient signed it. */
export function verifyRecord(json: string, recipient_did: string): PreferenceRecord | null {
  let record: PreferenceRecord;
  try {
    record = JSON.parse(json);
  } catch {
    return null;
  }
  const valid =
    recordProblem(record) === null &&
    record.recipient_did === recipient_did &&
    isSignedBy(recipient_did, record);
  return valid ? record : null;
}

/**
 * A valid record of a throwaway key, made at startup. Checked in place of a missing
 * record, so that a recipient without one takes as long to refuse as one whose
 * rules refuse: `/v1/check-permission` is unsigned and must not tell them apart.
 */
const DECOY = (() => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const key = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url').toString('hex');
  const record = {
    action: PUT_ACTION, recipient_did: `did:chi:${key}`, created_at: 1, default_policy: 'block', rules: [],
  };
  const signature = sign(null, Buffer.from(canonicalize(record)), privateKey).toString('hex');
  return { json: JSON.stringify({ ...record, signature }), did: record.recipient_did };
})();

// ---------------------------------------------------------------------------
// The recipient
// ---------------------------------------------------------------------------

const RECIPIENT = /^(?:did:chi:|did:cosmos:[^:#]+:)?([0-9a-f]{64})(?:#([A-Z]{2}))?$/;

/**
 * The one DID that stands for a recipient, however the sender wrote it:
 * `did:chi:X`, `did:cosmos:<chain>:X`, `did:chi:X#AA` or a bare `X` give
 * `did:chi:X`. Null when it holds no public key (`did:chi:cosmos1…`): nobody can
 * sign a record for such a recipient, so it cannot have one.
 */
export function canonicalRecipient(did: string): string | null {
  const [, key, type] = RECIPIENT.exec(did) ?? [];
  if (!key || (type && !VALID_ENTITY_TYPES.has(type))) return null;
  return `did:chi:${key}`;
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

export type PermissionResult =
  | { granted: false; reason: string }
  | {
      granted: true;
      reason: string;
      /** The canonical DID: the one to count, store and deliver under. */
      recipient_did: string;
      allowed_channels: string[];
      rate_limit?: RateLimitPolicy;
      webhook_url?: string;
      /** The record that decided, for a delivery receipt. */
      record: PreferenceRecord;
      /** The rule that allowed it; none for DEFAULT_ALLOW. */
      rule?: PreferenceRule;
    };

const refuse = (reason: string): PermissionResult => ({ granted: false, reason });

/** The most specific matching rule; the first one when two are equally specific. */
function findRule(rules: PreferenceRule[], sender_type: string, intentClass: string) {
  for (const type of [sender_type, 'any']) {
    for (const intent of [intentClass, 'any']) {
      const rule = rules.find((r) => r.sender_type === type && r.intent === intent);
      if (rule) return rule;
    }
  }
  return undefined;
}

function isWithin(window: TimeWindow, now: Date): boolean {
  const minute = now.getUTCHours() * 60 + now.getUTCMinutes();
  const start = window.start_hour * 60 + window.start_minute;
  const end = window.end_hour * 60 + window.end_minute;
  return start <= end ? minute >= start && minute < end : minute >= start || minute < end;
}

function applyRules(
  record: PreferenceRecord,
  sender_did: string,
  sender_type: string,
  intentClass: string
): PermissionResult {
  const { recipient_did, webhook_url } = record;
  if (record.blocklist?.includes(sender_did)) return refuse('SENDER_GLOBALLY_BLOCKED');

  const rule = findRule(record.rules, sender_type, intentClass);
  if (!rule) {
    if (record.default_policy !== 'allow') return refuse('NO_MATCHING_RULE_DEFAULT_BLOCK');
    return {
      granted: true, reason: 'DEFAULT_ALLOW', recipient_did, allowed_channels: ['agent-inbox'],
      record,
    };
  }
  if (rule.blocklist?.includes(sender_did)) return refuse('SENDER_RULE_BLOCKED');
  if (rule.time_window && !isWithin(rule.time_window, new Date())) return refuse('OUTSIDE_TIME_WINDOW');

  const { allowed_channels, rate_limit } = rule;
  return {
    granted: true, reason: 'RULE_MATCH', recipient_did, allowed_channels, rate_limit, webhook_url,
    record, rule,
  };
}

const LOOKUP_FRESH_MS = 5 * 60_000;
/** When a record was last looked up; 0 once a lookup fails. */
let lastLookupAt = 0;

/**
 * What /v1/health may claim: `router` when this router could look preferences up
 * within the last 5 minutes, else `unverified`. It refuses in both cases when it
 * cannot look them up.
 */
export function consentEnforcement(): 'router' | 'unverified' {
  return Date.now() - lastLookupAt < LOOKUP_FRESH_MS ? 'router' : 'unverified';
}

/**
 * May this sender contact this recipient with this intent? Throws when the
 * record cannot be looked up, and callers answer 503 REGISTRY_UNAVAILABLE.
 */
export async function checkPermission(
  sender_did: string,
  sender_type: string,
  recipient: string,
  intent: string
): Promise<PermissionResult> {
  const intentClass = intent.split('.')[0];
  if (!VALID_ENTITY_TYPES.has(sender_type)) return refuse('UNKNOWN_SENDER_TYPE');
  if (!VALID_INTENT_CLASSES.has(intentClass)) return refuse('UNKNOWN_INTENT');

  const recipient_did = canonicalRecipient(recipient);
  if (!recipient_did) return refuse('RECIPIENT_NOT_FOUND');

  let json: string | null;
  try {
    json = await getPreferenceRecord(recipient_did);
    lastLookupAt = Date.now();
  } catch (err) {
    lastLookupAt = 0;
    throw err;
  }
  if (json === null) {
    verifyRecord(DECOY.json, DECOY.did); // the same work as for a record; see DECOY
    return refuse('RECIPIENT_NOT_FOUND');
  }

  const record = verifyRecord(json, recipient_did);
  if (!record) {
    console.error(`[preferences] stored record of ${recipient_did} is not valid; refusing`);
    return refuse('PREFERENCES_INVALID');
  }
  return applyRules(record, sender_did, sender_type, intentClass);
}
