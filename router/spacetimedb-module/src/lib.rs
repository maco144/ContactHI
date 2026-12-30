//! ContactHI — CHI/1.0 router-node shared state (SpacetimeDB 2.x).
//!
//! All router nodes are stateless; the federation's shared state lives here.
//!
//! Callers: every reducer and procedure requires the caller's identity to be a
//! row in `authorized_routers`. Tables holding message, inbox, preference or
//! authorisation, plan or usage data are private; `acks` and `router_nodes` are `public`.
//!
//! Publish:
//!   spacetime publish contacthi --server http://localhost:3000

use spacetimedb::{Identity, ProcedureContext, ReducerContext, SpacetimeType, Table};

// ---------------------------------------------------------------------------
// Table definitions
// ---------------------------------------------------------------------------

/// Identities allowed to call this module — one per router node.
///
/// Managed by the database owner through SQL, which the engine restricts to the
/// owner. A module cannot look its owner up, and `init` does not run when an
/// existing database is updated, so there is no reducer for this:
///
///   spacetime sql --server local contacthi "INSERT INTO authorized_routers (identity, label) VALUES (0x…, 'node-1')"
///   spacetime sql --server local contacthi "DELETE FROM authorized_routers WHERE identity = 0x…"
#[spacetimedb::table(name = "authorized_routers", accessor = authorized_routers)]
pub struct AuthorizedRouter {
    #[primary_key]
    pub identity: Identity,
    /// Human-readable note, usually the router's NODE_ID
    pub label: String,
}

/// Tracks every CHI message through the system.
#[spacetimedb::table(
    name = "messages",
    accessor = messages,
    index(accessor = by_sender, btree(columns = [recipient_did, sender_did, created_at])),
    index(accessor = by_accepted, btree(columns = [created_at]))
)]
pub struct Message {
    #[primary_key]
    pub message_id: String,
    pub sender_did: String,
    /// Entity Identity code (CA, LM, GN, AA, RB, DR, VH, US, CP, HS) — spec §4.3
    pub sender_type: String,
    pub recipient_did: String,
    /// CHI intent, `class.action` (e.g. "inform.shipping_update") — spec §6.3
    pub intent: String,
    /// 0–255; higher is more urgent
    pub priority: u8,
    pub ttl_seconds: u32,
    /// MIME-like payload descriptor (e.g. "text/plain", "application/json")
    pub payload_type: String,
    /// When the router accepted the message, by the router's clock: rate limits
    /// count by it, so it must not come from the sender. The envelope's own
    /// `created_at` is `expires_at - ttl_seconds * 1000`. Unix milliseconds.
    pub created_at: u64,
    /// Unix timestamp in milliseconds
    pub expires_at: u64,
    /// ID of the router node that accepted this message
    pub router_node: String,
}

/// Threading links: which message a given message responds to (spec §9.3).
///
/// This is deliberately a separate table rather than a `reply_to` column on
/// `messages`. SpacetimeDB 2.0.4 requires a `#[default(...)]` to add a column
/// to a populated table, and the macro emits that expression inside
/// `const _: () = {}` — so a `String` default cannot compile (String has a
/// destructor and is not const-constructible). Adding a table is additive and
/// needs no migration; adding the column would have meant destroying the
/// database. Not worth losing data over a field placement.
#[spacetimedb::table(name = "message_threads", accessor = message_threads)]
pub struct MessageThread {
    /// The reply's own message_id
    #[primary_key]
    pub message_id: String,
    /// The message_id being responded to
    pub reply_to: String,
}

/// Delivery acknowledgement — one row per message, updated as it progresses.
///
/// It stays when the recipient deletes the message: it holds no address and no
/// content, it is what the sender polls, and it keeps the message_id used.
#[derive(Clone)]
#[spacetimedb::table(
    name = "acks",
    accessor = acks,
    public,
    index(accessor = by_status, btree(columns = [status]))
)]
pub struct Ack {
    #[primary_key]
    pub message_id: String,
    /// pending | delivered | read | responded | expired | failed
    pub status: String,
    pub channel_used: Option<String>,
    pub delivered_at: Option<u64>,
    pub read_at: Option<u64>,
    pub responded_at: Option<u64>,
    pub error_code: Option<String>,
    /// Unix timestamp in milliseconds
    pub updated_at: u64,
}

/// A recipient's preferences, signed by the recipient (spec §5).
///
/// This module does not check the signature. Every router does, each time it
/// reads a record, so a row that was tampered with here refuses all senders.
#[spacetimedb::table(name = "preferences", accessor = preferences)]
pub struct Preferences {
    /// `did:chi:<Ed25519 public key>`, the key that signed the record
    #[primary_key]
    pub recipient_did: String,
    /// The signed record as JSON text
    pub record_json: String,
    /// The record's own `created_at`, Unix timestamp in milliseconds
    pub created_at: u64,
}

/// Addresses whose owner deleted everything. Only the DID and a time stay, so
/// that a preference record signed before the deletion cannot bring it back:
/// `put_preferences` takes only a record with a newer `created_at`.
#[spacetimedb::table(name = "deleted_recipients", accessor = deleted_recipients)]
pub struct DeletedRecipient {
    #[primary_key]
    pub recipient_did: String,
    /// Unix timestamp in milliseconds; see `delete_recipient`
    pub deleted_at: u64,
}

