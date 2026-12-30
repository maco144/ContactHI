# CLAUDE.md — ContactHI

## Project Overview

ContactHI implements **CHI/1.0**, a consent-first agent-to-human communication protocol. Recipients register preferences signed with their own key before agents can contact them. Router nodes enforce these preferences (nothing is on-chain) and route messages via pluggable delivery channels.

Read `PROJECT_INDEX.md` for a full map of the codebase before starting work.

---

## Repository Layout

| Directory | Language | Purpose |
|-----------|----------|---------|
| `contracts/` | Rust (CosmWasm) | Preference registry contract: never deployed, not used |
| `router/router-node/` | TypeScript/Express | Reference router node |
| `router/spacetimedb-module/` | Rust (SpacetimeDB) | Message, ack and preference storage |
| `sdk/` | TypeScript | `@contacthi/sdk` client library |
| `extension/` | TypeScript (MV3) | "ContactHI Shield" browser extension |
| `web/chi-codes/` | HTML/CSS | Developer landing page |
| `web/chi-contact/` | HTML/CSS | Page for recipients (no registration form yet) |
| `protocol-spec.md` | Markdown | Authoritative CHI/1.0 wire spec |

---

## Build & Run Commands

### Smart Contract (Rust/CosmWasm, not used)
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
docker run -p 3001:3001 -e SPACETIMEDB_TOKEN chi-router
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
```

---

## Key Design Decisions

### Consent: signed records, enforced by the router (services/preferences.ts)
- A recipient's preferences are one JSON record signed with the key in `recipient_did`, stored in
  the `preferences` table. The router runs `isSignedBy()` on **every read** and applies the rules
  itself. Say "router-enforced"; nothing is on-chain
- Everything else refuses: no record or a bad signature is 403, a failed lookup or a failed
  rate-limit count is 503. There is no switch to turn this off
- `put_preferences` replaces a record only with a strictly newer `created_at`, so an old record
  cannot be replayed
- Records with unknown fields are refused: a misspelled restriction must not be ignored
- `canonicalRecipient()` turns every spelling (`did:chi:X`, `did:cosmos:<chain>:X`, `did:chi:X#AA`,
  bare `X`) into `did:chi:X`. Rules, rate limit, stored message and inbox all use that one DID
- `did:chi:cosmos1…` holds no public key, so it cannot have a record and is refused. How its owner
  moves to a new address: `protocol-spec.md` §4.5
- Nothing is cached, so a new record and the edge of a time window count at once
- A record can carry a `webhook_url` that anyone may choose. `deliverWebhook()` resolves the name
  once, refuses it if any address is not public (`isPublicAddress()`), connects to that checked
  address with TLS still checking the name, follows no redirect and never reads the answer's body.
  Every failure before an answer is `WEBHOOK_FAILED` to the sender; the reason is only logged
- The webhook body keeps its old flat fields and adds `envelope`, the envelope exactly as the sender
  signed it (`recipient_did` as written), so `deliver()` gets both. Receivers check it with the SDK's
  `verifyWebhook` (signature, recipient, age); there is no shared secret (spec §8.7)
- With `ROUTER_RECEIPT_KEY` the webhook body also carries `receipt` (channel `webhook`, made before the POST;
  `/v1/send` answers with the same one). `verifyWebhook` with `router_did` refuses a body without a valid one,
  (one DID or a list), so a sender can only post what the router let through

### Delivery receipts (services/receipt.ts, sdk/src/receipt.ts)
- A delivered `/v1/send` answer carries a `receipt` signed with `ROUTER_RECEIPT_KEY`: envelope hash,
  a salted hash of the signed preference record (new salt per receipt), `decision`, channel, `issued_at`.
  No receipt on refusal, on failed delivery, or without the key. `/v1/health` shows `registry.receipt_did`
  and the old ones from `ROUTER_RECEIPT_RETIRED_DIDS` in `registry.receipt_retired_dids`
