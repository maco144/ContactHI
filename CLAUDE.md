# CLAUDE.md — ContactHI

## Project Overview

ContactHI implements **CHI/1.0**, a consent-first agent-to-human communication protocol. Humans register on-chain preferences (CosmWasm) before agents can contact them. Router nodes enforce these preferences and route messages via pluggable delivery channels.

Read `PROJECT_INDEX.md` for a full map of the codebase before starting work.

---

## Repository Layout

| Directory | Language | Purpose |
|-----------|----------|---------|
| `contracts/` | Rust (CosmWasm) | On-chain preference registry |
| `router/router-node/` | TypeScript/Express | Reference router node |
| `router/spacetimedb-module/` | Rust (SpacetimeDB) | Real-time message/ack storage |
| `sdk/` | TypeScript | `@contacthi/sdk` client library |
| `extension/` | TypeScript (MV3) | "ContactHI Shield" browser extension |
| `web/chi-codes/` | HTML/CSS | Developer landing page |
| `web/chi-contact/` | HTML/CSS | User preference registration UI |
| `protocol-spec.md` | Markdown | Authoritative CHI/1.0 wire spec |

---

## Build & Run Commands

### Smart Contract (Rust/CosmWasm)
```bash
cd contracts
cargo build
cargo test
# Compile to WASM for deployment
RUSTFLAGS='-C link-arg=-s' cargo build --release --target wasm32-unknown-unknown
```

### Router Node (TypeScript)
```bash
cd router/router-node
npm install
npm run build          # tsc compile to dist/
npm start              # node dist/index.js
npm run dev            # ts-node src/index.ts (if configured)
npm test               # node:test, no network needed (installs sdk/ if needed)

# Docker
docker build -t chi-router .
docker run -p 3001:3001 -e REGISTRY_CONTRACT=cosmos1... chi-router
```

### SpacetimeDB Module (Rust)
```bash
cd router/spacetimedb-module
cargo build --release --target wasm32-unknown-unknown

# Publish to the engine on rising (must run ON the box — :3000 is localhost-only)
scp target/wasm32-unknown-unknown/release/contacthi_spacetimedb.wasm rising:/tmp/contacthi.wasm
ssh rising 'spacetime publish --server local --bin-path /tmp/contacthi.wasm contacthi'
```
⚠️ `spacetime`'s `default_server` is `maincloud` — omitting `--server local` resolves to
`maincloud.spacetimedb.com` and returns 401.

### Extension (TypeScript/MV3)
```bash
cd extension
npm install
npm run build          # esbuild → dist/
npm run watch
npm run typecheck
```

### SDK (TypeScript)
```bash
cd sdk
npm install
npm run build          # tsc compile to dist/
npm test               # jest
npm run lint           # eslint
```

---

## Key Design Decisions

### Consent-First by Default
- Contract defaults to `Block` policy — senders must be explicitly allowed
- No admin can override individual user preferences
- All write operations are owner-only on-chain

🔴 **No registry contract has been deployed yet.** Every `cosmos1…` in this repo, the
README and `protocol-spec.md` is a placeholder. With `REGISTRY_CONTRACT` unset there are
no declared rules to read, so `checkPermission()` returns
`{granted: true, reason: 'NO_REGISTRY_CONFIGURED'}` for everything — the node serves, but
it is **not** consent-first. That posture must now be chosen explicitly:
`assertConsentPosture()` in `index.ts` exits 1 unless `CHI_ALLOW_NO_REGISTRY=true`, and
when it is set the node logs every ungoverned grant, restricts delivery to `agent-inbox`,
and reports `registry.consent_enforcement: "none"` on `/v1/health`. **Deploying a real
contract is the open item.**

### Rule Matching Priority (contracts/src/contract.rs)
1. Exact `sender_type` + exact `intent`
2. Exact `sender_type` + `Any` intent
3. `Any` sender_type + exact `intent`
4. `Any` sender_type + `Any` intent
5. → default_policy (Block or Allow)

### Envelope Signing (sdk/src/envelope.ts)
- Ed25519 via `@noble/ed25519`
- Canonical JSON: keys sorted alphabetically at all nesting levels, `signature` field omitted before signing
- `sender_did` is `did:chi:<Ed25519 public key, 64 lowercase hex>`: the key is in the DID, so
  there is no lookup. A new key is a new identity. Recipient DIDs keep their format
- Mandatory: the SDK does not send unsigned; the router answers 400 `SIGNATURE_INVALID`
- The router verifies in `middleware/verifySender.ts`. Its `canonicalize` and the SDK's must
  produce the same bytes; the router tests run the SDK against the route to check that

