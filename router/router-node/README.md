# ContactHI Router Node

The reference implementation of a CHI/1.0 router node. A router node is the infrastructure layer of the ContactHI protocol — it accepts message envelopes from senders, validates them against on-chain recipient preferences, checks the Nullcone threat feed, delivers to the recipient's preferred channel, and writes delivery acknowledgements to a shared SpacetimeDB instance.

## What a Router Node Does

```
Sender → [POST /v1/send] → Router Node
                              │
                              ├── 1. Validate envelope (structure, TTL, version, sender signature)
                              ├── 2. Check CosmWasm preference registry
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
| `COSMOS_RPC` | `https://rpc.cosmos.directory/cosmoshub` | CosmWasm RPC endpoint |
| `REGISTRY_CONTRACT` | _(required)_ | Bech32 address of the preference registry contract |
| `SPACETIMEDB_URL` | `http://localhost:3000` | SpacetimeDB server URL |
| `SPACETIMEDB_DB` | `contacthi` | SpacetimeDB database name |
| `SPACETIMEDB_TOKEN` | _(required)_ | This router's SpacetimeDB identity token — see [Connecting to SpacetimeDB](#connecting-to-spacetimedb) |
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
  -e REGISTRY_CONTRACT=cosmos1abc...xyz \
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
      REGISTRY_CONTRACT: cosmos1abc...xyz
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
  "recipient_did": "did:chi:cosmoshub-4:cosmos1recipientaddress",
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
| `recipient_did` | string | yes | DID of the recipient, at most 256 characters |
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

`400 Bad Request` — Signature missing, or not valid for this envelope and `sender_did`:
```json
{
  "error": "SIGNATURE_INVALID",
  "message": "signature must be the hex Ed25519 signature of this envelope by the key in sender_did. See protocol-spec.md §6.6."
}
```

`403 Forbidden` — Permission denied by recipient's on-chain preferences:
```json
{
  "error": "PERMISSION_DENIED",
  "reason": "DEFAULT_BLOCK",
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

`503 Service Unavailable` — No decision from the preference registry; nothing was stored, retry later:
```json
{
  "error": "REGISTRY_UNAVAILABLE",
  "message": "Could not query preference registry. Try again shortly."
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

A recipient reads its own agent inbox. This works for a recipient whose DID is `did:chi:` + its Ed25519 public key (spec §4.2): the request is signed with that key, in the same way as an envelope. An account-address DID (`did:chi:cosmos1…`) holds no Ed25519 key, so its inbox cannot be read here.

With a registry configured, `/v1/send` accepts only account-address recipients, so until those can prove ownership too, the inbox is useful only on a node without a registry.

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
    "cosmos_rpc": "https://rpc.cosmos.directory/cosmoshub",
    "contract": "cosmos1abc...xyz",
    "consent_enforcement": "on-chain"
  },
  "nullcone": {
    "url": "https://nullcone.example.com"
  },
  "capabilities": {
    "channels": ["agent-inbox", "push", "sms"],
    "max_ttl_seconds": 604800,
    "max_payload_bytes": 1048576,
    "rate_limit": "200/min"
  }
}
```

`consent_enforcement` is `on-chain` when the registry answered a permission query in the last 5 minutes and none has failed since, `unverified` otherwise, and `none` when the node runs without a registry (`CHI_ALLOW_NO_REGISTRY=true`).

## Delivery Channels

A recipient's on-chain preference record specifies which channels are allowed and provides the necessary endpoint data (FCM token, phone number, etc.). The router tries channels in the order specified by the preference record, returning on the first success.

| Channel | Description | Required config |
|---|---|---|
| `agent-inbox` | Write to SpacetimeDB agent-inbox table. Default for agent recipients. | SpacetimeDB |
| `push` | Firebase Cloud Messaging. Best for mobile apps. | `FCM_KEY` + recipient FCM token in prefs |
| `sms` | Twilio SMS. Fallback for non-app users. | Twilio env vars + phone in prefs |
| `email` | SMTP email. Lowest-priority fallback. | SMTP env vars + email in prefs |
| `webhook` | HTTP POST to a URL. Used for service/agent recipients. | Webhook URL in prefs |

## Federation

Multiple router nodes can share the same SpacetimeDB instance. Each node registers itself via the `register_node` reducer on startup and sends heartbeats every 60 seconds. The `router_nodes` SpacetimeDB table is publicly readable, so any node can discover its peers.

Senders can contact any router node — the node that accepts a message records itself as the `router_node` for that message. Cross-node routing (where one node delegates to another closer to the recipient) is planned for CHI/1.1.

## Connecting to SpacetimeDB

1. Deploy the SpacetimeDB module from `../spacetimedb-module/`:
   ```bash
   spacetime publish contacthi --server http://localhost:3000 ./spacetimedb-module
   ```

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

The module accepts calls only from identities in `authorized_routers`. The `acks` and `router_nodes` tables are public, so any client can subscribe to delivery status or discover peers over WebSocket. `messages`, `message_threads`, `agent_inbox`, `used_requests` and `preference_cache` are private and readable only by the database owner.