- The receipt shows no rule: its hours and limits would let a sender rebuild the record
- A receipt is not proof of consent, only of what the router decided (spec §7.8)
- `verifyReceipt` in the SDK checks it offline against a `router_did` the caller trusts

### Rule Matching Priority (services/preferences.ts)
1. Exact `sender_type` + exact `intent`
2. Exact `sender_type` + `any` intent
3. `any` sender_type + exact `intent`
4. `any` sender_type + `any` intent
5. → default_policy (`block` or `allow`)

### Envelope Signing (sdk/src/envelope.ts)
- Ed25519 via `@noble/ed25519`
- Canonical JSON: keys sorted alphabetically at all nesting levels, `signature` field omitted before signing
- `sender_did` is `did:chi:<Ed25519 public key, 64 lowercase hex>`: the key is in the DID, so
  there is no lookup. A new key is a new identity. A recipient's DID has the same form
- Mandatory: the SDK does not send unsigned; the router answers 400 `SIGNATURE_INVALID`
- The router verifies in `middleware/verifySender.ts`. Its `canonicalize` and the SDK's must
  produce the same bytes; the router tests run the SDK against the route to check that

### SpacetimeDB as Shared State
- All router nodes are stateless — shared state lives in SpacetimeDB
- Every reducer and procedure accepts only identities listed in `authorized_routers`; the
  router sends its token (`SPACETIMEDB_TOKEN`) on every request
- `acks` and `router_nodes` are public (delivery tracking, peer discovery). `messages`,
  `message_threads`, `agent_inbox`, `used_requests`, `preferences`, `preference_cache`, `deleted_recipients`,
  `authorized_routers`, `sender_usage` and `sender_plans` are private:
  over SQL only the database owner can read them
- The owner adds and removes routers with `spacetime sql` — steps in
  `router/router-node/README.md`. There is no reducer for it: a module cannot look up its
  owner, and `init` does not run when an existing database is updated
- Nodes heartbeat every 60s; stale after 5min
- Tables: `messages`, `message_threads`, `acks`, `preferences`, `preference_cache` (not used), `router_nodes`, `agent_inbox`,
  `used_requests`, `authorized_routers`, `sender_usage`, `sender_plans`, `deleted_recipients`
- `expire_messages` turns only `pending` acks into `expired` (spec §7.4), found through the `acks.status`
  index; a delivered message stays delivered. At startup the router calls `repair_delivered_acks` once,
  which puts back acks an older sweep turned from `delivered` into `expired` (those with a `delivered_at`)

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
- SQL has no literal for an `Option` column (2.0.4's parser takes only plain types, strings,
  timestamps, bytes, identities and uuids): `UPDATE … SET delivered_at = …` is a 400 whatever
  you write. `scripts/test-spacetime.sh` moves its engine's clock instead (`scripts/clock-shift.c`).
- Making a table private, adding a table and adding an index all migrate in place on
  `spacetime publish` and keep the rows. Never pass `--delete-data`.

### Rate Limits
`PreferenceRule.rate_limit` is part of the signed record. For `/v1/send` the module counts in the
transaction that stores the message (`submit_message_within_limit`), so messages sent at the same
moment cannot all pass; never count first and store later. A refusal rolls back, so it does not
consume the sender's own allowance. Messages without a limit use `submit_message`.
`/v1/check-permission` counts through `count_messages_since` (`services/rateLimit.ts`). Both use
`count_sent` in `lib.rs` and `windowStart()` in `spacetime.ts`, so they cannot disagree. The count goes
by the time the router accepted the message, never by the sender's `created_at`. When it fails, the
answer is 503.

