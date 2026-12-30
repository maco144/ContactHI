/**
 * SpacetimeDB HTTP client for the ContactHI router node.
 *
 * Targets the SpacetimeDB 2.x HTTP API, which is versioned under /v1:
 *   POST /v1/database/{name}/call/{function}  body: JSON array of positional args
 *   POST /v1/database/{name}/sql              body: the raw SQL string
 *
 * The SQL endpoint returns an array of statement results, each shaped
 * `{ schema: { elements: [{ name: { some: "col" }, ... }] }, rows: [[...]] }` —
 * rows are POSITIONAL, not keyed, and nullable columns arrive as the tagged
 * values `{ "some": v }` / `{ "none": [] }`. `decodeRows` below turns that back
 * into plain objects.
 *
 * Every request carries this router's token. The module accepts calls only from
 * identities in its `authorized_routers` table, and SQL can read only the
 * public tables (`acks`, `router_nodes`).
 *
 * Reference: https://spacetimedb.com/docs/http-api
 */

import { config } from '../config';
import { ChiEnvelope } from '../middleware/validate';
import type { RateLimitPolicy } from './preferences';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SpacetimeAck {
  message_id: string;
  status: string;
  channel_used: string | null;
  delivered_at: number | null;
  read_at: number | null;
  responded_at: number | null;
  error_code: string | null;
  updated_at: number;
}

export interface InboxEntry {
  message_id: string;
  sender_did: string;
  sender_type: string;
  intent: string;
  payload_type: string;
  /** JSON text, not decoded: a payload that cannot be must not block the page. */
  payload_json: string;
  created_at: number;
  read: boolean;
}

// ---------------------------------------------------------------------------
// Low-level HTTP helpers
// ---------------------------------------------------------------------------

function baseUrl(): string {
  return `${config.spacetimedb_url}/v1/database/${config.spacetimedb_db}`;
}

class SpacetimeError extends Error {
  constructor(path: string, readonly status: number, readonly body: string) {
    super(`SpacetimeDB ${path} failed (HTTP ${status}): ${body}`);
  }
}

/**
 * True when a reducer answered with its `Err` (HTTP 530): it was rolled back and
 * changed nothing. Any other failure (a timeout, a lost answer) may have committed.
 */
export function isReducerErr(err: unknown): boolean {
  return err instanceof SpacetimeError && err.status === 530;
}