### SpacetimeDB as Shared State
- All router nodes are stateless — shared state lives in SpacetimeDB
- Every reducer and procedure accepts only identities listed in `authorized_routers`; the
  router sends its token (`SPACETIMEDB_TOKEN`) on every request
- `acks` and `router_nodes` are public (delivery tracking, peer discovery). `messages`,
  `message_threads`, `agent_inbox`, `used_requests`, `preference_cache` and `authorized_routers` are private:
  over SQL only the database owner can read them
- The owner adds and removes routers with `spacetime sql` — steps in
  `router/router-node/README.md`. There is no reducer for it: a module cannot look up its
  owner, and `init` does not run when an existing database is updated
- Nodes heartbeat every 60s; stale after 5min
- Tables: `messages`, `message_threads`, `acks`, `preference_cache`, `router_nodes`, `agent_inbox`,
  `used_requests`, `authorized_routers`

**Engine and ABI (learned the hard way, 2026-09-01):**
- `Cargo.toml` pins `spacetimedb = "=2.0.4"` to match the engine byte for byte. `"2.0"`
  resolves to 2.9.x — it compiles, and it is a different module ABI.
- The HTTP API is versioned: `/v1/database/{db}/call/{reducer}` and
  `/v1/database/{db}/sql`. The unversioned `/database/…` paths are pre-2.x and 404.
- The SQL endpoint takes the **raw SQL string** as the body (not `{"query": …}`) and
  returns `[{schema, rows}]` with **positional** rows.
- `Option<T>` is a sum type in both directions. Encode arguments as `{"some": v}` /
  `{"none": []}` — a bare value or a bare `null` is rejected with HTTP 400. Decode SQL
  results from the positional form `[0, v]` (some) / `[1, []]` (none). See `option()` and
  `unwrapOption()` in `services/spacetime.ts`.
- Reducers take scalar args, so the router sends a flat positional array. **Argument order
  in `spacetime.ts` must match the reducer signature in `lib.rs`** — nothing checks this
  for you.
- A reducer that returns `Err` answers HTTP 530. A procedure's `Err` is an ordinary value:
  HTTP 200 with `[1, "reason"]`, against `[0, value]` for `Ok`.
- Making a table private, adding a table and adding an index all migrate in place on
  `spacetime publish` and keep the rows. Never pass `--delete-data`.

### Rate Limits: Declared On-Chain, Enforced by the Router
The registry stores `PreferenceRule.rate_limit` — that is the human's consent
record. It cannot enforce it: enforcement needs a count of delivered messages,
and the chain never sees a delivery. Putting one there means a transaction per
message, gas and a funded key in the hot path, and a limiter that fails when the
chain is slow.

`check_permission` therefore returns the matched rule's **policy**, and
`services/rateLimit.ts` counts against the SpacetimeDB `messages` table, which
the router already writes (through the `count_messages_since` procedure, since the
table is private). `/v1/send` and `/v1/check-permission` share one code
path (`checkPermissionWithRateLimit`) so they cannot drift into disagreeing. The
check runs **before** the message is recorded, so a refusal does not consume the
sender's own allowance. It counts by the time the router accepted the message, never by the
sender's `created_at`. It **fails open** when SpacetimeDB is unreachable — a
storage outage must not silently become a total delivery block.

`client.checkPermission()` forks on config: with `cosmos_rpc` **and**
`registry_address` set it queries the chain directly, otherwise it asks the router.
Only the router counts deliveries, so `rate_limit_remaining` comes back on
router-answered checks and is absent from chain-answered ones — the chain reports
the declared policy in `rate_limit` and nothing more.

🔴 Until 2026-09-02 the contract had a `RATE_COUNTS` map that no execute path
ever wrote. The ceiling was unreachable, so every configured limit passed
everything. `increment_rate_count` even documented itself as "called from
execute handlers" and was called by nothing.

### Delivery Channel Ordering
Router tries channels in the order declared in the recipient's preference rules. First success wins. `agent_inbox` (SpacetimeDB write) is the default fallback.

---

