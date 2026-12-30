# Project Index: ContactHI

Generated: 2026-09-06

## Overview

**ContactHI** is an open-source implementation of the **CHI/1.0 protocol** — a consent-first, asynchronous agent-to-human communication protocol for the agentic era. AI agents send messages through a federated network of router nodes, and the router checks the preferences that the recipient signed before it delivers.

**Core principle**: Recipients register signed preferences before any agent may send a message. No message is delivered unless the human's declared rules explicitly allow it.

---

## 📁 Project Structure

```
ContactHI/
├── protocol-spec.md              # Full CHI/1.0 wire spec (55KB)
├── contracts/                    # CosmWasm smart contract (Rust), never deployed, not used
│   └── src/
│       ├── contract.rs           # execute/query/instantiate handlers
│       ├── msg.rs                # Message types (Execute, Query)
│       ├── state.rs              # Data models & storage
│       ├── error.rs              # Error types
│       ├── helpers.rs            # Utility functions
│       ├── tests.rs              # Consent-boundary suite (31 tests)
│       └── bin/schema.rs         # JSON schema generator → contracts/schema/
├── router/
│   ├── router-node/              # Reference router (TypeScript/Express)
│   │   └── src/
│   │       ├── index.ts          # Server entry point
│   │       ├── config.ts         # Environment config
│   │       ├── routes/           # send, preferences, status, health, check-permission, inbox
│   │       ├── middleware/       # Envelope validation + per-IP rate limiting
│   │       └── services/         # preferences, delivery, rateLimit, spacetime, nullcone
│   └── spacetimedb-module/       # SpacetimeDB reducer module (Rust, 2.0.4)
│       └── src/lib.rs            # Tables and reducers
├── sdk/                          # @contacthi/sdk (TypeScript)
│   └── src/
│       ├── client.ts             # ChiClient — main API
│       ├── envelope.ts           # Create/sign/verify CHI envelopes
│       ├── uuid.ts               # randomUUID for message_id: Web Crypto, else Node crypto
│       ├── preferences.ts        # PreferencesManager
│       ├── inbox.ts              # InboxManager: list and mark read your agent inbox
│       ├── request.ts            # Sign and POST a recipient's own requests
│       ├── did.ts                # DID utilities
│       ├── types.ts              # All TypeScript types
│       └── errors.ts             # Error classes
├── extension/                    # "ContactHI Shield" — MV3 browser extension
│   └── src/
│       ├── background/           # Service worker; plugin registration
│       ├── content/              # gmail.ts, general.ts, ui.ts injectors
│       ├── detection/            # Pluggable AI-detection provider interface
│       ├── options/              # Provider + policy configuration UI
│       ├── popup/                # Toolbar popup
│       └── shared/               # types, storage, message passing
└── web/
    ├── chi-codes/index.html      # Developer landing (chi.codes)
    └── chi-contact/index.html    # Page for recipients (chi.contact)
```

---

## 🚀 Entry Points

| Component | Entry Point | Purpose |
|-----------|------------|---------|
| Router Node | `router/router-node/src/index.ts` | Express HTTP server on port 3001 |
| SDK | `sdk/src/index.ts` | All public exports |
| Contract | `contracts/src/lib.rs` | CosmWasm module entrypoint |
| SpacetimeDB | `router/spacetimedb-module/src/lib.rs` | Reducer module |
| Extension | `extension/src/background/service-worker.ts` | MV3 service worker |

---

## 📦 Core Modules

### contracts/src/contract.rs
CosmWasm smart contract for on-chain preference registration. **Never deployed and not used**: the router enforces signed records instead.
- **Execute**: `RegisterPreferences`, `UpdatePreferences`, `AddRule`, `RemoveRule`, `BlockSender`, `UnblockSender`
- **Query**: `CheckPermission`, `GetPreferences`, `IsBlocked`
- Rule priority: exact sender_type+intent → exact sender_type+Any → Any+exact intent → Any+Any → default_policy
- `CheckPermission` returns the matched rule's **`rate_limit` policy**, not a remaining
  count. The registry declares the ceiling — that is a consent decision — but cannot
  enforce it: enforcement needs a count of delivered messages and the chain never sees a
  delivery. A `RATE_COUNTS` map existed until 2026-09-02 that no execute path ever wrote,
  so every configured limit passed everything; `state.rs` now carries a comment where it
  used to be so it is not reintroduced.