async function post(path: string, contentType: string, body: string): Promise<string> {
  const { default: fetch } = await import('node-fetch');

  const response = await fetch(`${baseUrl()}/${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': contentType,
      Authorization: `Bearer ${config.spacetimedb_token}`,
    },
    body,
    signal: AbortSignal.timeout(8_000),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new SpacetimeError(path, response.status, text);
  }
  return text;
}

/** Call a reducer (empty response) or a procedure (JSON return value). */
function callFunction(name: string, args: unknown[]): Promise<string> {
  return post(`call/${name}`, 'application/json', JSON.stringify(args));
}

/**
 * Call a procedure that returns a Result, which arrives positionally:
 * `[0, value]` for Ok, `[1, reason]` for Err.
 */
async function callProcedure<T>(name: string, args: unknown[]): Promise<T> {
  const [tag, value] = JSON.parse(await callFunction(name, args)) as [number, unknown];
  if (tag !== 0) throw new Error(`SpacetimeDB ${name} refused: ${value}`);
  return value as T;
}

interface SqlStatementResult {
  schema: { elements: Array<{ name: { some?: string; none?: unknown[] } }> };
  rows: unknown[][];
}

/**
 * Encode a `Option<T>` reducer argument. SpacetimeDB rejects a bare value and a
 * bare `null` alike — an Option is a sum type and has to arrive tagged by
 * variant name (`some` is variant 0, `none` is variant 1 carrying unit).
 */
function option<T>(value: T | null | undefined): Record<string, unknown> {
  return value === null || value === undefined ? { none: [] } : { some: value };
}

/**
 * Decode a sum-typed column. The SQL endpoint returns options positionally as
 * `[tag, payload]` — `[0, v]` for some, `[1, []]` for none — while other
 * surfaces use the named form `{some: v}` / `{none: []}`. Accept both.
 */
function unwrapOption(value: unknown): unknown {
  if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'number') {
    return value[0] === 0 ? value[1] : null;
  }
  if (value !== null && typeof value === 'object') {
    const tagged = value as Record<string, unknown>;
    if ('some' in tagged) return tagged.some;
    if ('none' in tagged) return null;
  }
  return value;
}

/** Turn one positional statement result into keyed objects. */
function decodeRows<T>(result: SqlStatementResult | undefined): T[] {
  if (!result) return [];
  const columns = result.schema.elements.map((el) => el.name.some ?? '');
  return result.rows.map((row) => {
    const obj: Record<string, unknown> = {};
    columns.forEach((col, i) => {
      obj[col] = unwrapOption(row[i]);
    });
    return obj as T;
  });
}

async function querySql<T>(sql: string): Promise<T[]> {
  const results = JSON.parse(await post('sql', 'text/plain', sql)) as SqlStatementResult[];
  return decodeRows<T>(results[0]);
}

// ---------------------------------------------------------------------------
// Reducer calls
// ---------------------------------------------------------------------------

/**
 * What became of a submitted message. Only a `stored` one may be delivered.
 * `duplicate`: the message_id was used before, and the ack belongs to the first
 * message. `rate_limited`: the sender's limit is used up. Neither stores anything.
 */
export type SubmitResult = 'stored' | 'duplicate' | 'rate_limited';

/** The text of a reducer's Err: DUPLICATE_MESSAGE and RATE_LIMITED in the module. */
const REFUSALS: Record<string, SubmitResult> = {
  'duplicate message_id': 'duplicate',
  'rate limit exceeded': 'rate_limited',
};

/**
 * Submit a new CHI message to SpacetimeDB, which also creates the pending ack.
 * The module applies `limit` in the same transaction that stores the message, so
 * messages sent at the same moment cannot all pass.
 */
export async function submitMessage(message: ChiEnvelope, limit?: RateLimitPolicy): Promise<SubmitResult> {
  const now = Date.now(); // not the sender's created_at: rate limits count by this
  const expiresAt = message.created_at + message.ttl_seconds * 1_000;

  // Positional, in the order declared by the reducer in
  // router/spacetimedb-module/src/lib.rs. Keep the two in step.
  try {
    await callFunction(limit ? 'submit_message_within_limit' : 'submit_message', [
      message.message_id,
      message.sender_did,
      message.sender_type,
      message.recipient_did,
      message.intent,
      message.priority ?? 128,
      message.ttl_seconds,
      message.payload_type,
      now,
      expiresAt,
      config.node_id,
      message.reply_to ?? '',
      ...(limit ? [limit.count, windowStart(limit.period_seconds, now)] : []),
    ]);
    return 'stored';
  } catch (err) {
    // 530 is a reducer's Err.
    const refusal = err instanceof SpacetimeError && err.status === 530 && REFUSALS[err.body];
    if (refusal) return refusal;
    throw err;
  }
}

/**
 * Update the delivery ack for a message.
 * Calls the `update_ack` reducer.
 */
export async function updateAck(
  message_id: string,
  status: string,
  channel?: string,
  error?: string
): Promise<void> {
  await callFunction('update_ack', [
    message_id,
    status,
    option(channel),
    option(error),
  ]);
}

/**
 * Retrieve the current ack for a message_id.
 * Queries the `acks` table directly via SQL.
 */
export async function getAck(message_id: string): Promise<SpacetimeAck | null> {
  const rows = await querySql<SpacetimeAck>(
    `SELECT * FROM acks WHERE message_id = '${message_id.replace(/'/g, "''")}'`
  );
  return rows[0] ?? null;
}

/**
 * When the rate-limit window that holds `now` began, in Unix milliseconds.
 *
 * Windows are fixed, not rolling: `floor(now / period) * period`. A rolling
 * window would need a per-sender history scan on every send; a fixed window is
 * one indexed count, and the difference only matters at the boundary.
 */
function windowStart(periodSeconds: number, now: number): number {
  const periodMs = periodSeconds * 1_000;
  return Math.floor(now / periodMs) * periodMs;
}