/// Not used: routers read `preferences` on every decision and cache nothing.
#[spacetimedb::table(name = "preference_cache", accessor = preference_cache)]
pub struct PreferenceCache {
    #[primary_key]
    pub recipient_did: String,
    /// JSON-serialized Vec<PreferenceRule>
    pub rules_json: String,
    /// "block" | "allow" — applied when no rule matches
    pub default_policy: String,
    /// Unix timestamp in milliseconds
    pub cached_at: u64,
    /// Cache lifetime in seconds; default 300
    pub ttl_seconds: u32,
}

/// Registry of active router nodes in the federation.
#[spacetimedb::table(name = "router_nodes", accessor = router_nodes, public)]
pub struct RouterNode {
    #[primary_key]
    pub node_id: String,
    pub endpoint_url: String,
    /// Unix timestamp in milliseconds of last heartbeat
    pub last_seen: u64,
    pub messages_routed: u64,
}

/// In-band delivery target for agent-to-agent messages — the default fallback
/// channel when no external channel (push/sms/email/webhook) is configured or
/// succeeds.
#[spacetimedb::table(
    name = "agent_inbox",
    accessor = agent_inbox,
    index(accessor = in_order, btree(columns = [recipient_did, created_at, message_id])),
    index(accessor = by_time, btree(columns = [created_at]))
)]
pub struct AgentInboxEntry {
    #[primary_key]
    pub message_id: String,
    pub recipient_did: String,
    pub sender_did: String,
    /// Entity Identity code (CA, LM, GN, AA, RB, DR, VH, US, CP, HS) — spec §4.3
    pub sender_type: String,
    pub intent: String,
    pub payload_type: String,
    /// The envelope payload, JSON-serialized
    pub payload_json: String,
    /// Unix timestamp in milliseconds
    pub created_at: u64,
    pub read: bool,
}

/// Delivered messages per sender per calendar month (UTC, by the router's clock
/// when the ack turned `delivered`). Each message counts once, on its first
/// `delivered`; a failed one does not count, so a retry with a new message_id
/// counts once in all. Recipients are never counted.
#[spacetimedb::table(name = "sender_usage", accessor = sender_usage)]
pub struct SenderUsage {
    /// `<month>/<sender_did>`, from `usage_key`
    #[primary_key]
    pub key: String,
    /// `did:chi:<Ed25519 public key>`, as the router verified it
    pub sender_did: String,
    /// YYYYMM, e.g. 202612
    pub month: u32,
    pub delivered: u64,
}

/// A sender's plan. The router knows each plan's monthly allowance; a sender
/// with no row is on the free plan. Written by the database owner through SQL,
/// like `authorized_routers`: no reducer lets a sender change its own plan.
///
///   spacetime sql --server local contacthi "INSERT INTO sender_plans (sender_did, plan) VALUES ('did:chi:…', 'pro')"
#[spacetimedb::table(name = "sender_plans", accessor = sender_plans)]
pub struct SenderPlan {
    #[primary_key]
    pub sender_did: String,
    pub plan: String,
}

/// Signatures of inbox requests that were already used, so none works twice.
/// Shared by all routers; `expire_messages` removes old rows.
#[spacetimedb::table(name = "used_requests", accessor = used_requests)]
pub struct UsedRequest {
    #[primary_key]
    pub signature: String,
    /// Unix timestamp in milliseconds
    pub used_at: u64,
}

/// Routers refuse a request older than 5 minutes, so its signature has to be
/// kept at least that long. An hour leaves room for clocks that differ.
const USED_REQUEST_KEEP_MS: u64 = 60 * 60 * 1_000;

/// One `list_inbox` answer stops at this many entries, or at the entry
/// that takes the text from senders past this many bytes.
const INBOX_PAGE_ENTRIES: usize = 50;
const INBOX_PAGE_BYTES: usize = 1024 * 1024;

/// One sender's plan (`None`: no row, the free plan) and its delivered
/// messages in the current month.
#[derive(SpacetimeType)]
pub struct SenderMonth {
    pub plan: Option<String>,
    pub delivered: u64,
}

#[derive(SpacetimeType)]
pub struct InboxPage {
    pub entries: Vec<AgentInboxEntry>,
    pub has_more: bool,
}

// ---------------------------------------------------------------------------
// Helper: current time in milliseconds
// ---------------------------------------------------------------------------

fn now_ms(ctx: &ReducerContext) -> u64 {
    // SpacetimeDB Timestamp is microseconds since epoch; convert to ms.
    let micros: i64 = ctx.timestamp.to_micros_since_unix_epoch();
    (micros / 1_000) as u64
}

/// The UTC calendar month that holds `ms`, as YYYYMM.
fn month_of(ms: u64) -> u32 {
    // Days since 1970-01-01 to a civil date (Howard Hinnant's `civil_from_days`).
    let z = (ms / 86_400_000) as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + if month <= 2 { 1 } else { 0 };
    (year * 100 + month) as u32
}

fn usage_key(month: u32, sender_did: &str) -> String {
    format!("{}/{}", month, sender_did)
}