### Sender allowances (services/allowance.ts), off by default
`update_ack` counts a message in `sender_usage` on its first `delivered`, per `sender_did` and UTC
month (`month_of()` in `lib.rs`). Failed, refused and repeated messages do not count; recipients
never do. A sender's plan is a row in `sender_plans` that only the owner writes (SQL); no row is
`free`, an unknown plan too. Allowances per plan sit in `PLANS`, placeholders. Only with
`SENDER_ALLOWANCES=on` do `/v1/send` (429 `ALLOWANCE_EXCEEDED`) and `/v1/check-permission`
(`allowed: false` like any refusal, no numbers: it is unsigned) refuse, and the sender reads its own
numbers at `POST /v1/allowance` (signed, `routes/allowance.ts`; the route exists only then); off,
`sender_month` is never called. Keep it off until the free allowance is tied to an account: a new key
is free. A delivery whose `update_ack` fails is not counted and is logged as `UNCOUNTED_DELIVERY`.
Deploy: module first (no `--delete-data`; counting starts then), then router; the way back is the old
router on the new module. It counts delivered
messages, so messages in flight at once can go a few over. A failed count is 503.

### Delivery Channel Ordering
Router tries channels in the order declared in the recipient's preference rules. First success wins. Each is tried once: there is no retry, so a message where every channel failed stays `failed`. When `default_policy: allow` decides, the channel is `agent-inbox` (SpacetimeDB write).

---