/**
 * Whole seconds until the rate-limit window that holds `now` ends, when a
 * refused sender may send again. At least 1.
 */
export function secondsUntilWindowEnds(periodSeconds: number, now = Date.now()): number {
  return Math.ceil((windowStart(periodSeconds, now) + periodSeconds * 1_000 - now) / 1_000);
}

/**
 * Count messages this sender has already had accepted for this recipient inside
 * the current rate-limit window, for a permission check. A send is counted by
 * `submitMessage`.
 *
 * Every accepted message is already a row in `messages`, so that is what counts.
 */
export async function countMessagesInWindow(
  sender_did: string,
  recipient_did: string,
  periodSeconds: number
): Promise<number> {
  // `messages` is private, so the module does the counting.
  const since = windowStart(periodSeconds, Date.now());
  const count = await callProcedure<unknown>('count_messages_since', [sender_did, recipient_did, since]);
  // Any other answer must not read as "none sent".
  if (!Number.isSafeInteger(count)) throw new Error('SpacetimeDB count_messages_since: unexpected answer');
  return count as number;
}

/**
 * A sender's plan (null: none, the free plan) and its delivered messages in
 * the current UTC month, counted by the module when an ack turns `delivered`.
 */
export async function getSenderMonth(sender_did: string): Promise<{ plan: string | null; delivered: number }> {
  // Positional, in the order of `SenderMonth` in lib.rs.
  const answer = await callProcedure<unknown>('sender_month', [sender_did]);
  const [plan, delivered] = Array.isArray(answer) ? [unwrapOption(answer[0]), answer[1]] : [];
  if ((plan !== null && typeof plan !== 'string') || !Number.isSafeInteger(delivered)) {
    throw new Error('SpacetimeDB sender_month: unexpected answer');
  }
  return { plan: plan as string | null, delivered: delivered as number };
}

/**
 * Register this router node with SpacetimeDB.
 * Called on startup and periodically as a heartbeat.
 */
export async function registerNode(): Promise<void> {
  await callFunction('register_node', [config.node_id, config.endpoint_url]);
}

/**
 * Write a CHI message directly to the recipient's agent-inbox table.
 * This table is used for agent-to-agent in-band delivery without an
 * external channel (push/sms/email).
 *
 * The agent-inbox table is separate from the messages table, and private.
 */
export async function writeToAgentInbox(
  recipient_did: string,
  message: ChiEnvelope
): Promise<void> {
  // Positional, in the order declared by the reducer in
  // router/spacetimedb-module/src/lib.rs. `read` is set false by the module.
  await callFunction('write_agent_inbox', [
    message.message_id,
    recipient_did,
    message.sender_did,
    message.sender_type,
    message.intent,
    message.payload_type,
    JSON.stringify(message.payload),
    message.created_at,
  ]);
}

/**
 * Store a preference record that this recipient signed. False when the stored
 * one is as new or newer; that one stays.
 */
export function putPreferenceRecord(recipient_did: string, json: string, created_at: number): Promise<boolean> {
  return callProcedure('put_preferences', [recipient_did, json, created_at]);
}

/**
 * The stored preference record, or null when there is none. The caller must
 * check its signature. Any answer that is not one of the two is an error.
 */
export async function getPreferenceRecord(recipient_did: string): Promise<string | null> {
  const record = unwrapOption(await callProcedure('get_preferences', [recipient_did]));
  if (record !== null && typeof record !== 'string') {
    throw new Error('SpacetimeDB get_preferences: unexpected answer');
  }
  return record;
}

/**
 * Throws unless this router can use the database: a read through a procedure,
 * which answers only authorized routers. The DID holds no key, so no record.
 */
export async function reachSpacetime(): Promise<void> {
  await getPreferenceRecord('did:chi:ready-check');
}

/** Record a verified request's signature. False when it was used before. */
export function useRequest(signature: string): Promise<boolean> {
  return callProcedure('use_request', [signature]);
}

/**
 * One page of a recipient's inbox, oldest first. `after` is the message_id the
 * previous page ended with, or '' for the first page. Null when this recipient
 * has no message `after`.
 */