/// Count one delivered message for `sender_did` in the month that holds `ts`.
fn count_delivered(ctx: &ReducerContext, sender_did: String, ts: u64) {
    let month = month_of(ts);
    let key = usage_key(month, &sender_did);
    let usage = ctx.db.sender_usage();
    match usage.key().find(&key) {
        Some(row) => {
            usage.key().update(SenderUsage { delivered: row.delivered + 1, ..row });
        }
        None => {
            usage.insert(SenderUsage { key, sender_did, month, delivered: 1 });
        }
    }
}

// ---------------------------------------------------------------------------
// Helper: caller check — the first line of every reducer and procedure
// ---------------------------------------------------------------------------

fn require_router(ctx: &ReducerContext) -> Result<(), String> {
    match ctx.db.authorized_routers().identity().find(ctx.sender()) {
        Some(_) => Ok(()),
        None => Err(format!("caller {} is not an authorized router", ctx.sender())),
    }
}

/// `submit_message` refuses a repeated message_id with exactly this text. The
/// router matches on it (`submitMessage` in services/spacetime.ts).
const DUPLICATE_MESSAGE: &str = "duplicate message_id";

/// The same for `submit_message_within_limit` and a limit that is used up.
const RATE_LIMITED: &str = "rate limit exceeded";

/// Messages accepted from one sender to one recipient since `since_ms`.
fn count_sent(ctx: &ReducerContext, sender_did: &str, recipient_did: &str, since_ms: u64) -> u64 {
    ctx.db.messages().by_sender().filter((recipient_did, sender_did, since_ms..)).count() as u64
}

// ---------------------------------------------------------------------------
// Reducers
// ---------------------------------------------------------------------------

/// Called by a router node when it accepts a new CHI message.
/// Inserts the message record and creates a pending ack.
///
/// The router delivers only after an `Ok`, so a message that is not recorded
/// must be an `Err`. This is what keeps a message_id from being delivered twice,
/// also when two routers receive it at the same moment.
#[spacetimedb::reducer]
pub fn submit_message(
    ctx: &ReducerContext,
    message_id: String,
    sender_did: String,
    sender_type: String,
    recipient_did: String,
    intent: String,
    priority: u8,
    ttl_seconds: u32,
    payload_type: String,
    created_at: u64,
    expires_at: u64,
    router_node: String,
    reply_to: String,
) -> Result<(), String> {
    require_router(ctx)?;
    let ts = now_ms(ctx);

    // Reject messages that have already expired.
    if expires_at <= ts {
        log::warn!(
            "submit_message: message {} has already expired (expires_at={}, now={})",
            message_id,
            expires_at,
            ts
        );
        return Err("message has already expired".to_string());
    }

    // The first message keeps its record and its status. Its ack stays when the
    // recipient deletes the message, so the message_id stays used.
    if ctx.db.messages().message_id().find(&message_id).is_some()
        || ctx.db.acks().message_id().find(&message_id).is_some()
    {
        log::info!(
            "submit_message: duplicate message_id {}, refused",
            message_id
        );
        return Err(DUPLICATE_MESSAGE.to_string());
    }

    ctx.db.messages().insert(Message {
        message_id: message_id.clone(),
        sender_did,
        sender_type,
        recipient_did,
        intent,
        priority,
        ttl_seconds,
        payload_type,
        created_at,
        expires_at,
        router_node: router_node.clone(),
    });

    // Record the threading link only when this message is actually a reply.
    if !reply_to.is_empty() {
        ctx.db.message_threads().insert(MessageThread {
            message_id: message_id.clone(),
            reply_to,
        });
    }

    // Seed the ack row as pending.
    ctx.db.acks().insert(Ack {
        message_id: message_id.clone(),
        status: "pending".to_string(),
        channel_used: None,
        delivered_at: None,
        read_at: None,
        responded_at: None,
        error_code: None,
        updated_at: ts,
    });

    // Bump the router node's counter.
    if let Some(node) = ctx.db.router_nodes().node_id().find(&router_node) {
        ctx.db.router_nodes().node_id().update(RouterNode {
            messages_routed: node.messages_routed + 1,
            ..node
        });
    }

    log::info!("submit_message: accepted message_id={}", message_id);
    Ok(())
}

/// `submit_message` for a sender the recipient limits to `max_count` messages
/// since `since_ms`. Storing and counting are one transaction and the engine runs
/// those one after another, so messages sent at the same moment cannot all pass.
#[spacetimedb::reducer]
pub fn submit_message_within_limit(
    ctx: &ReducerContext,
    message_id: String,
    sender_did: String,
    sender_type: String,
    recipient_did: String,
    intent: String,
    priority: u8,
    ttl_seconds: u32,
    payload_type: String,
    created_at: u64,
    expires_at: u64,
    router_node: String,
    reply_to: String,
    max_count: u64,
    since_ms: u64,
) -> Result<(), String> {
    submit_message(
        ctx, message_id.clone(), sender_did.clone(), sender_type, recipient_did.clone(), intent, priority,
        ttl_seconds, payload_type, created_at, expires_at, router_node, reply_to,
    )?;
    // The count includes this message. An `Err` undoes everything stored above.
    if count_sent(ctx, &sender_did, &recipient_did, since_ms) > max_count {
        log::info!("submit_message_within_limit: message_id={} refused, limit used up; not stored", message_id);
        return Err(RATE_LIMITED.to_string());
    }
    Ok(())
}

