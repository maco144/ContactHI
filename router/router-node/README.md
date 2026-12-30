# ContactHI Router Node

The reference implementation of a CHI/1.0 router node. A router node is the infrastructure layer of the ContactHI protocol — it accepts message envelopes from senders, checks them against the preferences the recipient signed, checks the Nullcone threat feed, delivers to the recipient's preferred channel, and writes delivery acknowledgements to a shared SpacetimeDB instance.

## What a Router Node Does

```
Sender → [POST /v1/send] → Router Node
                              │
                              ├── 1. Validate envelope (structure, TTL, version, sender signature)
                              ├── 2. Read the recipient's signed preferences, check signature and rules
                              │       "Is this sender allowed to contact this recipient?"
                              ├── 3. Check Nullcone threat feed
                              │       "Is this sender known-malicious?"
                              ├── 4. Write message to SpacetimeDB
                              ├── 5. Deliver via allowed channels (push / sms / email / webhook / agent-inbox)
                              └── 6. Write delivery ack to SpacetimeDB
```

Router nodes are stateless with respect to message storage — all durable state lives in SpacetimeDB. Multiple router nodes can run in parallel; they share the same SpacetimeDB database and coordinate via the `router_nodes` table heartbeat.

## Running Locally

### Prerequisites

- Node.js 20+
- A running SpacetimeDB instance (or the hosted cloud version)

### Install and start

```bash
npm install
npm run dev
```

The server starts on port 3001 by default. `npm test` runs the SDK in `../../sdk` against the send route.

### Environment variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3001` | HTTP port to listen on |
| `NODE_ID` | `contacthi-node-local` | Unique name for this node in the federation |
| `NODE_ENDPOINT_URL` | `http://localhost:3001` | Public URL of this node (reported to federation, and named in signed inbox requests) |
| `TRUSTED_PROXIES` | `loopback` | Reverse proxies whose `X-Forwarded-For` sets the client address for the 200/min limit: comma-separated addresses or CIDR ranges. Set it when the proxy does not connect over loopback, for example through a Docker bridge; otherwise all its clients share one limit. The proxy must overwrite or append to the header |
| `SPACETIMEDB_URL` | `http://localhost:3000` | SpacetimeDB server URL |
| `SPACETIMEDB_DB` | `contacthi` | SpacetimeDB database name |
| `SPACETIMEDB_TOKEN` | _(required)_ | This router's SpacetimeDB identity token — see [Connecting to SpacetimeDB](#connecting-to-spacetimedb) |
| `SENDER_ALLOWANCES` | off | `on` refuses a sender whose plan's monthly allowance of delivered messages is used up (429 `ALLOWANCE_EXCEEDED`). Plans and allowances: `src/services/allowance.ts` |
| `ME_PAGE` | off | `on` serves the page at `/me` where a person makes a key, sets rules, reads and deletes messages, and can delete its whole address. Off, `/me` and its files are 404 |
| `ROUTER_RECEIPT_KEY` | _(none)_ | Hex Ed25519 private key (64 hex characters) that signs delivery receipts (protocol-spec.md §7.8). Unset: no receipts. A malformed key stops the router at startup. A secret |
| `ROUTER_RECEIPT_RETIRED_DIDS` | _(none)_ | Comma-separated public DIDs (`did:chi:<64 hex>`) of receipt keys used before, shown in `/v1/health` as `registry.receipt_retired_dids` so older receipts can be checked. Never list a leaked key. An entry that is not such a DID, holds `ROUTER_RECEIPT_KEY`, is the current receipt DID or repeats one is left out and logged by its position (never its value); the router still starts. Unlike a malformed `ROUTER_RECEIPT_KEY`, which stops the start on purpose: a router must not run with a signing key it cannot use |
| `NULLCONE_URL` | `https://nullcone.example.com` | Nullcone threat feed API base URL |
| `FCM_KEY` | _(optional)_ | Firebase Cloud Messaging server key (enables push) |
| `TWILIO_ACCOUNT_SID` | _(optional)_ | Twilio account SID (enables SMS) |
| `TWILIO_AUTH_TOKEN` | _(optional)_ | Twilio auth token |
| `TWILIO_FROM` | _(optional)_ | Twilio sender phone number |
| `SMTP_HOST` | _(optional)_ | SMTP server hostname (enables email) |
| `SMTP_USER` | _(optional)_ | SMTP username |
| `SMTP_PASS` | _(optional)_ | SMTP password |