### router/router-node/src/routes/send.ts
`POST /v1/send` — Primary message submission endpoint.
- Validates CHI envelope and sender signature → checks the recipient's signed preferences → checks Nullcone threat feed → stores the message unless it exceeds the rate limit (one step in the module) → delivers via channel → writes ack to SpacetimeDB
- Returns 202 (delivered/pending/failed), 400 (invalid envelope or signature), 403 (blocked), 409 (repeated message_id), 429 (rate limited), 503 (preferences could not be read)

### router/router-node/src/services/preferences.ts
The consent decision: reads the recipient's signed record, verifies the signature on every read,
applies the rules. `canonicalRecipient()` gives every spelling of a recipient one DID. No record or a
bad signature is refused; a failed lookup throws, and the routes return 503 `REGISTRY_UNAVAILABLE`.

### router/router-node/src/routes/preferences.ts
`POST /v1/preferences`: a recipient registers or replaces its signed record. Older records are refused.

### router/router-node/src/services/rateLimit.ts
`checkPermissionWithRateLimit()` answers `/v1/check-permission`: the rules, then a count of the
SpacetimeDB `messages` rows against the matched rule's limit. `/v1/send` does not use it: the module
counts in the transaction that stores the message (`submit_message_within_limit`), so messages sent
at the same moment cannot all pass. Both use the same count (`count_sent` in `lib.rs`) and window.

### router/router-node/src/routes/checkPermission.ts
`POST /v1/check-permission` — ask the router whether a send would be accepted, without
sending.

### router/router-node/src/routes/inbox.ts
`POST /v1/inbox/list` and `/v1/inbox/read` — a recipient reads its own agent inbox. Each request
is signed by the key in `recipient_did` for this router, at most 5 minutes old, and works once.

### router/router-node/src/services/delivery.ts
Multi-channel delivery orchestration: agent-inbox (SpacetimeDB), push (FCM), SMS (Twilio), email (SMTP), webhook. Each channel is tried once, no retry.

### router/router-node/src/middleware/jsonBody.ts
JSON body parser for every route: not JSON is 400 `INVALID_JSON`, over 1 MB is 413 `ENVELOPE_TOO_LARGE`.

### router/router-node/src/middleware/validate.ts
CHI envelope structural validation (version, DIDs, intent format, TTL, clock skew).

### router/router-node/src/middleware/verifySender.ts
Sender signature check: `isSignedBy(did, message)` verifies any signed JSON object against the
public key in the DID; `verifySender` applies it to `/v1/send` (400 `SIGNATURE_INVALID`).

### sdk/src/client.ts
`ChiClient` — main SDK class: `send()`, `checkPermission()`, `waitForAck()`, `preferences`.

### sdk/src/envelope.ts
`didFromPrivateKey()`, `createEnvelope()`, `signEnvelope()` (Ed25519), `verifyEnvelope()`, `validateEnvelope()`, `isExpired()`.

### router/spacetimedb-module/src/lib.rs
SpacetimeDB tables: **messages**, **message_threads**, **acks**, **preferences**, **preference_cache** (not used), **router_nodes**,
**agent_inbox**, **used_requests**, **authorized_routers**. Only `acks` and `router_nodes` are public.
Reducers: `submit_message`, `submit_message_within_limit`, `update_ack`, `cache_preferences`, `register_node`,
`write_agent_inbox`, `expire_messages`. Procedures: `count_messages_since`,
`put_preferences`, `get_preferences`, `use_request`, `list_inbox`, `mark_inbox_read`.
All of them accept only callers listed in `authorized_routers`.

⚠️ **Pinned to `spacetimedb = "=2.0.4"`** to match the engine on rising exactly. Do not
relax to `"2.0"` — that resolves to 2.9.x, which compiles but is a different module ABI.
All reducers take **scalar** arguments, so the router sends a flat positional JSON array;
keep the two in step when changing a signature.