/// Called by a router node when delivery status changes.
/// Transitions the ack row to the new status and stamps the relevant timestamp.
#[spacetimedb::reducer]
pub fn update_ack(
    ctx: &ReducerContext,
    message_id: String,
    status: String,
    channel_used: Option<String>,
    error_code: Option<String>,
) -> Result<(), String> {
    require_router(ctx)?;
    let ts = now_ms(ctx);

    let Some(mut ack) = ctx.db.acks().message_id().find(&message_id) else {
        log::warn!("update_ack: unknown message_id={}", message_id);
        return Ok(());
    };

    // Validate the requested transition is meaningful.
    let valid_transitions: &[&str] = &[
        "pending", "delivered", "read", "responded", "expired", "failed",
    ];
    if !valid_transitions.contains(&status.as_str()) {
        log::warn!(
            "update_ack: unknown status '{}' for message_id={}",
            status,
            message_id
        );
        return Ok(());
    }

    // Stamp the appropriate timestamp based on the new status.
    match status.as_str() {
        "delivered" => {
            // Only the first `delivered` of a message counts.
            if ack.delivered_at.is_none() {
                if let Some(message) = ctx.db.messages().message_id().find(&message_id) {
                    count_delivered(ctx, message.sender_did, ts);
                }
            }
            ack.delivered_at = Some(ts);
            if let Some(ch) = channel_used {
                ack.channel_used = Some(ch);
            }
        }
        "read" => {
            ack.read_at = Some(ts);
        }
        "responded" => {
            ack.responded_at = Some(ts);
        }
        "failed" | "expired" => {
            ack.error_code = error_code;
        }
        _ => {}
    }

    ack.status = status.clone();
    ack.updated_at = ts;

    ctx.db.acks().message_id().update(ack);

    log::info!("update_ack: message_id={} → status={}", message_id, status);
    Ok(())
}

/// Not used by the router any more; see `PreferenceCache`. Replaces any existing cache entry for the recipient.
#[spacetimedb::reducer]
pub fn cache_preferences(
    ctx: &ReducerContext,
    recipient_did: String,
    rules_json: String,
    default_policy: String,
    ttl_seconds: u32,
) -> Result<(), String> {
    require_router(ctx)?;
    let ts = now_ms(ctx);

    // Validate default_policy
    if default_policy != "block" && default_policy != "allow" {
        log::warn!(
            "cache_preferences: invalid default_policy '{}' for {}",
            default_policy,
            recipient_did
        );
        return Ok(());
    }

    let entry = PreferenceCache {
        recipient_did: recipient_did.clone(),
        rules_json,
        default_policy,
        cached_at: ts,
        ttl_seconds,
    };

    if ctx
        .db
        .preference_cache()
        .recipient_did()
        .find(&recipient_did)
        .is_some()
    {
        ctx.db.preference_cache().recipient_did().update(entry);
    } else {
        ctx.db.preference_cache().insert(entry);
    }

    log::info!("cache_preferences: cached preferences for {}", recipient_did);
    Ok(())
}

/// Called by a router node to register itself or send a heartbeat.
/// Creates the node row on first call, updates last_seen on subsequent calls.
#[spacetimedb::reducer]
pub fn register_node(ctx: &ReducerContext, node_id: String, endpoint_url: String) -> Result<(), String> {
    require_router(ctx)?;
    let ts = now_ms(ctx);

    if let Some(node) = ctx.db.router_nodes().node_id().find(&node_id) {
        ctx.db.router_nodes().node_id().update(RouterNode {
            endpoint_url,
            last_seen: ts,
            ..node
        });
        log::info!("register_node: heartbeat from node_id={}", node_id);
    } else {
        ctx.db.router_nodes().insert(RouterNode {
            node_id: node_id.clone(),
            endpoint_url,
            last_seen: ts,
            messages_routed: 0,
        });
        log::info!("register_node: new node registered node_id={}", node_id);
    }
    Ok(())
}

/// Called by a router node to deliver a message in-band, without an external
/// channel. This is the default fallback in the delivery-channel ordering.
#[spacetimedb::reducer]
pub fn write_agent_inbox(
    ctx: &ReducerContext,
    message_id: String,
    recipient_did: String,
    sender_did: String,
    sender_type: String,
    intent: String,
    payload_type: String,
    payload_json: String,
    created_at: u64,
) -> Result<(), String> {
    require_router(ctx)?;
    // Idempotency: redelivery of the same message must not duplicate the entry.
    if ctx.db.agent_inbox().message_id().find(&message_id).is_some() {
        log::info!(
            "write_agent_inbox: duplicate message_id {}, ignoring",
            message_id
        );
        return Ok(());
    }

    ctx.db.agent_inbox().insert(AgentInboxEntry {
        message_id: message_id.clone(),
        recipient_did: recipient_did.clone(),
        sender_did,
        sender_type,
        intent,
        payload_type,
        payload_json,
        created_at,
        read: false,
    });

    log::info!(
        "write_agent_inbox: message_id={} → {}",
        message_id,
        recipient_did
    );
    Ok(())
}

/// Only a message that was never delivered can expire (spec §7.4): an ack
/// that is `delivered`, `read`, `responded` or `failed` keeps its status.
fn expires(status: &str, expires_at: Option<u64>, now: u64) -> bool {
    // A pending message cannot be deleted, so it always has a row.
    status == "pending" && expires_at.map_or(false, |at| at < now)
}