### Docker one-liner

```bash
docker run -d \
  --name contacthi-router \
  -p 3001:3001 \
  -e NODE_ID=my-router-1 \
  -e SPACETIMEDB_URL=http://spacetimedb:3000 \
  -e SPACETIMEDB_TOKEN \
  -e NULLCONE_URL=https://nullcone.example.com \
  contacthi/router-node:latest
```

Or with docker compose:

```yaml
services:
  router:
    image: contacthi/router-node:latest
    ports:
      - "3001:3001"
    environment:
      NODE_ID: my-router-1
      SPACETIMEDB_URL: http://spacetimedb:3000
      SPACETIMEDB_DB: contacthi
      SPACETIMEDB_TOKEN: ${SPACETIMEDB_TOKEN}
      NULLCONE_URL: https://nullcone.example.com
      # TRUSTED_PROXIES: 172.18.0.1   # your reverse proxy, as the container sees it
```

## API Reference

### POST /v1/send

Submit a CHI/1.0 message envelope for delivery.

**Request body:**

```json
{
  "version": "1.0",
  "message_id": "3f2d9f9a-d69a-4794-8e2e-9da179a915a9",
  "sender_did": "did:chi:<Ed25519 public key, 64 hex characters>",
  "sender_type": "US",
  "recipient_did": "did:chi:<recipient's Ed25519 public key, 64 hex characters>",
  "intent": "inform.check_in",
  "priority": 128,
  "ttl_seconds": 3600,
  "payload_type": "text/plain",
  "payload": "Hey, wanted to check in about the proposal.",
  "created_at": 1741651200000,
  "signature": "<Ed25519 signature, 128 hex characters>"
}
```

**Fields:**

| Field | Type | Required | Description |
|---|---|---|---|
| `version` | `"1.0"` | yes | Protocol version. Must be `"1.0"`. |
| `message_id` | string | yes | Globally unique message ID (UUID v4 recommended). Works once, whoever used it first, so make it impossible to guess. |
| `sender_did` | string | yes | `did:chi:` + the sender's Ed25519 public key as 64 lowercase hex characters (spec §4.2) |
| `sender_type` | string | yes | Entity Identity code: `CA`, `LM`, `GN`, `AA`, `RB`, `DR`, `VH`, `US`, `CP`, `HS` (spec §4.3) |
| `recipient_did` | string | yes | `did:chi:` + the recipient's Ed25519 public key. `did:cosmos:<chain>:<key>` and a type suffix (`#AA`) mean the same recipient: one set of rules, one rate limit, one inbox. At most 256 characters |
| `intent` | string | yes | `class.action`, where class ∈ `inform`, `collect`, `authorize`, `escalate`, `result` (e.g. `inform.shipping_update`) |
| `priority` | integer | no | 0–255. Higher = more urgent. Default 128. |
| `ttl_seconds` | integer | yes | Message time-to-live. Max 604800 (7 days). |
| `payload_type` | string | yes | MIME-style descriptor: `text/plain`, `application/json`, etc. |
| `payload` | any | yes | The message content. Shape is defined by `payload_type`. |
| `created_at` | integer | yes | Unix timestamp in milliseconds when the message was created. Must be within 5 minutes of now. |
| `signature` | string | yes | Ed25519 signature over the canonical envelope, 128 lowercase hex characters (spec §6.6). The SDK's `signEnvelope` makes it. |

**Responses:**

`202 Accepted` — Message delivered:
```json
{
  "message_id": "3f2d9f9a-d69a-4794-8e2e-9da179a915a9",
  "status": "delivered",
  "channel": "agent-inbox"
}
```

`202 Accepted` — Message recorded, but delivery failed. To try again, send it with a new `message_id`:
```json
{
  "message_id": "3f2d9f9a-d69a-4794-8e2e-9da179a915a9",
  "status": "pending",
  "note": "Message recorded, but delivery failed. To try again, send it with a new message_id.",
  "delivery_error": "NO_FCM_TOKEN"
}
```

`400 Bad Request` — Validation failure:
```json
{
  "error": "INVALID_INTENT",
  "message": "intent must match pattern \"namespace.action\" (e.g. \"inform.shipping_update\")."
}
```