## API Endpoints (Router Node)

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/v1/send` | Submit CHI envelope |
| `POST` | `/v1/check-permission` | Dry-run the consent + rate-limit decision |
| `POST` | `/v1/preferences` | A recipient registers its preferences (signed) |
| `GET` | `/v1/status/:message_id` | Poll delivery status |
| `POST` | `/v1/inbox/list` | A recipient lists its own agent inbox (signed) |
| `POST` | `/v1/inbox/read` | A recipient marks one message read (signed) |
| `POST` | `/v1/inbox/delete` | A recipient deletes one message to it (signed) |
| `POST` | `/v1/recipient/delete` | A recipient deletes its record and every message to it (signed) |
| `POST` | `/v1/allowance` | A sender reads its own plan allowance (signed; only with `SENDER_ALLOWANCES=on`) |
| `GET` | `/v1/health` | Node health + capabilities |
| `GET` | `/v1/ready` | 200 only if this router can use SpacetimeDB now, else 503 |
| `POST` | `/v1/preferences/get` | A recipient reads back its own stored record (signed) |
| `GET` | `/me` | Page for recipients: makes a key in the browser, signs rules, reads and deletes messages, deletes the address (`routes/me.ts`, `public/`; only with `ME_PAGE=on`, else 404; `noindex`) |
| `GET` | `/` | Root info page |
| `GET` | `/privacy`, `/terms` | Privacy page and terms of use (`routes/legal.ts`, static, no script) |

`/v1/check-permission` takes `{sender_did, sender_type, recipient_did, intent}` and
answers `{allowed, allowed_channels}`, plus `reason: 'PERMISSION_DENIED'` on every refusal.
It is unsigned, so it never says why or gives numbers: no record, blocklist, rule, time window,
rate limit and allowance all read the same. They also take the same work: every request whose
recipient holds a key reads the record (a missing one checks a decoy signature), counts the rate
limit and, when on, reads the allowance, so timing does not tell them apart. A sender at its ceiling comes back `allowed: false`
— saying otherwise here only to refuse at `/v1/send` is the worse answer.

`/v1/inbox/*` (`routes/inbox.ts`) takes requests signed by the key in `recipient_did`, with an
`action`, the `router` it is meant for (`NODE_ENDPOINT_URL`) and a `created_at` within 5 minutes. Each works once: the module keeps used signatures
in `used_requests`, because routers are stateless. Only `did:chi:<public key>` recipients can
read; an old `did:chi:cosmos1…` recipient holds no Ed25519 key. `/v1/inbox/delete` and `/v1/recipient/delete`
(`routes/recipient.ts`) are signed the same way. After `recipient.delete` the address refuses like one that never
registered, and `deleted_recipients` keeps its DID and time so `put_preferences` refuses any record not newer.
Acks, `sender_usage` and messages the DID sent to others stay (README "POST /v1/inbox/delete").
The sweep's `delete_old_messages` deletes each message (record, inbox entry, thread link) `MESSAGE_KEEP_SECONDS`
(90 days) after delivery, or after acceptance if never delivered, never sooner whatever the caller passes (`MIN_KEEP_MS`); the ack and `sender_usage` stay. At most 500 per run,
through indexes on `created_at`. A rate-limit `period_seconds` may not be longer (README "Messages are kept 90 days").

Every answer carries HSTS, `nosniff` and a `default-src 'none'` CSP, and no `X-Powered-By`
(`middleware/securityHeaders.ts`, installed first). `/`, `/privacy` and `/terms` (`routes/staticPage.ts`, their style allowed by hash) and
`/me` set their own CSP.

`/v1/health` reports `registry.consent_enforcement` as `router` only if the latest preference lookup
succeeded within 5 minutes, else `unverified`.

---

## Envelope Validation Rules (router/router-node/src/middleware/validate.ts)

- `version` must be `"1.0"`
- `message_id`, `sender_did`, `recipient_did`, `intent`, `payload`, `payload_type`, `created_at`, `ttl_seconds`, `signature` — all required
- `sender_did` must be `did:chi:<64 lowercase hex>`; `recipient_did` must start with `"did:"`
  and have at most 256 characters (`/v1/check-permission` applies the same limit)
- `message_id`, `recipient_did` and `reply_to` hold no control, line-separator or text-direction
  characters (`hasControlChars()`): the router logs them as they are, so one could forge a log line.
  `message_id` and `reply_to` (`null` = none) have at most 128 characters, as `/v1/status` takes
- `sender_type` ∈ Entity Identity codes `{CA, LM, GN, AA, RB, DR, VH, US, CP, HS}` (spec §4.3)
- `intent` format: `^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$`, at most 128 characters, and the namespace MUST be an intent class (`inform|collect|authorize|escalate|result`) — an intent that cannot match a rule is rejected rather than silently dropped
- `ttl_seconds`: 1–604800 (7 days)
- `priority`: 0–255
- A body that is not JSON is 400 `INVALID_JSON`; over 1 MB is 413 `ENVELOPE_TOO_LARGE` (`middleware/jsonBody.ts`, every route)
- Reject if message already expired or `created_at` is more than 5 minutes from now, either way

A `message_id` works once: `submit_message` answers `Err` for a repeated one, and the router
returns 409 `DUPLICATE_MESSAGE` without delivering or touching the first ack. A sender past its allowance
gets 409 for a repeat too, not 429: the router looks the id up before refusing.

---

## Environment Variables (Router Node)

| Var | Default | Notes |
|-----|---------|-------|
| `PORT` | `3001` | |
| `NODE_ID` | `contacthi-node-local` | Must be unique in federation |
| `NODE_ENDPOINT_URL` | `http://localhost:$PORT` | Advertised in `router_nodes`; inbox requests must name it, so set the public URL |
| `TRUSTED_PROXIES` | `loopback` | Proxies whose `X-Forwarded-For` is believed by the per-IP limit (addresses or CIDR, comma-separated) |
| `SPACETIMEDB_URL` | `http://localhost:3000` | |
| `SPACETIMEDB_DB` | `contacthi` | |
| `SPACETIMEDB_TOKEN` | — | **Required** — this router's identity token; the identity must be in `authorized_routers` |
| `SENDER_ALLOWANCES` | off | `on`: refuse senders past their plan's monthly allowance |
| `ME_PAGE` | off | `on`: serve the recipient page at `/me`; `www.` of `NODE_ENDPOINT_URL` redirects there |
| `ROUTER_RECEIPT_KEY` | — | Hex Ed25519 private key that signs delivery receipts; unset means no receipts, malformed stops startup |
| `ROUTER_RECEIPT_RETIRED_DIDS` | — | Comma-separated public `did:chi:` DIDs of earlier receipt keys, shown in `/v1/health`; never a leaked one. A refused entry is skipped and logged by position only |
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
  router_url: 'https://chi.delivery',
  sender_did: await didFromPrivateKey(private_key),
  sender_type: 'AA',
  private_key,
})

// Always check permission before sending
const perm = await client.checkPermission({
  recipient: 'did:chi:<recipient public key>',
  intent: 'inform.shipping_update',
})
if (!perm.allowed) return

const { message_id } = await client.send({
  to: 'did:chi:<recipient public key>',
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

⚠️ **The envelope is flat.** Until 2026-09-02 the
SDK emitted a nested envelope (`sender.did`, `chi`, `ttl`) with `INFORM`-style intents
while the router expected flat fields with `human|agent|service` — no envelope the SDK
produced could be accepted by any router. Field layout follows the router (it maps 1:1
onto storage with no reshaping); preference rules use the same
entity and intent codes.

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
both sides, publish the module first when the router calls something new in it, otherwise deploy
the router first. Images built before
`SPACETIMEDB_TOKEN` existed, `pre-20260901` included, cannot write to the current module.

⚠️ **A 200 from `/v1/health` does not mean the router works.** It reports process liveness
only and queries no database. Between 2026-03-13 and 2026-09-01 it
returned `"status":"ok"` while every write 404'd. `/v1/ready` does reach the database (a read
through `get_preferences`, so it also fails when the token is not authorized), but sends nothing. Smoke-test the real path instead:
`POST /v1/send` → expect `202 delivered` → `GET /v1/status/{id}` → expect `delivered` with
a non-null `channel_used`. `scripts/diagnose.sh` does exactly that through the public URL,
plus container state, SpacetimeDB heartbeat age, advertised endpoint and 24h log errors.
Exit 1 on any FAIL. `created_at` is Unix **milliseconds** — an ISO string is a 400.

`scripts/probe.sh` is the small version for a monitor: it registers rules, sends, reads the inbox, and says nothing when all of
that works. It keeps its two keys in `CHI_PROBE_DIR`, outside the repo.

The form on chi.contact posts to `/api/contact`, which the web server passes to a contact service. Only a 204 means the address was kept.

---

## Testing Philosophy

- SDK tests live in `sdk/tests/` and use Jest + ts-jest (124 tests)
- Module unit tests: `cargo test` in `router/spacetimedb-module` (8 tests: expiry, repair, deletion, 90-day deletion and its floor, month)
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
- Router tests live in `router/router-node/tests/` (`npm test`, node:test, 136 tests; `tsconfig.test.json` type-checks `src/` and `tests/` first):
  `consent.test.ts` runs a real router process against a fake SpacetimeDB (`fakeSpacetime.ts`);
  `preferences.test.ts` checks registration and the meaning of every rule;
  `send.test.ts` checks sender signatures on `/v1/send` with envelopes from the SDK;
  `rateLimit.test.ts` checks which address the per-IP limit counts;
  `cache.test.ts` checks that `TtlCache` stays at its cap;
  `nullcone.test.ts` checks how long and how many threat-feed answers are remembered;
  `inbox.test.ts` checks who may read an inbox, also through the SDK;
  `webhook.test.ts` checks which webhook addresses are refused and that the SDK's `verifyWebhook` accepts a real delivery and checks its receipt (TLS fixture in `tests/fixtures/`, key in `tests/receiptKey.ts`);
  `receipt.test.ts` checks delivery receipts with the SDK's `verifyReceipt`;
  `me.test.ts` runs the `/me` page's own `public/chi.js`: key, rule, message, read;
  `mePage.test.ts` runs `/me` in headless Chromium at 390 px, plus 360x640, 390x844 and desktop for layout, and both deletions (`tests/browser.ts`, DevTools protocol, no package;
  `CHROME`, else a Playwright cache in `~/.cache/ms-playwright`, else `google-chrome`, `google-chrome-stable`,
  `chromium` or `chromium-browser` on `PATH` or in `/usr/bin`, else it fails);
  `findChrome.test.ts` checks that lookup order with fake paths;
  `retention.test.ts` checks that the sweep deletes old messages with the 90-day constant;
  `packedSdk.test.ts` packs the SDK, installs the tarball offline in an empty folder and runs the
  README quick start from ESM, CommonJS and TypeScript (release steps: `sdk/RELEASING.md`)
- All SDK tests mock the router's HTTP answers