/// The ack before `expire_messages` wrongly turned it from `delivered` into
/// `expired`, or `None` when it was not one of those.
fn repaired(ack: &Ack) -> Option<Ack> {
    if ack.status != "expired" || ack.delivered_at.is_none() {
        return None;
    }
    Some(Ack { status: "delivered".to_string(), error_code: None, ..ack.clone() })
}

/// Called periodically by every router to expire pending messages whose TTL
/// has elapsed. Marks their acks `expired`, and cleans stale preference-cache
/// entries, used request signatures and router nodes.
#[spacetimedb::reducer]
pub fn expire_messages(ctx: &ReducerContext) -> Result<(), String> {
    require_router(ctx)?;
    let ts = now_ms(ctx);
    let mut expired_count: u32 = 0;

    // Only pending acks can still expire, and the index finds just those.
    let pending: Vec<Ack> = ctx.db.acks().by_status().filter("pending").collect();
    for ack in pending {
        let expires_at = ctx.db.messages().message_id().find(&ack.message_id).map(|m| m.expires_at);
        if expires(&ack.status, expires_at, ts) {
            ctx.db.acks().message_id().update(Ack {
                status: "expired".to_string(),
                error_code: Some("TTL_ELAPSED".to_string()),
                updated_at: ts,
                ..ack
            });
            expired_count += 1;
        }
    }

    // Evict stale preference-cache entries.
    let mut evicted_prefs: u32 = 0;
    let stale_prefs: Vec<String> = ctx
        .db
        .preference_cache()
        .iter()
        .filter(|entry| entry.cached_at + (entry.ttl_seconds as u64 * 1_000) < ts)
        .map(|entry| entry.recipient_did)
        .collect();
    for recipient_did in stale_prefs {
        ctx.db
            .preference_cache()
            .recipient_did()
            .delete(&recipient_did);
        evicted_prefs += 1;
    }

    // Forget used request signatures that are too old to be accepted again.
    for used in ctx.db.used_requests().iter() {
        if used.used_at + USED_REQUEST_KEEP_MS < ts {
            ctx.db.used_requests().signature().delete(&used.signature);
        }
    }

    // Evict router nodes that haven't sent a heartbeat in over 5 minutes.
    let stale_threshold_ms: u64 = 5 * 60 * 1_000;
    let mut evicted_nodes: u32 = 0;
    let stale_nodes: Vec<String> = ctx
        .db
        .router_nodes()
        .iter()
        .filter(|node| ts.saturating_sub(node.last_seen) > stale_threshold_ms)
        .map(|node| node.node_id)
        .collect();
    for node_id in stale_nodes {
        ctx.db.router_nodes().node_id().delete(&node_id);
        evicted_nodes += 1;
    }

    log::info!(
        "expire_messages: expired {} messages, evicted {} pref-cache entries, removed {} stale nodes",
        expired_count,
        evicted_prefs,
        evicted_nodes
    );
    Ok(())
}

/// One-time repair: until 2026-12, `expire_messages` also turned `delivered`
/// acks into `expired` once their TTL had passed. Every ack that is `expired`
/// but has a `delivered_at` was delivered, so it goes back to `delivered`.
/// Running it again changes nothing; it reads only the `expired` acks.
#[spacetimedb::reducer]
pub fn repair_delivered_acks(ctx: &ReducerContext) -> Result<(), String> {
    require_router(ctx)?;
    let ts = now_ms(ctx);
    let wrong: Vec<Ack> = ctx.db.acks().by_status().filter("expired").filter_map(|a| repaired(&a)).collect();
    let count = wrong.len();
    for ack in wrong {
        ctx.db.acks().message_id().update(Ack { updated_at: ts, ..ack });
    }
    log::info!("repair_delivered_acks: {} acks back to delivered", count);
    Ok(())
}

/// At most this many messages, and as many inbox entries without one, go per
/// `delete_old_messages` run, so one transaction stays small. Each router runs
/// it every five minutes, so a backlog after missed runs goes within hours.
const OLD_MESSAGES_PER_RUN: usize = 500;
/// At most this many rows are read per index and run to find those. A row that
/// is old but not due yet (delivered later than accepted, or still pending) is
/// passed over, so it cannot hold back the ones behind it.
const OLD_ROWS_READ_PER_RUN: usize = 10 * OLD_MESSAGES_PER_RUN;

/// No message goes sooner than 90 days after delivery, whatever `keep_ms` a
/// caller passes: the router's `MESSAGE_KEEP_SECONDS` is the same 90 days.
const MIN_KEEP_MS: u64 = 90 * 86_400_000;

/// The keep time `delete_old_messages` uses: the caller's, never below the floor.
fn keep_at_least(keep_ms: u64) -> u64 {
    keep_ms.max(MIN_KEEP_MS)
}

/// A message's text goes `keep_ms` after its delivery, or after the router
/// accepted it when it was never delivered. `due` includes the last moment.
fn due(accepted_at: u64, delivered_at: Option<u64>, keep_ms: u64, now: u64) -> bool {
    delivered_at.unwrap_or(accepted_at).max(accepted_at).checked_add(keep_ms).map_or(false, |at| at <= now)
}