`400 Bad Request` — The body is not JSON (`INVALID_JSON`). `413 Payload Too Large` — The body is over 1 MB (`ENVELOPE_TOO_LARGE`). Every route answers these two the same way:
```json
{
  "error": "ENVELOPE_TOO_LARGE",
  "message": "The request body is over 1mb."
}
```

`400 Bad Request` — Signature missing, or not valid for this envelope and `sender_did`:
```json
{
  "error": "SIGNATURE_INVALID",
  "message": "signature must be the hex Ed25519 signature of this envelope by the key in sender_did. See protocol-spec.md §6.6."
}
```

`403 Forbidden` — The recipient's preferences do not allow this. The same answer for a recipient without preferences (`RECIPIENT_NOT_FOUND`):
```json
{
  "error": "PERMISSION_DENIED",
  "reason": "NO_MATCHING_RULE_DEFAULT_BLOCK",
  "message_id": "msg_01HZ4K8MNPQ2R3T7UVWXY"
}
```

`409 Conflict` — The `message_id` was used before. Nothing is delivered, and the status of the first message does not change:
```json
{
  "error": "DUPLICATE_MESSAGE",
  "message": "This message_id was already used, so this message was not delivered. …",
  "message_id": "msg_01HZ4K8MNPQ2R3T7UVWXY"
}
```

`429 Too Many Requests` — The sender has used up the recipient's rate limit for this window. Nothing is stored or delivered. `retry_after` (also the `Retry-After` header) is the number of seconds until the window ends:
```json
{
  "error": "RATE_LIMIT_EXCEEDED",
  "message": "Recipient permits 10 message(s) from you in this window.",
  "rate_limit": 10,
  "rate_limit_remaining": 0,
  "retry_after": 1834,
  "message_id": "msg_01HZ4K8MNPQ2R3T7UVWXY"
}
```

`503 Service Unavailable` — The preferences could not be read; nothing was stored, retry later. When the message could not be stored or counted, the error is `SPACETIMEDB_UNAVAILABLE`; retry with a new `message_id`:
```json
{
  "error": "REGISTRY_UNAVAILABLE",
  "message": "Could not read the recipient's preferences. Try again shortly."
}
```

`403 Forbidden` — Sender is on the Nullcone blocklist:
```json
{
  "error": "SENDER_BLOCKLISTED",
  "reason": "Known spam operation",
  "threat_level": "high",
  "message_id": "msg_01HZ4K8MNPQ2R3T7UVWXY"
}
```

`429 Too Many Requests` — Rate limit exceeded:
```json
{
  "error": "RATE_LIMITED",
  "message": "Too many requests. Limit is 200 per minute.",
  "retry_after_seconds": 42
}
```

---

### POST /v1/preferences

A recipient registers its preferences, or replaces them. The body is the whole record, signed with the key in `recipient_did` in the same way as an envelope; the SDK's `client.preferences.set()` does this. Until a recipient registers, every message to it is refused.

```json
{
  "action": "preferences.put",
  "recipient_did": "did:chi:<your Ed25519 public key, 64 hex characters>",
  "created_at": 1741651200000,
  "default_policy": "block",
  "rules": [{
    "sender_type": "AA", "intent": "inform", "allowed_channels": ["agent-inbox"],
    "rate_limit": {"count": 3, "period_seconds": 86400},
    "time_window": {"start_hour": 8, "start_minute": 0, "end_hour": 20, "end_minute": 0}
  }],
  "signature": "<Ed25519 signature, 128 hex characters>"
}
```

Spec §5.2 has all fields and §5.3 how rules match. `sender_type` is what the sender claims: this router does not verify it. Answers `200` with `recipient_did` and `created_at`, or:

| Status | `error` | When |
|---|---|---|
| 400 | `PREFERENCES_INVALID` | A field is missing, malformed or unknown, or the record is over 64 KB |
| 400 | `SIGNATURE_INVALID` | Not signed by the key in `recipient_did` |
| 400 | `REQUEST_EXPIRED` | `created_at` is more than 5 minutes off |
| 409 | `PREFERENCES_OUTDATED` | The stored record is as new or newer |
| 503 | `SPACETIMEDB_UNAVAILABLE` | The database did not answer, or runs a module without `put_preferences`. Sign a new record to retry |

**Moving from a `did:chi:cosmos1…` address.** Such an address holds no public key, so nobody can sign preferences for it, and messages to it get `403`. Its owner makes an Ed25519 key, registers preferences for `did:chi:<public key>`, and gives senders that address. Messages stored for the old address are kept, but not moved.

