/**
 * CHI/1.0 Protocol — Core Type Definitions
 *
 * The vocabulary is that of protocol-spec.md, which the router enforces.
 */

/**
 * Entity Identity type codes, protocol-spec.md §4.3.
 */
export type EntityType =
  | 'CA'  // Conversational Agent
  | 'LM'  // Language Model
  | 'GN'  // Generative Model
  | 'AA'  // Autonomous Agent
  | 'RB'  // Robot
  | 'DR'  // Drone
  | 'VH'  // Vehicle
  | 'US'  // Human User
  | 'CP'  // Copilot
  | 'HS'  // Hive / Swarm
  | 'any' // Wildcard — matches any entity type in rules

/**
 * The coarse intent class that preference rules match on.
 */
export type IntentClass =
  | 'inform'
  | 'collect'
  | 'authorize'
  | 'escalate'
  | 'result'
  | 'any'

/**
 * The intent carried on the wire: `class.action`, e.g. `inform.shipping_update`.
 *
 * The part before the dot is the intent class, which is what rules match on. The
 * template type makes an unknown class a compile error rather than a 400 at the
 * router.
 */
export type Intent = `${Exclude<IntentClass, 'any'>}.${string}`

/** Extract the intent class from a wire intent. */
export function intentClass(intent: string): IntentClass {
  const namespace = intent.split('.')[0]?.toLowerCase() ?? ''
  return (
    ['inform', 'collect', 'authorize', 'escalate', 'result'].includes(namespace)
      ? namespace
      : 'any'
  ) as IntentClass
}

/** Delivery channels the protocol supports */
export type Channel = 'push' | 'sms' | 'email' | 'webhook' | 'in-app' | 'agent-inbox'

/**
 * Message priority, 0–255; higher is more urgent. Defaults to 128.
 * The router validates this range.
 */
export type Priority = number

/**
 * MIME-like payload descriptor, e.g. `text/plain`, `application/json`.
 * Free-form so payload formats can be added without a protocol revision.
 */
export type PayloadType = string

/** Lifecycle status of a sent message */
export type MessageStatus =
  | 'pending'
  | 'delivered'
  | 'read'
  | 'responded'
  | 'expired'
  | 'failed'

// ---------------------------------------------------------------------------
// Core message envelope
// ---------------------------------------------------------------------------

/**
 * A CHI/1.0 message envelope — the canonical wire format (protocol-spec.md §6.1).
 *
 * Flat by design: it maps 1:1 onto the router's validation, the SpacetimeDB
 * `messages` table, and the ack record, with no reshaping at any hop.
 * All fields except `signature` must be present before signing.
 */
export interface ChiEnvelope {
  /** Protocol version — always "1.0" */
  version: '1.0'
  /** Unique message identifier (UUID v4) */
  message_id: string
  /** Sender's DID, `did:chi:<Ed25519 public key, 64 lowercase hex>` */
  sender_did: string
  /** Sender's Entity Identity code */
  sender_type: EntityType
  /** Recipient's DID, `did:chi:<Ed25519 public key, 64 lowercase hex>` */
  recipient_did: string
  /** Purpose of this message, `class.action` */
  intent: Intent
  /** Delivery priority, 0–255 (default 128) */
  priority?: Priority
  /** Time-to-live in seconds. Invalid after `created_at + ttl_seconds * 1000`. */
  ttl_seconds: number
  /** MIME-like descriptor for `payload` */
  payload_type: PayloadType
  /** The message body */
  payload: unknown
  /** Creation time, Unix milliseconds */
  created_at: number
  /** `message_id` this is a response to — see protocol-spec.md §9.3 */
  reply_to?: string
  /** ed25519 signature over canonical JSON, hex-encoded. Routers require it. */
  signature?: string
}

/** @deprecated Renamed to {@link ChiEnvelope}. Kept so existing imports compile. */
export type ReachMessage = ChiEnvelope

// ---------------------------------------------------------------------------
// Preferences — protocol-spec.md §5.2
// ---------------------------------------------------------------------------

/** A rate limit that the recipient sets. The router counts and enforces it. */
export interface RateLimitPolicy {
  /** Maximum messages permitted within `period_seconds` */
  count: number
  /** Fixed window size in seconds */
  period_seconds: number
}

/** A daily window in UTC. The end is not included; it may pass midnight. */
export interface TimeWindow {
  start_hour: number
  start_minute: number
  end_hour: number
  end_minute: number
}

/** A single rule governing which senders may contact the recipient */
export interface PreferenceRule {
  /** Entity type this rule applies to (`'any'` for all) */
  sender_type: EntityType
  /** Intent class this rule applies to (`'any'` for all) */
  intent: IntentClass
  /** Channels permitted when this rule matches, tried in this order; at least one */
  allowed_channels: Channel[]
  rate_limit?: RateLimitPolicy
  time_window?: TimeWindow
  /** Sender DIDs refused even when this rule matches */
  blocklist?: string[]
}