/// Delete messages, with their inbox entry (read or not) and thread link,
/// `keep_ms` after delivery (see `due`), never sooner than `MIN_KEEP_MS`; the
/// router passes its one retention constant. The ack stays with its status, so `/v1/status` still answers and
/// `submit_message` still refuses the message_id; `sender_usage` stays, so a
/// month's count does not change. Rate-limit windows are never longer than
/// `keep_ms` (the router refuses longer ones), so `count_sent` loses nothing.
///
/// Walks the oldest rows through the time indexes, deleting at most
/// `OLD_MESSAGES_PER_RUN` and reading at most `OLD_ROWS_READ_PER_RUN` of each,
/// never the whole table.
#[spacetimedb::reducer]
pub fn delete_old_messages(ctx: &ReducerContext, keep_ms: u64) -> Result<(), String> {
    require_router(ctx)?;
    let keep_ms = keep_at_least(keep_ms);
    let ts = now_ms(ctx);
    // Nothing accepted after this can be due: delivery never comes before acceptance.
    let Some(cutoff) = ts.checked_sub(keep_ms) else { return Ok(()) };

    let old: Vec<Message> = ctx.db.messages().by_accepted().filter(0..=cutoff)
        .take(OLD_ROWS_READ_PER_RUN)
        .filter(|m| {
            // A pending one stays (see `delete_one`); `expire_messages` ends it first.
            let ack = ctx.db.acks().message_id().find(&m.message_id);
            ack.as_ref().map_or(true, |a| a.status != "pending")
                && due(m.created_at, ack.and_then(|a| a.delivered_at), keep_ms, ts)
        })
        .take(OLD_MESSAGES_PER_RUN)
        .collect();
    let mut deleted = 0u32;
    for m in old {
        if delete_one(ctx, &m.recipient_did, &m.message_id) {
            deleted += 1;
        }
    }

    // An inbox entry the router wrote without a message row: by its own time.
    let entries: Vec<AgentInboxEntry> = ctx.db.agent_inbox().by_time().filter(0..=cutoff)
        .take(OLD_ROWS_READ_PER_RUN)
        .filter(|e| ctx.db.messages().message_id().find(&e.message_id).is_none())
        .take(OLD_MESSAGES_PER_RUN)
        .collect();
    let mut orphans = 0u32;
    for e in entries {
        if delete_one(ctx, &e.recipient_did, &e.message_id) {
            orphans += 1;
        }
    }

    log::info!("delete_old_messages: {} messages and {} inbox entries without one deleted", deleted, orphans);
    Ok(())
}

// ---------------------------------------------------------------------------
// Procedures
//
// Over HTTP a refusal is a 200 with body `[1, "reason"]` (`[0, value]` on
// success): unlike a reducer's, a procedure's `Err` is an ordinary return value.
// ---------------------------------------------------------------------------

/// Count messages accepted from one sender to one recipient since `since_ms`.
/// Lets a router answer a permission check without read access to `messages`.
#[spacetimedb::procedure]
pub fn count_messages_since(
    ctx: &mut ProcedureContext,
    sender_did: String,
    recipient_did: String,
    since_ms: u64,
) -> Result<u64, String> {
    ctx.try_with_tx(|tx| {
        require_router(tx)?;
        Ok(count_sent(tx, &sender_did, &recipient_did, since_ms))
    })
}

/// A sender's plan and its delivered messages this month, for the allowance.
#[spacetimedb::procedure]
pub fn sender_month(ctx: &mut ProcedureContext, sender_did: String) -> Result<SenderMonth, String> {
    ctx.try_with_tx(|tx| {
        require_router(tx)?;
        let key = usage_key(month_of(now_ms(tx)), &sender_did);
        Ok(SenderMonth {
            plan: tx.db.sender_plans().sender_did().find(&sender_did).map(|p| p.plan),
            delivered: tx.db.sender_usage().key().find(&key).map_or(0, |u| u.delivered),
        })
    })
}

/// Store a preference record the router has verified. `false` means the stored
/// record is as new or newer, and stays: an old record cannot be replayed.
#[spacetimedb::procedure]
pub fn put_preferences(
    ctx: &mut ProcedureContext,
    recipient_did: String,
    record_json: String,
    created_at: u64,
) -> Result<bool, String> {
    ctx.try_with_tx(|tx| {
        require_router(tx)?;
        let stored = tx.db.preferences().recipient_did();
        let row = Preferences {
            recipient_did: recipient_did.clone(),
            record_json: record_json.clone(),
            created_at,
        };
        match stored.find(&recipient_did) {
            Some(old) if old.created_at >= created_at => return Ok(false),
            _ if !newer_than_deletion(tx.db.deleted_recipients().recipient_did().find(&recipient_did), created_at) => {
                return Ok(false)
            }
            Some(_) => stored.update(row),
            None => tx.db.preferences().insert(row),
        };
        Ok(true)
    })
}

/// The stored preference record of one recipient, or `None`.
#[spacetimedb::procedure]
pub fn get_preferences(ctx: &mut ProcedureContext, recipient_did: String) -> Result<Option<String>, String> {
    ctx.try_with_tx(|tx| {
        require_router(tx)?;
        Ok(tx.db.preferences().recipient_did().find(&recipient_did).map(|p| p.record_json))
    })
}