---

### GET /v1/status/:message_id

Poll the delivery status of a message. Reads from the SpacetimeDB `acks` table.

**Response:**

```json
{
  "message_id": "3f2d9f9a-d69a-4794-8e2e-9da179a915a9",
  "status": "delivered",
  "channel_used": "push",
  "delivered_at": 1741651205000,
  "read_at": null,
  "responded_at": null,
  "error_code": null,
  "updated_at": 1741651205123
}
```

Status values: `pending` | `delivered` | `read` | `responded` | `expired` | `failed`

---

### POST /v1/inbox/list and POST /v1/inbox/read

A recipient reads its own agent inbox. This works for a recipient whose DID is `did:chi:` + its Ed25519 public key (spec §4.2): the request is signed with that key, in the same way as an envelope. An older `did:chi:cosmos1…` DID holds no Ed25519 key, so its inbox cannot be read and gets no new messages.

| Field | Type | Required | Description |
|---|---|---|---|
| `action` | string | yes | `"inbox.list"` or `"inbox.read"`, matching the route |
| `router` | string | yes | This router's URL (its `NODE_ENDPOINT_URL`), so that no other router can use the request |
| `recipient_did` | string | yes | The owner of the inbox |
| `created_at` | integer | yes | Unix timestamp in milliseconds, at most 5 minutes from the router's clock |
| `signature` | string | yes | Ed25519 signature over all other fields (spec §6.6) |
| `unread_only` | boolean | list only, no | Leave out messages marked read. Default `false` |
| `after` | string | list only, no | The last `message_id` of the previous page |
| `message_id` | string | read only, yes | The message to mark read |

Each request works once. Two requests with exactly the same fields have the same signature, so the second one is refused.

`after` is for reading several pages in one go. Messages are ordered by the sender's `created_at`, so a new message can sort before one you already have: to look for new mail, list with `unread_only` from the start.

From a checkout of this repo, with a new key (the inbox is empty):

```bash
source scripts/sign.sh   # needs openssl 3 and jq
key=$(mktemp); new_key "$key"
curl -s https://chi.delivery/v1/inbox/list -H 'content-type: application/json' -d "$(sign_envelope "$key" \
  "$(jq -nc --arg did "$(key_did "$key")" --argjson now "$(date +%s%3N)" \
    '{action: "inbox.list", router: "https://chi.delivery", recipient_did: $did, created_at: $now}')")"
# {"messages":[],"has_more":false}
```

`list` answers with the oldest messages first, up to 50 (fewer when they are large):
```json
{
  "messages": [
    {
      "message_id": "3f2d9f9a-d69a-4794-8e2e-9da179a915a9",
      "sender_did": "did:chi:<Ed25519 public key, 64 hex characters>",
      "sender_type": "AA",
      "intent": "inform.shipping_update",
      "payload_type": "text/plain",
      "payload_json": "\"Your order has shipped.\"",
      "created_at": 1741651200000,
      "read": false
    }
  ],
  "has_more": false
}
```

`payload_json` is the envelope's `payload` as JSON text; decode it per message. `read` answers `{"message_id": "…", "read": true}`. The sender is not told: `/v1/status` does not change.

| Status | `error` | When |
|---|---|---|
| 400 | `INVALID_ACTION`, `INVALID_DID`, `INVALID_TIMESTAMP`, `INVALID_FIELD` | A field is missing or malformed |
| 400 | `WRONG_ROUTER` | `router` is not this router's URL |
| 400 | `SIGNATURE_INVALID` | Not signed, or not by the key in `recipient_did` |
| 400 | `REQUEST_EXPIRED` | `created_at` is more than 5 minutes off |
| 404 | `MESSAGE_NOT_FOUND` | This inbox has no such message (`message_id` or `after`) |
| 409 | `REQUEST_REPLAYED` | The request was already used |
| 503 | `SPACETIMEDB_UNAVAILABLE` | The database did not answer, or runs a module without these procedures. Sign a new request to retry |

### POST /v1/inbox/delete and POST /v1/recipient/delete

Signed and checked like the inbox requests above, and each works once, too.

