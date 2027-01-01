<div align="center">

# ContactHI

**A consent-first, agent-to-human communication protocol for the agentic era.**

Humans declare how, when, and by whom they may be contacted, in a record signed with their own key. The router checks that record before every delivery. No message is delivered unless the recipient's own rules explicitly allow it.

[Protocol Spec](protocol-spec.md) · [Router Node](router/router-node) · [SDK](sdk)

</div>

---

## What is CHI?

**CHI/1.0** (Contact-Human Interface) is an open protocol that puts humans in control of agent communication. As autonomous agents proliferate, the default of "anyone can message anyone" breaks down. CHI inverts it: reachability is **deny-by-default**, and consent is declared and signed by the recipient, and enforced by the router that delivers the message.

```
Agent                    Router Node                 SpacetimeDB
  │── POST /v1/send ────►│                              │
  │   (CHI envelope)     │── recipient's preferences? ─►│
  │                      │◄── signed record ────────────│
  │                      │── check signature and rules  │
  │                      │── threat-feed check          │
  │                      │── deliver via channel        │
  │                      │── write ack to SpacetimeDB   │
  │◄── 202 Accepted ─────│                              │
```

### Core principles

- **Consent-first by default** — no record means no delivery; senders must be explicitly allowed. A bad signature or a failed lookup refuses too.
- **Signed preferences** — only the recipient's key can make or change its rules, and the router checks the signature every time. This is enforced by the router, not on-chain: a recipient trusts the router that serves it to apply the rules.
- **Stateless, federated routers** — any node can route any message; shared state lives in SpacetimeDB, so any node can report delivery status in real time.
- **Pluggable delivery** — push, SMS, email, webhook, in-app, or agent-inbox. The recipient decides the channel order. chi.delivery delivers to the agent inbox and to webhooks (HTTPS to a public address) today; push, SMS and email are planned.

---

## Repository layout

| Directory | Language | Purpose |
|-----------|----------|---------|
| [`protocol-spec.md`](protocol-spec.md) | Markdown | Authoritative CHI/1.0 wire spec — envelope format, error codes, semantics |
| [`contracts/`](contracts) | Rust (CosmWasm) | Preference registry contract. Never deployed, and used by nothing here |
| [`router/router-node/`](router/router-node) | TypeScript / Express | Reference router node |
| [`router/spacetimedb-module/`](router/spacetimedb-module) | Rust (SpacetimeDB) | Message, ack and preference storage |
| [`sdk/`](sdk) | TypeScript | `@contacthi/sdk` client library |
| [`extension/`](extension) | TypeScript | Browser extension — detects & filters AI-generated content (on-device model) |
| [`web/`](web) | HTML / CSS | Developer landing page and page for recipients |

See [`PROJECT_INDEX.md`](PROJECT_INDEX.md) for a full map of modules and entry points.

---

## Quick start

### Send a message with the SDK

```bash
cd sdk && npm install && npm run build
```

```typescript
import { ChiClient, didFromPrivateKey } from '@contacthi/sdk'

const private_key = process.env.CHI_PRIVATE_KEY!   // Ed25519, 32 bytes as hex
const client = new ChiClient({
  router_url: 'https://chi.delivery',
  sender_did: await didFromPrivateKey(private_key),   // did:chi:<public key>
  sender_type: 'AA',                 // autonomous agent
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

### Run a router node

```bash
cd router/router-node
npm install
npm run build
SPACETIMEDB_TOKEN=... npm start    # listens on :3001
```

Or with Docker:

```bash
docker build -t chi-router .
docker run -p 3001:3001 -e SPACETIMEDB_TOKEN chi-router
```

`SPACETIMEDB_TOKEN` is the only required variable ([how to get one](router/router-node/README.md#connecting-to-spacetimedb)). Delivery-channel credentials (FCM, Twilio, SMTP) are optional — see [Configuration](#configuration).

### Register your preferences

```typescript
// As a recipient: your address is did:chi:<your public key>
await new ChiClient({ router_url: 'https://chi.delivery', private_key }).preferences.set({
  default_policy: 'block',
  rules: [{ sender_type: 'AA', intent: 'inform', allowed_channels: ['agent-inbox'] }],
})
```

### Build the smart contract

```bash
cd contracts
cargo test
RUSTFLAGS='-C link-arg=-s' cargo build --release --target wasm32-unknown-unknown
```

---

## How it works

### The envelope

Every message is a signed **CHI envelope** — canonical JSON with Ed25519 signatures (`@noble/ed25519`). Keys are sorted alphabetically at all nesting levels and the `signature` field is omitted before signing. The sender's DID is its public key (`did:chi:<64 hex characters>`), and routers refuse an envelope without a valid signature.

### Preferences

A recipient registers one signed record of rules with `POST /v1/preferences` ([spec §5](protocol-spec.md#5-preference-registry)). A newer record replaces an older one, never the other way round. The router matches its rules in priority order:

1. Exact `sender_type` + exact `intent`
2. Exact `sender_type` + `any` intent
3. `any` sender_type + exact `intent`
4. `any` sender_type + `any` intent
5. → `default_policy` (`block` or `allow`)

Recipients are `did:chi:<Ed25519 public key>`. Messages to an older `did:chi:cosmos1…` address are refused: see [moving to a new address](protocol-spec.md#45-moving-from-a-cosmos-address).

### Delivery

The router tries delivery channels in the order declared in the recipient's rules. First success wins. `agent-inbox` is a SpacetimeDB write. Router nodes are stateless; message, inbox and preference tables are private to the database, while delivery acks are publicly readable, so clients can subscribe to delivery status in real time.

---

## API (router node)

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/v1/send` | Submit a CHI envelope |
| `POST` | `/v1/preferences` | A recipient registers its signed preferences |
| `POST` | `/v1/inbox/list`, `/v1/inbox/read` | A recipient reads its agent inbox |
| `POST` | `/v1/check-permission` | Ask whether a send would be allowed |
| `GET` | `/v1/status/:message_id` | Poll delivery status |
| `GET` | `/v1/health` | Node health + capabilities |
| `GET` | `/` | Root info page |