### extension/src/detection/plugin.ts
`DetectionPlugin` — the provider interface behind ContactHI Shield. CHI owns the policy
(what the human declared); a plugin owns the signal (is this content AI-generated?).
Add a provider by implementing the interface under `src/detection/adapters/`, registering
it in `src/background/service-worker.ts`, and listing it in `PROVIDERS` in
`src/options/options.ts`.

---

## 🌐 Router API

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/v1/send` | Submit a CHI envelope |
| `POST` | `/v1/preferences` | A recipient registers its preferences (signed) |
| `POST` | `/v1/check-permission` | Dry-run the consent + rate-limit decision |
| `GET` | `/v1/status/:message_id` | Poll delivery status |
| `POST` | `/v1/inbox/list` | A recipient lists its own agent inbox (signed) |
| `POST` | `/v1/inbox/read` | A recipient marks one message read (signed) |
| `GET` | `/v1/health` | Liveness + capabilities (**not** a dependency check) |
| `GET` | `/` | Root info page |

⚠️ A 200 from `/v1/health` means the process is up and nothing more — it queries no
database. Smoke-test the real path instead: `POST /v1/send` →
`202 delivered` → `GET /v1/status/{id}` → `delivered` with a non-null `channel_used`.

---

## 🔧 Configuration

| File | Purpose |
|------|---------|
| `contracts/Cargo.toml` | Contract deps: cosmwasm-std 1.5, cw-storage-plus 1.2 |
| `router/router-node/package.json` | Router deps: express 4.18, node-fetch 3.3 |
| `router/router-node/Dockerfile` | Multi-stage Docker build (node:22-alpine) |
| `sdk/package.json` | SDK deps: @noble/ed25519 2.0 (message IDs: `src/uuid.ts`, no package) |
| `sdk/tsconfig.json` | TypeScript 5 config |
| `extension/manifest.json` | MV3 manifest — Gmail + all-urls content scripts, HF host perms |
| `extension/build.mjs` | esbuild bundler (`npm run build` / `watch`) |

**Required env var for router**: `SPACETIMEDB_TOKEN` (this router's identity token); the router
refuses to start without it. Consent has no setting: the router always enforces it.

**Optional env vars**: `PORT`, `NODE_ID`, `TRUSTED_PROXIES`, `SPACETIMEDB_URL`, `SPACETIMEDB_DB`, `NULLCONE_URL`, `NODE_ENDPOINT_URL`, `FCM_KEY`, `TWILIO_*`, `SMTP_*`

---

## 📚 Documentation

| File | Contents |
|------|---------|
| `protocol-spec.md` | Full CHI/1.0 wire format, semantics, error codes, entity types |
| `contracts/README.md` | The contract that is not in use |
| `router/router-node/README.md` | Router setup and API reference |
| `sdk/README.md` | SDK quick-start and API docs |
| `sdk/RELEASING.md` | How to publish the SDK to npm and switch the docs to `npm install` |

---

## 🧪 Tests

| File | Tests | Coverage |
|------|------|---------|
| `contracts/src/tests.rs` | 31 | Rule priority, default policy, blocklist, owner-only writes (`cargo test`) |
| `sdk/tests/envelope.test.ts` | 52 | didFromPrivateKey, createEnvelope, signEnvelope, verifyEnvelope, validateEnvelope |
| `sdk/tests/client.test.ts` | 33 | ChiClient — send, checkPermission, waitForAck |
| `sdk/tests/preferences.test.ts` | 10 | signPreferences, PreferencesManager |
| `sdk/tests/setup.ts` | — | Jest global setup |
| `router/router-node/tests/consent.test.ts` | 15 | No record, bad signature, failed lookup, one limit for every spelling, health claims, malformed and oversized bodies (`npm test`) |
| `router/router-node/tests/preferences.test.ts` | 11 | Registration (forged, altered, older, malformed) and rule matching (`npm test`) |
| `router/router-node/tests/send.test.ts` | 15 | Sender signature and DID checks on `/v1/send`, with envelopes from the SDK (`npm test`) |
| `router/router-node/tests/rateLimit.test.ts` | 3 | Which address the per-IP limit counts (`npm test`) |
| `router/router-node/tests/inbox.test.ts` | 13 | Who may read an inbox (`npm test`) |
| `router/router-node/tests/cache.test.ts` | 2 | `TtlCache` stays at its cap (`npm test`) |
| `router/router-node/tests/nullcone.test.ts` | 4 | How long and how many threat-feed answers are remembered (`npm test`) |
| `router/router-node/tests/packedSdk.test.ts` | 4 | The packed SDK tarball, installed offline: README quick start from ESM, CommonJS and TypeScript (`npm test`) |

The consent tests drive a real router process against a fake SpacetimeDB.
`scripts/test-spacetime.sh` runs the router against a local engine.

⚠️ `cargo test` on zero tests prints `test result: ok`. The contract had no tests at all
until 2026-09-02 and reported success the whole time — check the count, not the colour.
The contract suite is mutation-checked: inverting the rule-priority tiers, making
`default_policy: Block` allow, or making the blocklist never match each fail 3–4 tests. If
you change consent logic and nothing goes red, the test you need does not exist yet.

---

## 🔗 Key Dependencies

| Package | Version | Purpose |
|---------|---------|---------|
| `@noble/ed25519` | 2.0 | Ed25519 envelope signing |
| `express` | 4.18 | Router HTTP server |
| `cosmwasm-std` | 1.5 | Rust CosmWasm contract SDK |
| `cw-storage-plus` | 1.2 | Contract storage abstractions |
| `uuid` | 9.0 | Router message ID generation (the SDK uses `sdk/src/uuid.ts`) |

---

## 🚢 Deployment (as of 2026-09-01)

| Host | Serves | Where |
|---|---|---|
| `chi.delivery` | Router node, :8016 | `chi-router` container, host network, on **rising** (`45.77.104.159`) |
| `chi.codes` | Static dev landing | `/opt/services/contacthi/chi-codes` |
| `chi.contact` | Static page for recipients | `/opt/services/contacthi/chi-contact` |

- Compose + env: `/opt/services/contacthi/router/docker-compose.prod.yml` and `.env`
- Build source on the box: `~/ContactHI-build/router-node` (rsynced; the durable fix is
  cloning this repo). Image `chi-router:latest`; rollback tag `chi-router:pre-20260901`.
- SpacetimeDB runs natively via `spacetimedb.service` at `localhost:3000`, engine **2.0.4**,
  datadir `/data/volumes/spacetimedb`. Publish with
  `spacetime publish --server local --bin-path <wasm> contacthi` — the CLI's
  `default_server` is `maincloud`, so **always pass `--server local`** or it 401s.
- Database `contacthi` identity:
  `c2001c46adcb5053e82af22c7fe31358aeeb9c0049902417e0ea42054d24fc21` (first published
  2026-09-01; it had never existed before — see `~/rising-rescue/docs/`).
- Query the public tables (`acks`, `router_nodes`) with `curl -X POST --data 'SELECT COUNT(*) AS n FROM t'
  http://127.0.0.1:3000/v1/database/contacthi/sql` — aggregates require a column alias.
  Private tables need the owner: `spacetime sql --server local contacthi "SELECT …"`.

---

## 🏗️ Protocol Flow

```
Agent                    Router Node                 SpacetimeDB
  │── POST /v1/send ────►│                              │
  │   (CHI envelope)     │── recipient's preferences? ─►│
  │                      │◄── signed record ────────────│
  │                      │── check signature and rules  │
  │                      │── count sends in window ────►│
  │                      │── Nullcone threat check      │
  │                      │── deliver via channel        │
  │                      │── write ack to SpacetimeDB   │
  │◄── 202 Accepted ─────│                              │
  │                      │
  │── GET /v1/status ───►│
  │◄── ack + channel ────│
```

---

## 📝 Entity Types & Intents

**EntityType** (`middleware/validate.ts`): `CA` Conversational Agent, `LM` Language Model, `GN` Generative Model, `AA` Autonomous Agent, `RB` Robot, `DR` Drone, `VH` Vehicle, `US` Human User, `CP` Copilot, `HS` Hive/Swarm, plus `any` as the rule wildcard.

**Intent**: `class.action` on the wire (e.g. `inform.shipping_update`). The class — `inform`, `collect`, `authorize`, `escalate`, `result` — is what rules match on; the action is sender-defined.

**Channels**: `push`, `sms`, `email`, `webhook`, `in-app`, `agent-inbox`.