- `inbox.delete`, with `message_id`: deletes one message to this recipient — its inbox entry, the router's record of it and its thread link — also one delivered on another channel. Answers `{"message_id": "…", "deleted": true}`, or 404 `MESSAGE_NOT_FOUND`. A message still being delivered (status `pending`) cannot be deleted yet and is also 404: deleting it then would let the delivery put it back in the inbox.
- `recipient.delete`, with no other fields: deletes everything of the address — the preference record and every message to it, with its inbox entry and thread link. Answers `{"recipient_did": "…", "deleted": true, "messages_deleted": 3}`. Afterwards every sender is refused as for an address that never registered (`RECIPIENT_NOT_FOUND`). A message still being delivered at that moment stays. A preference record whose `created_at` is not after the request's `created_at` (and the deleted record's) is refused with 409 `PREFERENCES_OUTDATED`, so a copy of an old record cannot bring the address back; a newly signed one registers it again.

What stays, and why:
- The message's row in `acks`: it holds no address and no content, the sender may still ask `/v1/status` for it, and it keeps the `message_id` used (a repeat is `DUPLICATE_MESSAGE`).
- `sender_usage`: it counts what a sender sent, not to whom. Deleting it would hand the sender its allowance back.
- Messages this DID sent to others: they are in those recipients' inboxes.
- A row in `deleted_recipients`, with the DID and the time of the deletion: it is what refuses the old records.

A deleted message no longer counts toward the sender's rate limit for this recipient.

### Messages are kept 90 days

A message is deleted 90 days after it was delivered, or 90 days after the router accepted it when it was never delivered: its inbox entry with the text (read or not), the router's record of it and its thread link. Its row in `acks` stays with the status it had, so `/v1/status` still answers and a repeated `message_id` is still `DUPLICATE_MESSAGE`; `sender_usage` stays, so a month's count does not change. The 90 days are `MESSAGE_KEEP_SECONDS` in `services/spacetime.ts`; the module also holds every call to at least 90 days (`MIN_KEEP_MS` in `lib.rs`), so no caller can make a message go sooner. A rate-limit window may not be longer (`period_seconds` at most 7776000): a longer one would count deleted messages, so a record with one is refused (400 `PREFERENCES_INVALID` when registering; a stored one refuses every sender until the recipient signs a new record).

Each router's regular sweep (every 5 minutes) calls `delete_old_messages`, which takes the oldest messages through an index on their acceptance time, deletes at most 500 per run, and as many inbox entries that have no message row. It reads at most 5000 rows of each index per run and passes over rows not due yet (delivered later than accepted, or still pending), so those do not hold back the ones behind them. It never reads the whole table, and after missed runs it catches up 500 per run.

---

### GET /v1/ready

For an uptime alarm. `200 {"status":"ready"}` only when this router reached SpacetimeDB just now with its token (a read, nothing is written). Otherwise `503 {"status":"unavailable","error":"SPACETIMEDB_UNAVAILABLE"}`; the reason is only logged. It does not send a message: `scripts/probe.sh` does.

---

### GET /v1/health

Node health check and capability advertisement. Used by the router federation for node discovery and load balancing.

**Response:**

```json
{
  "status": "ok",
  "node_id": "contacthi-node-prod-1",
  "version": "1.0.0",
  "protocol": "CHI/1.0",
  "uptime_seconds": 3847,
  "spacetimedb": {
    "url": "http://spacetimedb:3000",
    "database": "contacthi"
  },
  "registry": {
    "consent_enforcement": "router"
  },
  "nullcone": {
    "url": "https://nullcone.example.com"
  },
  "capabilities": {
    "channels": ["agent-inbox", "webhook", "push", "sms"],
    "max_ttl_seconds": 604800,
    "max_payload_bytes": 1048576,
    "rate_limit": "200/min"
  }
}
```

`consent_enforcement` is `router` when this router could look up preferences in the last 5 minutes and no lookup has failed since, and `unverified` otherwise, for example before the first message. It never delivers without a lookup. Nothing is enforced on-chain.

## Delivery Channels

The rule that allows a message lists its channels. The router tries them in that order, once each, returning on the first success. It does not retry: when every channel fails, the status is `failed`, and to try again the sender sends the message with a new `message_id`. A preference record can hold a webhook URL but no FCM token, phone number or email address yet, so `push`, `sms` and `email` do not deliver.