/** What a recipient declares. Setting it replaces everything set before. */
export interface Preferences {
  /** The most specific matching rule applies, whatever the order */
  rules: PreferenceRule[]
  /** What to do when no rule matches */
  default_policy: 'block' | 'allow'
  /** Sender DIDs refused before any rule is looked at */
  blocklist?: string[]
  /** HTTPS URL for the `webhook` channel */
  webhook_url?: string
}

/** Preferences as the recipient signs them and the router stores them. */
export interface PreferenceRecord extends Preferences {
  action: 'preferences.put'
  recipient_did: string
  /** Unix milliseconds. A router keeps only the newest record. */
  created_at: number
  signature: string
}

// ---------------------------------------------------------------------------
// Permission / delivery
// ---------------------------------------------------------------------------

/** Result of a permission check */
export interface PermissionResult {
  /** Whether the sender is allowed to contact this recipient */
  allowed: boolean
  /** Which channels are permitted (empty if denied) */
  allowed_channels: Channel[]
  /** Machine-readable explanation */
  reason?: string
  /** Messages permitted per window by the matched rule, when it has a limit */
  rate_limit?: number
  /** Sends left in the current window, when there is a limit */
  rate_limit_remaining?: number
}

/** Acknowledgement from the router after delivery or status query */
export interface DeliveryAck {
  /** ID of the message being acknowledged */
  message_id: string
  /** Current status of the message */
  status: MessageStatus
  /** Which channel was used to deliver */
  channel_used?: Channel | null
  /** When delivery completed — null until delivered */
  delivered_at?: string | number | null
  /** When the recipient read it — null until read */
  read_at?: string | number | null
  /** When the recipient responded — null until responded */
  responded_at?: string | number | null
  /** ErrorCode when status is `failed` or `expired`, else null */
  error?: string | null
}

// ---------------------------------------------------------------------------
// Client configuration
// ---------------------------------------------------------------------------

/** Configuration for a ChiClient instance */
export interface ChiClientConfig {
  /** URL of a CHI router node (e.g. "https://chi.delivery") */
  router_url: string
  /** Your DID; to send, the one `didFromPrivateKey(private_key)` returns */
  sender_did?: string
  /** Sender entity type */
  sender_type?: EntityType
  /** hex-encoded ed25519 private key; signs envelopes and your own preferences */
  private_key?: string
}

/** @deprecated Renamed to {@link ChiClientConfig}. */
export type ReachClientConfig = ChiClientConfig

// ---------------------------------------------------------------------------
// Agent inbox
// ---------------------------------------------------------------------------

/** A message in your agent inbox (protocol-spec.md §7.3) */
export interface InboxMessage {
  message_id: string
  sender_did: string
  sender_type: EntityType
  intent: Intent
  payload_type: PayloadType
  /** The payload as JSON text: `JSON.parse(payload_json)` gives it back */
  payload_json: string
  /** Unix milliseconds, as the sender wrote it */
  created_at: number
  read: boolean
}

/** One page of the inbox, oldest first */
export interface InboxPage {
  messages: InboxMessage[]
  /** More messages follow: ask again with `after` the last message_id */
  has_more: boolean
}

// ---------------------------------------------------------------------------
// Router API shapes (internal)
// ---------------------------------------------------------------------------

/** POST /v1/send — response body */
export interface RouterSendResponse {
  message_id: string
  status: MessageStatus
  channel?: Channel
  receipt?: DeliveryReceipt
}

/**
 * What a router signs after it delivered a message (protocol-spec.md §7.8).
 * Check it with `verifyReceipt`.
 */
export interface DeliveryReceipt {
  action: 'receipt.delivery'
  /** The router that signed it: `did:chi:<Ed25519 public key>` */
  router_did: string
  message_id: string
  /** The recipient, in canonical form `did:chi:<public key>` */
  recipient_did: string
  /** Hex SHA-256 of the signed envelope, canonical JSON */
  envelope_hash: string
  /** Hex SHA-256 of `{record, salt}` in canonical JSON: the recipient's signed record and `preferences_salt` */
  preferences_hash: string
  /** 32 random bytes, hex, new for every receipt */
  preferences_salt: string
  /** `RULE_MATCH`: a rule allowed it, which the receipt does not show. `DEFAULT_ALLOW`: no rule matched and the default is allow */
  decision: 'RULE_MATCH' | 'DEFAULT_ALLOW'
  channel: Channel
  /** When the router issued it, Unix ms */
  issued_at: number
  signature: string
}

/** GET /v1/status/:message_id — response body (protocol-spec.md §7.3) */
export interface RouterStatusResponse {
  message_id: string
  status: MessageStatus
  channel_used?: Channel | null
  delivered_at?: string | number | null
  read_at?: string | number | null
  responded_at?: string | number | null
  error?: string | null
}