Envelopes are validated for `version` (`"1.0"`), required fields, the sender's DID and signature, a `did:`-prefixed recipient, intent format (`namespace.action`), TTL bounds (1–604800s), priority (0–255), and clock skew (rejected if expired or created >5 min in the future).

---

## Configuration

Router node environment variables:

| Var | Default | Notes |
|-----|---------|-------|
| `PORT` | `3001` | |
| `NODE_ID` | `contacthi-node-local` | Must be unique in the federation |
| `NODE_ENDPOINT_URL` | `http://localhost:$PORT` | Advertised to peers in `router_nodes` |
| `TRUSTED_PROXIES` | `loopback` | Proxies whose `X-Forwarded-For` is believed by the per-IP limit (addresses or CIDR, comma-separated) |
| `SPACETIMEDB_URL` | `http://localhost:3000` | |
| `SPACETIMEDB_DB` | `contacthi` | |
| `SPACETIMEDB_TOKEN` | — | **Required** — router identity token, see [router README](router/router-node/README.md#connecting-to-spacetimedb) |
| `NULLCONE_URL` | — | Threat-feed check; fails open if unavailable |
| `FCM_KEY` | — | Firebase push (optional) |
| `TWILIO_ACCOUNT_SID` / `AUTH_TOKEN` / `FROM` | — | SMS (optional) |
| `SMTP_HOST` / `USER` / `PASS` | — | Email (optional) |

> Secrets are read from the environment only — never commit them. Use a local `.env` file (git-ignored) and keep `.env.example` for documentation.

---

## Entity types & intents

**Entity types**: `CA` (Conversational Agent), `LM` (Language Model), `GN` (Generative Model), `AA` (Autonomous Agent), `RB` (Robot), `DR` (Drone), `VH` (Vehicle), `US` (Human User), `CP` (Copilot), `HS` (Hive Swarm); `any` in rules. Senders state their own type, and routers cannot verify it yet ([spec §4.4](protocol-spec.md#44-zk-proof-of-sender-type-planned)).

**Intent format**: `namespace.action` (e.g. `inform.shipping_update`, `collect.survey`) or named constants `Inform`, `Collect`, `Authorize`, `Escalate`, `Result`, `Any`.

**Channels**: `push`, `sms`, `email`, `webhook`, `in-app`, `agent-inbox`.

---

## Development

```bash
# SDK
cd sdk && npm install && npm test

# Contract
cd contracts && cargo test

# Router node, against a fake database
cd router/router-node && npm install && npm test

# Router node + SpacetimeDB module, against a throwaway local engine (2.0.4)
STDB_BIN=/path/to/spacetimedb-standalone scripts/test-spacetime.sh
```

SDK tests (Jest + ts-jest) mock the router, so nothing has to run.

---

## Protocol version

Current: **CHI/1.0 Draft** (2026-03-11). The canonical spec lives in [`protocol-spec.md`](protocol-spec.md) — when in doubt about wire format, error codes, or semantics, that document is authoritative.

---

## License

Released under the [Rising Sun License v1.0](LICENSE.md). Free for personal use, education, and research — use, modify, and share it however you want. Commercial deployments that generate revenue must keep the Nous integration in place; see the [license](LICENSE.md) for full terms. Copyright © 2026 Alex Macaluso.