export async function listInbox(
  recipient_did: string,
  unread_only: boolean,
  after: string
): Promise<{ messages: InboxEntry[]; has_more: boolean } | null> {
  // Positional, in the order of `InboxPage` and `AgentInboxEntry` in lib.rs.
  const page = unwrapOption(
    await callProcedure('list_inbox', [recipient_did, unread_only, after])
  ) as [unknown[][], boolean] | null;
  if (!page) return null;
  const [rows, has_more] = page;
  const messages = rows.map((row) => {
    const [message_id, , sender_did, sender_type, intent, payload_type, payload_json, created_at, read] =
      row as [string, string, string, string, string, string, string, number, boolean];
    return { message_id, sender_did, sender_type, intent, payload_type, payload_json, created_at, read };
  });
  return { messages, has_more };
}

/** Mark an inbox message read. False when this recipient has no such message. */
export function markInboxRead(recipient_did: string, message_id: string): Promise<boolean> {
  return callProcedure('mark_inbox_read', [recipient_did, message_id]);
}

/** Delete one message to this recipient. False when it has no such message. */
export function deleteMessage(recipient_did: string, message_id: string): Promise<boolean> {
  return callProcedure('delete_message', [recipient_did, message_id]);
}

/**
 * Delete this recipient's record and every message to it. `requested_at` is the
 * signed request's `created_at`: no record made before it can come back.
 * Answers how many messages were deleted.
 */
export function deleteRecipient(recipient_did: string, requested_at: number): Promise<number> {
  return callProcedure('delete_recipient', [recipient_did, requested_at]);
}

/**
 * Put back acks that an earlier `expire_messages` turned from `delivered` into
 * `expired`. Changes nothing when there are none, so every router runs it once
 * at startup.
 */
export async function repairDeliveredAcks(): Promise<void> {
  await callFunction('repair_delivered_acks', []);
}

// ---------------------------------------------------------------------------
// Background: periodic heartbeat to keep node registration current
// ---------------------------------------------------------------------------

const HEARTBEAT_INTERVAL_MS = 60_000; // every minute

export function startHeartbeat(): void {
  setInterval(async () => {
    try {
      await registerNode();
    } catch (err) {
      console.warn('[spacetime] Heartbeat failed:', err);
    }
  }, HEARTBEAT_INTERVAL_MS);
}

// ---------------------------------------------------------------------------
// Background: periodic TTL sweep
// ---------------------------------------------------------------------------

const EXPIRY_SWEEP_INTERVAL_MS = 5 * 60_000; // every five minutes

/**
 * Run the module's `expire_messages` reducer.
 *
 * It marks pending acks whose TTL elapsed `expired` (never a delivered one), evicts stale preference-cache entries,
 * and removes router nodes that have missed heartbeats for over five minutes.
 * Nothing called it before — the reducer was defined and never invoked, so
 * `send.ts`'s "ack will be reconciled by expire_messages" was never true: a
 * failed delivery's ack stayed `pending` forever and dead nodes stayed in the
 * federation table indefinitely.
 */
export async function expireMessages(): Promise<void> {
  await callFunction('expire_messages', []);
}

/**
 * How long a message is kept: its text, inbox entry and thread link go this
 * long after delivery, or after acceptance when it was never delivered. Its ack
 * and the sender's monthly count stay. No rate-limit window may be longer
 * (`preferences.ts`), or its count would lose messages.
 */
export const MESSAGE_KEEP_SECONDS = 90 * 86_400;

/** Run the module's `delete_old_messages`: at most a few hundred per run, oldest first. */
export async function deleteOldMessages(): Promise<void> {
  await callFunction('delete_old_messages', [MESSAGE_KEEP_SECONDS * 1_000]);
}

/** Both parts of the sweep, each on its own: one failing does not stop the other. */
export async function sweep(): Promise<void> {
  for (const [part, run] of [['Expiry', expireMessages], ['Old-message', deleteOldMessages]] as const) {
    try {
      await run();
    } catch (err) {
      console.warn(`[spacetime] ${part} sweep failed:`, err);
    }
  }
}

export function startExpirySweep(): void {
  setInterval(sweep, EXPIRY_SWEEP_INTERVAL_MS);
}