## API Endpoints (Router Node)

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/v1/send` | Submit CHI envelope |
| `POST` | `/v1/check-permission` | Dry-run the consent + rate-limit decision |
| `GET` | `/v1/status/:message_id` | Poll delivery status |
| `POST` | `/v1/inbox/list` | A recipient lists its own agent inbox (signed) |
| `POST` | `/v1/inbox/read` | A recipient marks one message read (signed) |
| `GET` | `/v1/health` | Node health + capabilities |
| `GET` | `/` | Root info page |

`/v1/check-permission` takes `{sender_did, sender_type, recipient_did, intent}` and
answers `{allowed, allowed_channels, reason, rate_limit?, rate_limit_remaining?}`. A
sender at its ceiling comes back `allowed: false` with `reason:
'RATE_LIMIT_EXCEEDED'` — saying otherwise here only to refuse at `/v1/send` is the
worse answer.

`/v1/inbox/*` (`routes/inbox.ts`) takes requests signed by the key in `recipient_did`, with an
`action`, the `router` it is meant for (`NODE_ENDPOINT_URL`) and a `created_at` within 5 minutes. Each works once: the module keeps used signatures
in `used_requests`, because routers are stateless. Only `did:chi:<public key>` recipients can
read; a `did:chi:cosmos1…` recipient holds no Ed25519 key.

With a registry configured, `/v1/send` and `/v1/check-permission` **fail closed**: no usable answer within 8s
(unreachable RPC, nonexistent contract, unexpected response) is 503 `REGISTRY_UNAVAILABLE`
and nothing is stored. A recipient that is not an account address on the registry's chain is
denied with `INVALID_RECIPIENT`. `/v1/health` reports `registry.consent_enforcement` as
`on-chain` only if the latest permission query succeeded within 5 minutes, else `unverified`
(`none` without a registry).

Answers are cached for 5 minutes in a `TtlCache` (`services/ttlCache.ts`), which holds a fixed
number of entries and drops the oldest first. A missing entry means asking the registry again,
never a grant.

⚠️ The SDK has called this endpoint since it was written; the router did not serve it
until 2026-09-02, so every `client.checkPermission()` aimed at a router 404'd.

---

## Envelope Validation Rules (router/router-node/src/middleware/validate.ts)

- `version` must be `"1.0"`
- `message_id`, `sender_did`, `recipient_did`, `intent`, `payload`, `payload_type`, `created_at`, `ttl_seconds`, `signature` — all required
- `sender_did` must be `did:chi:<64 lowercase hex>`; `recipient_did` must start with `"did:"`
  and have at most 256 characters (`/v1/check-permission` applies the same limit)
- `sender_type` ∈ Entity Identity codes `{CA, LM, GN, AA, RB, DR, VH, US, CP, HS}` — the on-chain vocabulary (spec §4.3)
- `intent` format: `^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$`, and the namespace MUST be a registry Intent class (`inform|collect|authorize|escalate|result`) — an intent that cannot match a rule is rejected rather than silently dropped
- `ttl_seconds`: 1–604800 (7 days)
- `priority`: 0–255
- Reject if message already expired or `created_at` is more than 5 minutes from now, either way

A `message_id` works once: `submit_message` answers `Err` for a repeated one, and the router
returns 409 `DUPLICATE_MESSAGE` without delivering or touching the first ack.

---

## Environment Variables (Router Node)

| Var | Default | Notes |
|-----|---------|-------|
| `PORT` | `3001` | |
| `NODE_ID` | `contacthi-node-local` | Must be unique in federation |
| `REGISTRY_CONTRACT` | — | **Required** — CosmWasm bech32 address. None deployed yet |
| `CHI_ALLOW_NO_REGISTRY` | `false` | `true` to run unenforced on purpose; without it the node refuses to start when `REGISTRY_CONTRACT` is empty |
| `NODE_ENDPOINT_URL` | `http://localhost:$PORT` | Advertised in `router_nodes`; inbox requests must name it, so set the public URL |
| `TRUSTED_PROXIES` | `loopback` | Proxies whose `X-Forwarded-For` is believed by the per-IP limit (addresses or CIDR, comma-separated) |
| `COSMOS_RPC` | `https://rpc.cosmos.directory/cosmoshub` | |
| `SPACETIMEDB_URL` | `http://localhost:3000` | |
| `SPACETIMEDB_DB` | `contacthi` | |
| `SPACETIMEDB_TOKEN` | — | **Required** — this router's identity token; the identity must be in `authorized_routers` |
| `NULLCONE_URL` | `https://nullcone.example.com` | Fails open if unavailable |
| `FCM_KEY` | — | Firebase push (optional) |
| `TWILIO_ACCOUNT_SID/AUTH_TOKEN/FROM` | — | SMS (optional) |
| `SMTP_HOST/USER/PASS` | — | Email (optional) |

---

## SDK Usage Pattern

```typescript
import { ChiClient, didFromPrivateKey } from '@contacthi/sdk'

const private_key = process.env.CHI_PRIVATE_KEY!
const client = new ChiClient({
  router_url: 'https://router.chi.network',
  sender_did: await didFromPrivateKey(private_key),
  sender_type: 'AA',
  private_key,
})

// Always check permission before sending
const perm = await client.checkPermission({
  recipient: 'did:chi:cosmos1recipient...',
  intent: 'inform.shipping_update',
})
if (!perm.allowed) return

const { message_id } = await client.send({
  to: 'did:chi:cosmos1recipient...',
  intent: 'inform.shipping_update',
  content: 'Your order has shipped.',
  ttl: 86400,
})

const ack = await client.waitForAck(message_id, 60000)
```

---

## Protocol Version

Current: **CHI/1.0 Draft** (wire format settled 2026-09-02)

Planned CHI/1.1 changes: removal of the deprecated `Reach*` SDK aliases.

⚠️ **The envelope is flat and the vocabulary is the contract's.** Until 2026-09-02 the
SDK emitted a nested envelope (`sender.did`, `chi`, `ttl`) with `INFORM`-style intents
while the router expected flat fields with `human|agent|service` — no envelope the SDK
produced could be accepted by any router. Field layout follows the router (it maps 1:1
onto storage with no reshaping); vocabulary follows `contracts/src/state.rs`, because the
registry decides consent and its serialization freezes on first instantiation.

The canonical spec lives in `protocol-spec.md`. When in doubt about wire format, error codes, or semantics — that document is authoritative.

---

## Deployment (rising)

`chi.delivery` (:8016), `chi.codes` and `chi.contact` all run on **rising**
(`45.77.104.159`). The router is the `chi-router` container on the host network;
compose + env live at `/opt/services/contacthi/router/`. Build source on the box is
`~/ContactHI-build/router-node` (rsynced — the durable fix is cloning this repo there).
Rollback image: `chi-router:pre-20260901`.

```bash
rsync -az --exclude node_modules --exclude dist router/router-node/ rising:~/ContactHI-build/router-node/
ssh rising 'cd ~/ContactHI-build/router-node && docker build -t chi-router:latest .'
ssh rising 'cd /opt/services/contacthi/router && sudo docker compose -f docker-compose.prod.yml up -d --force-recreate'
```

The router needs `SPACETIMEDB_TOKEN` in that env or it exits at startup, and its identity must
be in `authorized_routers` (steps in `router/router-node/README.md`). When a change touches
both sides, deploy the router first, then publish the module. Images built before
`SPACETIMEDB_TOKEN` existed, `pre-20260901` included, cannot write to the current module.

⚠️ **A 200 from `/v1/health` does not mean the router works.** It reports process liveness
only and queries neither SpacetimeDB nor the registry. Between 2026-03-13 and 2026-09-01 it
returned `"status":"ok"` while every write 404'd. Smoke-test the real path instead:
`POST /v1/send` → expect `202 delivered` → `GET /v1/status/{id}` → expect `delivered` with
a non-null `channel_used`. `scripts/diagnose.sh` does exactly that through the public URL,
plus container state, SpacetimeDB heartbeat age, advertised endpoint and 24h log errors.
Exit 1 on any FAIL. `created_at` is Unix **milliseconds** — an ISO string is a 400.

---

## Testing Philosophy

- SDK tests live in `sdk/tests/` and use Jest + ts-jest (108 tests)
- Contract tests live in `contracts/src/tests.rs`, run with `cargo test` (31 tests)
- ⚠️ **`cargo test` on zero tests prints `test result: ok`.** The contract had no
  tests at all until 2026-09-02 and reported success the whole time. Check the
  count, not the colour — and the same goes for any suite you inherit.
- The contract suite is mutation-checked: inverting the rule-priority tiers,
  making `default_policy: Block` allow, or making the blocklist never match each
  fail 3–4 tests. If you change consent logic and nothing goes red, the test
  you need does not exist yet.
- `scripts/test-spacetime.sh` runs the module and the router against a throwaway local
  engine: caller checks on every reducer and procedure, table access, send → status → inbox. Run it when you
  change either side; a new reducer or procedure must be added to its `CALLS` or `PROCEDURES` list or it fails
- Router tests live in `router/router-node/tests/` (`npm test`, node:test, 49 tests):
  `consent.test.ts` runs a real router process against a fake chain RPC and a fake SpacetimeDB;
  `send.test.ts` checks sender signatures on `/v1/send` with envelopes from the SDK;
  `rateLimit.test.ts` checks which address the per-IP limit counts;
  `cache.test.ts` checks that the registry caches stay at their cap;
  `inbox.test.ts` checks who may read an inbox
- All SDK tests mock CosmWasm and SpacetimeDB HTTP calls (no live chain required)