/// Record the signature of an inbox request the router has verified.
/// `false` means it was used before and the router must refuse the request.
#[spacetimedb::procedure]
pub fn use_request(ctx: &mut ProcedureContext, signature: String) -> Result<bool, String> {
    ctx.try_with_tx(|tx| {
        require_router(tx)?;
        let row = UsedRequest { signature: signature.clone(), used_at: now_ms(tx) };
        Ok(tx.db.used_requests().try_insert(row).is_ok())
    })
}

/// One page of a recipient's inbox, oldest first. `after` is the message_id the
/// previous page ended with, or empty for the first page. `None` means this
/// recipient has no such message.
#[spacetimedb::procedure]
pub fn list_inbox(
    ctx: &mut ProcedureContext,
    recipient_did: String,
    unread_only: bool,
    after: String,
) -> Result<Option<InboxPage>, String> {
    ctx.try_with_tx(|tx| {
        require_router(tx)?;
        let inbox = tx.db.agent_inbox();
        let after_at = if after.is_empty() {
            0
        } else {
            match inbox.message_id().find(&after) {
                Some(e) if e.recipient_did == recipient_did => e.created_at,
                _ => return Ok(None),
            }
        };

        // The index yields entries in order, so only this page is read.
        let rest_of_that_ms = inbox.in_order().filter((&recipient_did, after_at, &after..));
        let later = inbox.in_order().filter((&recipient_did, after_at + 1..));
        let mut found = rest_of_that_ms
            .chain(later)
            .filter(|e| e.message_id != after && !(unread_only && e.read))
            .peekable();

        let mut entries = Vec::new();
        let mut bytes = 0;
        while entries.len() < INBOX_PAGE_ENTRIES && bytes < INBOX_PAGE_BYTES {
            let Some(e) = found.next() else { break };
            bytes += e.message_id.len() + e.intent.len() + e.payload_type.len() + e.payload_json.len();
            entries.push(e);
        }
        let has_more = found.peek().is_some();
        Ok(Some(InboxPage { entries, has_more }))
    })
}

/// Mark one inbox entry read. The public ack does not change: the sender is not
/// told. `false` means this recipient has no such message.
#[spacetimedb::procedure]
pub fn mark_inbox_read(
    ctx: &mut ProcedureContext,
    recipient_did: String,
    message_id: String,
) -> Result<bool, String> {
    ctx.try_with_tx(|tx| {
        require_router(tx)?;
        let inbox = tx.db.agent_inbox();
        let Some(entry) = inbox.message_id().find(&message_id) else {
            return Ok(false);
        };
        if entry.recipient_did != recipient_did {
            return Ok(false);
        }
        if !entry.read {
            inbox.message_id().update(AgentInboxEntry { read: true, ..entry });
        }
        Ok(true)
    })
}

/// A record may follow a deletion only when it was made after it.
fn newer_than_deletion(deleted: Option<DeletedRecipient>, created_at: u64) -> bool {
    deleted.map_or(true, |d| created_at > d.deleted_at)
}

/// Delete one message to `recipient_did`: its record, inbox entry and thread
/// link. The ack stays (see `Ack`). `false` means it has no such message, or
/// one still being delivered: its ack is `pending`. Deleting that one would let
/// the delivery land in the inbox again, and `update_ack` count no delivery.
fn delete_one(tx: &ReducerContext, recipient_did: &str, message_id: &String) -> bool {
    if tx.db.acks().message_id().find(message_id).map_or(false, |a| a.status == "pending") {
        return false;
    }
    let message = tx.db.messages().message_id().find(message_id).filter(|m| m.recipient_did == recipient_did);
    let entry = tx.db.agent_inbox().message_id().find(message_id).filter(|e| e.recipient_did == recipient_did);
    if message.is_none() && entry.is_none() {
        return false;
    }
    tx.db.messages().message_id().delete(message_id);
    tx.db.agent_inbox().message_id().delete(message_id);
    tx.db.message_threads().message_id().delete(message_id);
    true
}

/// A recipient deletes one of its messages; the router checked its signature.
#[spacetimedb::procedure]
pub fn delete_message(ctx: &mut ProcedureContext, recipient_did: String, message_id: String) -> Result<bool, String> {
    ctx.try_with_tx(|tx| {
        require_router(tx)?;
        Ok(delete_one(tx, &recipient_did, &message_id))
    })
}