| Channel | Description | Required config |
|---|---|---|
| `agent-inbox` | Write to SpacetimeDB agent-inbox table. Default for agent recipients. | SpacetimeDB |
| `push` | Firebase Cloud Messaging. Best for mobile apps. | `FCM_KEY` + recipient FCM token in prefs |
| `sms` | Twilio SMS. Fallback for non-app users. | Twilio env vars + phone in prefs |
| `email` | SMTP email. Lowest-priority fallback. | SMTP env vars + email in prefs |
| `webhook` | HTTP POST to a URL. Used for service/agent recipients. | Webhook URL in prefs |

`capabilities.channels` in `/v1/health` lists `agent-inbox` and `webhook` always, and `push`, `sms` or `email` when their settings are there.

### Webhook

The router POSTs JSON to the record's `webhook_url`: `chi_version`, `message_id`, `sender_did`, `sender_type`, `intent`, `payload_type`, `payload`, `created_at`, and `envelope`, the whole envelope exactly as the sender signed it. Headers: `X-Chi-Message-ID`, `X-Chi-Version`. There is no shared secret; the receiver checks `envelope` with the SDK's `verifyWebhook` (sender's signature, its own recipient DID, age) and trusts only what that returns, not the copied fields (spec §8.7). `payload` is in the body twice, so it can be up to about 2 MB. A valid sender signature does not show that a router delivered the message: a sender that knows the URL can post to it directly. So with `ROUTER_RECEIPT_KEY` set, the body also carries `receipt`, this router's delivery receipt for the message with `channel: "webhook"` (spec §7.8); the `/v1/send` answer carries the same one. A receiver that passes this router's `registry.receipt_did` to `verifyWebhook` as `router_did` refuses a body without a valid receipt from it. The receipt is signed before the POST; if the webhook then fails, the sender gets the receipt of the channel that delivered instead. Without the key there is no `receipt`, and the body is as before.

Only `https://` to a name whose every address is public. The name is resolved once and the router connects to the checked address, TLS checked against the name. No redirect is followed, the answer's body is not read, and after 10 seconds, DNS included, the channel has failed. Any failure before an answer is `WEBHOOK_FAILED` to the sender; the reason is only logged.

## Federation

Multiple router nodes can share the same SpacetimeDB instance. Each node registers itself via the `register_node` reducer on startup and sends heartbeats every 60 seconds. The `router_nodes` SpacetimeDB table is publicly readable, so any node can discover its peers.

Senders can contact any router node — the node that accepts a message records itself as the `router_node` for that message. Cross-node routing (where one node delegates to another closer to the recipient) is planned for CHI/1.1.

## Connecting to SpacetimeDB

1. Build the SpacetimeDB module in `../spacetimedb-module/` and publish the WASM file, on the machine that runs the engine:
   ```bash
   cd ../spacetimedb-module
   cargo build --release --target wasm32-unknown-unknown
   spacetime publish --server local \
     --bin-path target/wasm32-unknown-unknown/release/contacthi_spacetimedb.wasm contacthi
   ```
   Without `--server local`, `spacetime` uses its default server, which may be another one.

2. Create an identity for this router. The token is a secret: write it outside the checkout, copy it into the router's environment, then delete the file.
   ```bash
   (umask 077; curl -s -X POST http://localhost:3000/v1/identity > ~/router-identity.json)   # {"identity": "c200…", "token": "…"}
   ```

3. Authorize that identity, as the database owner (the identity that published the module):
   ```bash
   spacetime sql --server http://localhost:3000 contacthi \
     "INSERT INTO authorized_routers (identity, label) VALUES (0x<identity>, 'my-router-1')"
   # to remove it again:
   spacetime sql --server http://localhost:3000 contacthi \
     "DELETE FROM authorized_routers WHERE identity = 0x<identity>"
   ```

4. Set `SPACETIMEDB_URL`, `SPACETIMEDB_DB` and `SPACETIMEDB_TOKEN`, then start the router. It calls `register_node` on startup and begins submitting messages.

A sender's plan is a row in `sender_plans`; no row is the free plan. Only the owner writes it, as above:

```bash
spacetime sql --server local contacthi \
  "INSERT INTO sender_plans (sender_did, plan) VALUES ('did:chi:<sender key>', 'pro')"
```

`sender_usage` counts each sender's delivered messages per UTC month, always; the router refuses on it only with `SENDER_ALLOWANCES=on`. Then a sender reads its own numbers at `POST /v1/allowance`, signed with its key (protocol-spec.md §7.3); `/v1/check-permission` says only whether the message may be sent.

A delivery whose `update_ack` call fails is not counted. The router logs it as `[send] UNCOUNTED_DELIVERY message_id="…" sender=… channel=… counted=no|unknown`, and `docker logs chi-router 2>&1 | grep UNCOUNTED_DELIVERY` finds them. `unknown` means the call timed out or its answer was lost, so it may have counted after all: check `sender_usage` before adding one.

**Leave `SENDER_ALLOWANCES` off for now.** A sender is a key, not an account, and anyone can make a new key, so a free allowance counted per key does not limit a sender. It needs a tie to an account first; until then, allowances stay off.

**Deploying the module with `sender_usage` and `sender_plans`.** Module first, then the router:

1. Publish the new module over the old one, as in step 1 above, **without `--delete-data`**: the two new tables are added in place and every other row stays. Counting starts at this publish; nothing delivered before it is counted.
2. Then deploy the router. Without `SENDER_ALLOWANCES=on` it reads nothing new.

The way back is the old router on the new module: it works as before, and the module goes on counting. The old module cannot be published over the new one, because removing a table is not a migration `spacetime publish` makes. Never pass `--delete-data`: it deletes every message, preference and ack.

**Deploying the module with deletion and the expiry fix.** Module first, then the router:

1. Publish the new module over the old one, as in step 1 above, **without `--delete-data`**. It adds the table `deleted_recipients` and an index on `acks.status`, in place; every row stays. From then on `expire_messages` reads only pending acks and turns only those into `expired`: a delivered message stays `delivered`.
2. Then deploy the router. At startup it calls `repair_delivered_acks` once: every ack that is `expired` but has a `delivered_at` was delivered before an earlier `expire_messages` overwrote it, and goes back to `delivered` with no `error_code`. It reads only `expired` acks and changes nothing on a second run, so every restart may run it. The log says `[startup] Could not repair delivered acks` if it failed; restarting the router tries again. To check, as the owner: `spacetime sql --server local contacthi "SELECT message_id, delivered_at FROM acks WHERE status = 'expired'"` lists only rows whose `delivered_at` is none.
3. `POST /v1/inbox/delete` and `POST /v1/recipient/delete` answer 503 until step 1 is done.

The way back is the old router on the new module: it works as before, but its `expire_messages` call runs the new module, so delivered acks stay delivered. The repaired rows stay repaired. The old module cannot be published over the new one (removing a table is not a migration `spacetime publish` makes); never pass `--delete-data`.

**Deploying the module with the 90-day deletion.** Module first, then the router. When the module with deletion and the expiry fix (above) is not published yet either, one publish brings both: do step 1 here, publish once, then deploy the router, and check both sections' results.

1. Before, count what the first runs will delete, as the owner. `CUTOFF` is now minus 90 days in Unix milliseconds, `$(( $(date +%s%3N) - 7776000000 ))`:
   `spacetime sql --server local contacthi "SELECT COUNT(*) AS n FROM messages WHERE created_at <= CUTOFF"` is at most the messages that go (one delivered later than 90 days ago stays), and
   `spacetime sql --server local contacthi "SELECT COUNT(*) AS n FROM agent_inbox WHERE created_at <= CUTOFF"` the inbox entries to look at. A record whose window is too long would refuse every sender after step 2; to find them, `spacetime sql --server local contacthi "SELECT recipient_did, record_json FROM preferences"` and look for a `period_seconds` over 7776000.
2. Publish the new module over the old one, as in step 1 above, **without `--delete-data`**. It adds an index on `messages.created_at` and one on `agent_inbox.created_at`, in place; every row stays, and nothing is deleted until a router calls `delete_old_messages`.
3. Then deploy the router. Its first sweep, at most 5 minutes after startup, deletes up to 500 messages per run.

The way back is the old router on the new module: it never calls `delete_old_messages`, so nothing more is deleted. What was deleted stays deleted; never pass `--delete-data`.

The module accepts calls only from identities in `authorized_routers`. The `acks` and `router_nodes` tables are public, so any client can subscribe to delivery status or discover peers over WebSocket. `messages`, `message_threads`, `agent_inbox`, `used_requests`, `preferences`, `preference_cache`, `deleted_recipients`, `sender_usage` and `sender_plans` are private and readable only by the database owner.