/// A recipient deletes everything of its address: its preference record, so it
/// refuses every sender as if it never registered, and every message to it with
/// its inbox entry and thread link. Kept: the acks (see `Ack`), the sender's
/// `sender_usage` (it counts what the sender sent, not to whom), messages this
/// DID sent to others (they belong to those inboxes), a message still being
/// delivered (see `delete_one`), and a `deleted_recipients` row. `requested_at`
/// is the signed request's `created_at`. Returns the number of messages deleted.
#[spacetimedb::procedure]
pub fn delete_recipient(ctx: &mut ProcedureContext, recipient_did: String, requested_at: u64) -> Result<u64, String> {
    ctx.try_with_tx(|tx| {
        require_router(tx)?;
        // By the recipient's clock, not this one: a record it signs after the
        // request is newer than both, also when its clock is behind ours.
        let stored = tx.db.preferences().recipient_did().find(&recipient_did).map(|p| p.created_at);
        let earlier = tx.db.deleted_recipients().recipient_did().find(&recipient_did);
        // Without a record there is nothing to bring back, and no row is written.
        if stored.is_some() || earlier.is_some() {
            let deleted_at = requested_at.max(stored.unwrap_or(0)).max(earlier.as_ref().map_or(0, |d| d.deleted_at));
            tx.db.preferences().recipient_did().delete(&recipient_did);
            let row = DeletedRecipient { recipient_did: recipient_did.clone(), deleted_at };
            match earlier {
                Some(_) => tx.db.deleted_recipients().recipient_did().update(row),
                None => tx.db.deleted_recipients().insert(row),
            };
        }

        // `by_sender` starts with recipient_did, so this prefix is every message *to* it.
        let mut ids: Vec<String> = tx.db.messages().by_sender().filter(&recipient_did).map(|m| m.message_id).collect();
        ids.extend(tx.db.agent_inbox().in_order().filter(&recipient_did).map(|e| e.message_id));
        ids.sort();
        ids.dedup();
        Ok(ids.iter().filter(|id| delete_one(tx, &recipient_did, id)).count() as u64)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ack(status: &str, delivered_at: Option<u64>) -> Ack {
        Ack {
            message_id: "m".into(),
            status: status.into(),
            channel_used: delivered_at.map(|_| "agent-inbox".into()),
            delivered_at,
            read_at: None,
            responded_at: None,
            error_code: Some("TTL_ELAPSED".into()),
            updated_at: 1,
        }
    }

    #[test]
    fn a_delivered_message_stays_delivered_after_its_ttl() {
        for status in ["delivered", "read", "responded", "failed", "expired"] {
            assert!(!expires(status, Some(10), 20), "{status}");
        }
    }

    #[test]
    fn a_pending_message_expires_after_its_ttl_only() {
        assert!(expires("pending", Some(10), 20));
        assert!(!expires("pending", Some(20), 20));
        assert!(!expires("pending", Some(30), 20));
        assert!(!expires("pending", None, 20));
    }

    #[test]
    fn repair_restores_only_delivered_acks() {
        let fixed = repaired(&ack("expired", Some(5))).unwrap();
        assert_eq!(fixed.status, "delivered");
        assert_eq!(fixed.error_code, None);
        assert_eq!((fixed.delivered_at, fixed.channel_used.as_deref()), (Some(5), Some("agent-inbox")));
        assert!(repaired(&fixed).is_none(), "a second run changes nothing");
        assert!(repaired(&ack("expired", None)).is_none(), "really expired");
        assert!(repaired(&ack("failed", Some(5))).is_none());
    }

    #[test]
    fn an_old_record_cannot_follow_a_deletion() {
        assert!(newer_than_deletion(None, 1));
        let deleted = || Some(DeletedRecipient { recipient_did: "d".into(), deleted_at: 100 });
        assert!(!newer_than_deletion(deleted(), 99));
        assert!(!newer_than_deletion(deleted(), 100));
        assert!(newer_than_deletion(deleted(), 101));
    }

    const DAY: u64 = 86_400_000;
    const KEEP: u64 = 90 * DAY;

    #[test]
    fn a_message_goes_90_days_after_delivery() {
        let accepted = 1_000 * DAY;
        let delivered = Some(accepted + 5_000);
        assert!(!due(accepted, delivered, KEEP, accepted + 89 * DAY), "89 days stays");
        assert!(!due(accepted, delivered, KEEP, accepted + KEEP), "90 days after acceptance, not yet after delivery");
        assert!(due(accepted, delivered, KEEP, accepted + 5_000 + KEEP), "90 days after delivery goes");
    }

    #[test]
    fn a_message_never_delivered_goes_90_days_after_acceptance() {
        let accepted = 1_000 * DAY;
        assert!(!due(accepted, None, KEEP, accepted + 89 * DAY));
        assert!(!due(accepted, None, KEEP, accepted + KEEP - 1));
        assert!(due(accepted, None, KEEP, accepted + KEEP));
        // A delivery time before acceptance cannot make it go sooner.
        assert!(!due(accepted, Some(0), KEEP, accepted + 89 * DAY));
        assert!(!due(u64::MAX - 1, None, KEEP, u64::MAX), "no overflow");
    }

    #[test]
    fn no_caller_can_make_a_message_go_before_90_days() {
        assert_eq!(MIN_KEEP_MS, KEEP);
        for asked in [0, 1, DAY, KEEP - 1] {
            assert_eq!(keep_at_least(asked), KEEP, "{} ms is held to 90 days", asked);
        }
        assert_eq!(keep_at_least(KEEP + 1), KEEP + 1, "a longer keep stays longer");
        let accepted = 1_000 * DAY;
        assert!(!due(accepted, Some(accepted), keep_at_least(1), accepted + 89 * DAY), "89 days stays, even with 1 ms");
        assert!(due(accepted, Some(accepted), keep_at_least(1), accepted + KEEP), "90 days goes");
    }

    #[test]
    fn month_of_utc_boundaries() {
        assert_eq!(month_of(0), 197001);
        assert_eq!(month_of(951_782_400_000), 200002); // 2000-02-29 00:00
        assert_eq!(month_of(951_868_799_999), 200002); // 2000-02-29 23:59:59.999
        assert_eq!(month_of(951_868_800_000), 200003); // 2000-03-01
        assert_eq!(month_of(1_798_761_599_999), 202612); // 2026-12-31 23:59:59.999
        assert_eq!(month_of(1_798_761_600_000), 202701); // 2027-01-01
    }
}
