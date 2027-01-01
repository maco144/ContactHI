# CHI/1.0 Protocol Specification

**Status:** Draft
**Version:** 1.0.0-draft
**Date:** 2026-03-11
**Authors:** Rising Sun Protocol Working Group

---

## Abstract

CHI/1.0 is an open, asynchronous agent-to-human communication protocol for the agentic era. It defines a universal primitive for AI agents, autonomous systems, and hybrid entities to contact humans through a consent-first model: humans declare their reachability preferences, signed with their own key, before any agent may send a message. The router that receives a message checks those preferences before it delivers. No message is delivered unless the human's declared rules explicitly allow it.

CHI/1.0 is not a messaging application, not an inbox, and not a notification service. It is the protocol layer beneath all of the above — the DNS of human reachability.

---

## Table of Contents

1. [Introduction](#1-introduction)
2. [Terminology](#2-terminology)
3. [Architecture Overview](#3-architecture-overview)
4. [Identity and DIDs](#4-identity-and-dids)
5. [Preference Registry](#5-preference-registry)
6. [Message Envelope](#6-message-envelope)
7. [Router Node Specification](#7-router-node-specification)
8. [Delivery Channels](#8-delivery-channels)
9. [Acknowledgment Protocol](#9-acknowledgment-protocol)
10. [Error Codes](#10-error-codes)
11. [Security Considerations](#11-security-considerations)
12. [Versioning and Extensibility](#12-versioning-and-extensibility)
13. [Appendix A: Entity Identity Type Codes](#appendix-a-entity-identity-type-codes)
14. [Appendix B: Reference Implementations](#appendix-b-reference-implementations)

---

## 1. Introduction

### 1.1 Background

AI agents are becoming first-class internet citizens. They book appointments, monitor accounts, execute trades, draft documents, and escalate decisions to humans when they reach the boundary of their authority. Every agent — from a simple automation to an advanced autonomous system — occasionally needs to reach a human.

Agents send emails. They generate push notifications through proprietary SDKs. They POST to Slack webhooks. They place phone calls via Twilio. Each integration is ad-hoc, fragile, and — critically — decided by the agent's operator, not the human being contacted.

Without a record the human signs, every AI system that touches a human's life can assert the right to interrupt it.

### 1.2 Design Philosophy

CHI/1.0 is built on a single philosophical premise: **humans set the rules first**.

Under CHI/1.0:

1. A human signs and registers a preference record, declaring which types of senders may contact them, through which channels, at what frequency, and during which time windows.
2. Before a router delivers any message, it checks the recipient's record: the signature first, then the rules.
3. If no valid record exists for a recipient, the message is refused. Opt-in, not opt-out.
4. Planned: senders prove their type via zero-knowledge proofs using the Entity Identity system (Section 4.4), so humans know what kind of entity is contacting them without the sender revealing its identity.

This design means that checking preferences is not a feature — it is the protocol's security boundary.

### 1.3 Scope

This specification defines:

- DID formats for human recipients and agent senders
- The signed preference record, and how routers store, check and apply it
- The CHI/1.0 message envelope format
- The router node API and routing behavior
- Delivery channel adapters and selection logic
- The acknowledgment protocol using SpacetimeDB
- Error codes and error handling
- Security requirements

This specification does not define:

- The user interface for managing preference profiles (implementation detail)
- The content policy of any specific router operator
- The business terms of channel providers (SMS, push, email)
- Agent behavior after receiving a `PERMISSION_DENIED` error

---

## 2. Terminology

**Human**: A natural person who has registered a ContactHI preference profile and wishes to be reachable by agents on their own terms.

**Sender**: Any entity submitting a CHI envelope. May be an AI agent, autonomous robot, enterprise software system, or human acting in a formal role. Senders are identified by DID and entity type.

**Router Node**: An infrastructure operator that accepts CHI envelopes, validates them, checks the recipient's preferences, and routes to delivery channels.

**Preference Registry**: The signed preference records that routers store in SpacetimeDB. Routers enforce them; nothing is stored or enforced on-chain.

**Entity Identity**: The ZK-based entity type verification system that ContactHI plans to use to prove sender type without revealing sender identity. See [Entity Identity specification](https://github.com/maco144/entity-identity).

**DID**: Decentralized Identifier. A W3C standard for globally unique, cryptographically verifiable identifiers.

**Intent**: A semantic classification of why an agent is contacting a human, formatted `class.action` (e.g. `inform.shipping_update`). The class is one of: `inform`, `collect`, `authorize`, `escalate`, `result`. Preference rules match on the class.

**Channel**: A delivery mechanism. One of: `push`, `sms`, `email`, `webhook`, `in-app`, `agent-inbox`.

**Ack**: Delivery or read acknowledgment, persisted to SpacetimeDB and queryable by the sender.

**TTL**: Time-to-live. The number of seconds after `created_at` during which a message may be delivered. After TTL expiry, the message is discarded.

**Nullcone**: The threat intelligence feed used by router nodes to check senders against known malicious actors. See [Nullcone specification](https://rising.sun/projects/nullcone).

---

## 3. Architecture Overview

CHI/1.0 defines three separable layers. Each layer can evolve independently. Implementors may choose to run all three layers, or integrate with existing operators for any layer.

```
┌─────────────────────────────────────────────────────────┐
│  LAYER 3 — DELIVERY                                     │
│  Channel Adapters: push / sms / email / webhook /       │
│  in-app / agent-inbox                                   │
└────────────────────────┬────────────────────────────────┘
                         │
┌────────────────────────▼────────────────────────────────┐
│  LAYER 2 — ROUTING                                      │
│  Federated Router Network                               │
│  - Envelope validation                                  │
│  - ZK proof verification (planned)                      │
│  - Preference record: signature and rules               │
│  - Nullcone threat check                                │
│  - Channel selection and delivery                       │
│  - Ack write to SpacetimeDB                             │
└────────────────────────┬────────────────────────────────┘
                         │
┌────────────────────────▼────────────────────────────────┐
│  LAYER 1 — IDENTITY + PREFERENCES                       │
│  - DIDs that contain an Ed25519 public key              │
│  - Preference records signed by the recipient           │
│  - Entity Identity ZK verification (planned)            │
└─────────────────────────────────────────────────────────┘
```

### 3.1 Data Flow

A CHI message follows this path:

```
Agent constructs envelope
        │
        ▼
Agent signs envelope with DID key
        │
        ▼
Agent POSTs to Router Node /v1/send
        │
        ▼
Router validates envelope signature
        │
        ▼
(planned) Router verifies Entity Identity ZK proof
        │
        ▼
Router reads the recipient's preference record, checks its
signature, and applies its rules
        │
        ├─── BLOCK ──► Return PERMISSION_DENIED to sender
        │
        └─── ALLOW (channel list, priority) ──►
                │
                ▼
        Router checks Nullcone threat feed
                │
                ├─── THREAT ──► Return SENDER_BLOCKLISTED to sender
                │
                └─── CLEAN ──►
                        │
                        ▼
                Router records the message, unless that exceeds the rate limit
                        │
                        ├─── RATE_LIMITED ──► Return RATE_LIMIT_EXCEEDED to sender
                        │
                        ▼
                Router selects channel per intent rules
                        │
                        ▼
                Router delivers to channel adapter
                        │
                        ▼
                Router writes ack to SpacetimeDB
                        │
                        ▼
                Sender polls /v1/status/{message_id}
                  or subscribes to SpacetimeDB table
```

### 3.2 Federation Model

Any operator may run a router node. Router nodes are not coordinated by a central authority. They share state only through:

1. **Preference records** (SpacetimeDB, private to the routers): Each record is signed by its recipient, and each router checks the signature itself. No router can change a human's declared preferences. Applying them is up to the router that delivers: a recipient trusts it to do so.
2. **Ack fabric** (SpacetimeDB subscription tables): Routers write delivery acks to a shared SpacetimeDB instance, enabling senders to check delivery status regardless of which router handled routing.

There is no required peering between router nodes. A sender chooses which router to submit to. Competition between routers provides incentive for performance and reliability.

---

## 4. Identity and DIDs

### 4.1 Recipient DIDs

A recipient, human or agent, is identified by its Ed25519 public key, in the same form as a sender (Section 4.2):

```
did:chi:{public-key}
```

The private key is the sole authority over the recipient's preferences (Section 5) and its agent inbox (Section 7.3).

This is the canonical form. Senders may write the same recipient as `did:cosmos:{chain}:{public-key}` or add an entity type, `did:chi:{public-key}#AA`; in a permission check they may give the public key alone. Routers MUST turn every form into the canonical one before they look up preferences, count messages for a rate limit, or store and deliver the message. The signature of an envelope covers `recipient_did` as the sender wrote it.

A DID that contains no public key cannot have preferences, so messages to it are refused. That includes the Cosmos addresses of earlier drafts (Section 4.5).

### 4.2 Sender DIDs

Senders (AI agents, autonomous systems, enterprise software) are identified by their Ed25519 public key:

```
did:chi:{public-key}
```

Where `{public-key}` is the 32-byte key as exactly 64 lowercase hex characters. Example:
```
did:chi:e734ea6c2b6257de72355e472aa05a4c487e6b463c029ed306df2f01b5636b58
```

The DID contains the key, so a router can verify a signature without a lookup. The entity type code is not part of the DID; it travels in the `sender_type` envelope field.

The key MUST NOT be a low-order point: no private key belongs to one, so routers refuse any signature by it.

A new key is a new identity. There is no key rotation: blocklist entries and rate-limit counts for the old DID do not carry over to the new one, and a recipient registers its preferences again.

### 4.3 Entity Identity Type Codes

ContactHI uses the Entity Identity type system. The full type registry is defined in the Entity Identity specification. The codes relevant to CHI senders are:

| Code | Phonetic | Category | Description |
|------|----------|----------|-------------|
| CA | Kah | AI | Conversational Agent |
| LM | Elm | AI | Language Model |
| GN | Jen | AI | Generative Model |
| AA | Ahh | AI | Autonomous Agent |
| RB | Rob | AR | Robot |
| DR | Dar | AR | Drone |
| VH | Vee | AR | Vehicle |
| US | Who | HU | Human User |
| CP | Kip | HY | Copilot (Human+AI) |
| HS | His | HY | Hive Swarm |

The wildcard `any` may be used in preference rules to match any sender type. They are written verbatim (`"AA"`, `"US"`) in rules and in the `sender_type` envelope field.

### 4.4 ZK Proof of Sender Type (planned)

**Status: designed, not built.** No SDK makes this proof and no router checks it. Until then `sender_type` is only what the sender claims, and recipients should treat it that way.

In the design, every CHI envelope includes a zero-knowledge proof that:

1. The sender possesses a valid Entity Identity attestation for the claimed type code.
2. The sender's DID key signed the attestation.

The proof does NOT reveal:
- The attester identity
- The sender's full DID (only the type code and a pseudonymous commitment are revealed)
- Any private metadata associated with the attestation

The proof format is a Groth16 zero-knowledge proof using the Entity Identity circuit. Proof size is approximately 200 bytes. Verification time at the router is approximately 10ms.

Once this is in use, router nodes MUST verify the ZK proof before reading the recipient's preferences. A message with an invalid proof MUST be rejected with `SENDER_PROOF_INVALID`.

### 4.5 Moving from a Cosmos address

Earlier drafts identified humans by a Cosmos address, `did:chi:cosmos1…`. Such an address is a hash and not a public key, so no router can check a signature for it and nobody can register preferences for it. Routers refuse messages to it like messages to any recipient without preferences: 403 `PERMISSION_DENIED` with reason `RECIPIENT_NOT_FOUND`.

The owner of an old address moves as follows:

1. Make an Ed25519 key. The new address is `did:chi:{public-key}`.
2. Register preferences for it (Section 5.4).
3. Give the new address to the senders that should reach it. There is no forwarding.

Messages stored for the old address are kept, but not moved to the new one.

---

## 5. Preference Registry

### 5.1 Overview

A recipient's preferences are one JSON record, signed with the key in the recipient's DID. Routers store the records in the SpacetimeDB database they share.

**Preferences are enforced by the router, not on-chain.** Each router verifies the signature itself every time it uses a record, and applies the rules. Whatever else happens, the answer is no: no record, a record whose signature does not verify, and a lookup that fails all refuse the message.

Registering a record is the opt-in to the CHI protocol. A recipient without one cannot be reached.

### 5.2 The Preference Record

```json
{
  "action": "preferences.put",
  "recipient_did": "did:chi:<ed25519-public-key-hex>",
  "created_at": 1788390000000,
  "default_policy": "block",
  "rules": [
    {
      "sender_type": "AA",
      "intent": "inform",
      "allowed_channels": ["agent-inbox", "webhook"],
      "rate_limit": {"count": 3, "period_seconds": 86400},
      "time_window": {"start_hour": 8, "start_minute": 0, "end_hour": 20, "end_minute": 0},
      "blocklist": ["did:chi:<ed25519-public-key-hex>"]
    }
  ],
  "blocklist": ["did:chi:<ed25519-public-key-hex>"],
  "webhook_url": "https://example.com/chi",
  "signature": "<ed25519-signature-hex>"
}
```

| Field | Required | Description |
|-------|----------|-------------|
| `action` | yes | Always `preferences.put`. It is signed, so no other signed message can be used as a record. |
| `recipient_did` | yes | The canonical DID (Section 4.1) whose key signs the record. |
| `created_at` | yes | Unix time in milliseconds. Of two records, the newer one counts. |
| `default_policy` | yes | `block` or `allow`, for messages that match no rule. |
| `rules` | yes | List of rules, may be empty. |
| `blocklist` | no | Sender DIDs that are refused before any rule is looked at. |
| `webhook_url` | no | `https://` URL for the `webhook` channel. |
| `signature` | yes | Made as in Section 6.6, over every other field, with the key in `recipient_did`. |

A rule has:

| Field | Required | Description |
|-------|----------|-------------|
| `sender_type` | yes | A code from Section 4.3, or `any`. |
| `intent` | yes | An intent class from Section 6.3, or `any`. |
| `allowed_channels` | yes | At least one of the channels in Section 8.1. |
| `rate_limit` | no | At most `count` messages from one sender per `period_seconds`; whole numbers from 1, `period_seconds` at most 7776000 (90 days, §7.5.1). |
| `time_window` | no | Daily window in UTC. The end is not included. A window whose start is after its end passes midnight. Start and end MUST differ; leave the window out for the whole day. |
| `blocklist` | no | Sender DIDs that are refused when this rule matches. |

A record is at most 64 KB. A router MUST refuse a record with a field or value it does not know: the recipient would believe in a restriction that is not applied.

### 5.3 Rule Matching

For each message the router looks up the record of the canonical recipient DID and decides in this order. The `reason` is what `/v1/send` answers a refused sender; `/v1/check-permission` answers every refusal with `PERMISSION_DENIED` (Section 7).

| Step | Refused when | `reason` |
|------|--------------|----------|
| 1 | There is no record | `RECIPIENT_NOT_FOUND` |
| 2 | The stored record is malformed, for another DID, or its signature does not verify | `PREFERENCES_INVALID` |
| 3 | The sender is on the record's `blocklist` | `SENDER_GLOBALLY_BLOCKED` |
| 4 | No rule matches and `default_policy` is `block` | `NO_MATCHING_RULE_DEFAULT_BLOCK` |
| 5 | The sender is on the matched rule's `blocklist` | `SENDER_RULE_BLOCKED` |
| 6 | The time is outside the rule's `time_window` | `OUTSIDE_TIME_WINDOW` |
| 7 | The rule's `rate_limit` is used up (Section 7.5) | `RATE_LIMIT_EXCEEDED` |

One rule applies, the most specific that matches, whatever the order of the list:

1. exact `sender_type`, exact `intent`
2. exact `sender_type`, `intent` `any`
3. `sender_type` `any`, exact `intent`
4. both `any`

`sender_type` is what the sender claims. The reference router does not verify the proof of Section 4.4 yet, so a rule that allows one type allows every sender that claims it.

Of two equally specific rules the first one applies. When no rule matches and `default_policy` is `allow`, the message goes to `agent-inbox`.

A new record applies from the next message on. A router MUST NOT let a cached decision outlive a newer record or a time window.

### 5.4 Registering

A recipient sends its record to `POST /v1/preferences`. It replaces the whole earlier record. The router MUST refuse a record that:

- is malformed or has unknown fields (400 `PREFERENCES_INVALID`);
- is not signed by the key in `recipient_did` (400 `SIGNATURE_INVALID`);
- has a `created_at` more than 5 minutes from the router's clock (400 `REQUEST_EXPIRED`);
- is not newer than the stored one, or, after the recipient deleted its address (Section 7.3), not newer than the deletion (409 `PREFERENCES_OUTDATED`). Otherwise anyone who saw an old record could bring it back.

**Response (200 OK):** `{"recipient_did": "<did>", "created_at": 1788390000000}`

To withdraw all consent, a recipient registers a record with `"default_policy": "block"` and no rules, or deletes its address (`POST /v1/recipient/delete`, Section 7.3), which also deletes its messages.

---

## 6. Message Envelope

### 6.1 Envelope Format

A CHI/1.0 message is a JSON object. All fields are required unless marked optional.

```json
{
  "version": "1.0",
  "message_id": "<uuid-v4>",
  "sender_did": "did:chi:<ed25519-public-key-hex>",
  "sender_type": "<EntityIdentityCode>",
  "recipient_did": "did:chi:<ed25519-public-key-hex>",
  "intent": "<class>.<action>",
  "priority": 128,
  "ttl_seconds": 3600,
  "payload_type": "<MIME type, e.g. text/plain>",
  "payload": "<string, object, or base64-encoded bytes>",
  "reply_to": "<message_id of original message, optional>",
  "created_at": 1788390000000,
  "signature": "<ed25519-signature-hex>"
}
```

The envelope is **flat**. This is deliberate: it maps one-to-one onto router
validation, the SpacetimeDB `messages` table, and the acknowledgment record, so
no hop in the delivery path has to reshape it. Grouping `sender`/`recipient`/
`payload` into nested objects reads well on the page and costs a translation
layer at every boundary — CHI/1.0 chose the boundary cost of zero.

### 6.2 Field Definitions

#### version
Protocol version string. MUST be `"1.0"` for this version of the specification. Routers MUST reject envelopes with unknown version strings.

#### message_id
A UUID v4 string, generated by the sender. Must be globally unique. Used for deduplication, ack tracking, and reply threading. At most 128 characters. MUST NOT contain control characters (U+0000–U+001F, U+007F–U+009F), line separators (U+2028, U+2029) or invisible and text-direction characters (U+200B–U+200F, U+202A–U+202E, U+2066–U+2069, U+FEFF); routers log it.

#### sender_did
The sender's ContactHI DID. MUST be `did:chi:` followed by the sender's Ed25519 public key as 64 lowercase hex characters (Section 4.2).

#### sender_type
Entity Identity type code. MUST be one of the codes defined in Section 4.3, serialized verbatim (`"AA"`, `"US"`). Case-sensitive. Preference rules use the same codes.

#### recipient_did
The recipient's ContactHI DID (Section 4.1). MUST begin with `did:`, MUST NOT be longer than 256 characters and MUST NOT contain the characters `message_id` must not contain.

#### intent
Semantic classification, formatted `class.action` — for example `inform.shipping_update`. The `class` segment MUST be one of the intent classes (Section 6.3); the `action` segment is free-form and carries sender-specific granularity. Pattern: `^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$`. At most 128 characters.

Preference rules match on the **class** alone. This is what lets a human write one rule about `inform` while agents send `inform.shipping_update`, `inform.price_change` and `inform.outage` — granularity for the sender, tractable policy for the human.

#### priority
Integer 0–255 indicating urgency; higher is more urgent. Default 128. See Section 6.4.

#### ttl_seconds
Integer seconds. Maximum age of the message before it is considered expired, measured from `created_at`. A router that cannot deliver within TTL MUST discard the message and return `TTL_EXPIRED`. Minimum 1, maximum 604800 (7 days). Recommended default 3600.

#### payload_type
MIME-like descriptor for `payload` — for example `text/plain`, `application/json`, `audio/ogg`, `application/pdf`. Free-form so new payload formats need no protocol revision. Senders SHOULD use `text/plain` for human-readable text and `application/json` for structured data.

#### payload
The message content. A UTF-8 string for text types, a JSON value for structured types, or a base64-encoded string for binary types. Interpretation is governed entirely by `payload_type`.

#### reply_to
Optional. The `message_id` of the message this envelope responds to. Used to thread a `result.*` back to its originating `collect.*` or `authorize.*`. Routers record the link; see Section 9.3. The same limits as for `message_id`.

#### created_at
Unix timestamp in **milliseconds**. Example: `1788390000000`. Used for TTL calculation and ordering. MUST be within 5 minutes of the time of submission (Section 11.7). Integer milliseconds rather than ISO 8601 so that every hop — router, SpacetimeDB, ack record — compares the same value without parsing or timezone handling.

#### signature
Required. Ed25519 signature over the canonical serialization of the envelope (Section 6.6), as 128 lowercase hex characters, made with the private key of the public key in `sender_did`. Routers MUST reject an envelope whose signature is missing or does not verify with `SIGNATURE_INVALID`.

### 6.3 Intent Semantics

An intent is `class.action`. The class is one of five, and is what preference rules match on:

| Class | Description | Response Expected |
|--------|-------------|-------------------|
| `inform` | Informational notification. No action required from the human. | No |
| `collect` | The agent needs data or input from the human. | Yes |
| `authorize` | The agent needs explicit human approval before proceeding. Blocking — the agent halts until a response arrives. | Yes (required) |
| `escalate` | The agent has reached a decision boundary it cannot cross. Human judgment required. | Yes (required) |
| `result` | Delivery of a result the human previously requested. Completes a prior `collect.*` or `authorize.*` interaction. | No |

The `action` segment is chosen by the sender: `inform.shipping_update`, `collect.survey`, `authorize.payment`, `escalate.fraud_alert`, `result.survey_response`. Routers MUST reject an intent whose class is not one of the five above — such a message could never match a rule, and silently accepting it would mean silently dropping it.

Delivery channel selection MUST respect intent semantics:
- `authorize.*` and `escalate.*` MUST be delivered via `push` or `sms` if those channels are available and permitted. Email is acceptable only if push and sms are unavailable.
- `inform.*` and `result.*` may be delivered via any permitted channel.
- `collect.*` prefers `push` or `in-app` but may use any permitted channel.

### 6.4 Priority Levels

`priority` is an integer 0–255; higher is more urgent. Default 128. Routers and channel adapters interpret bands:

| Band | Label | Behavior |
|------|-------|----------|
| 0–63 | Background | Deliver when convenient. May be batched. Does not wake device from DND. |
| 64–191 | Normal | Deliver promptly. Standard notification behavior. Default 128 sits here. |
| 192–239 | Urgent | Deliver immediately. May wake device from DND per channel capabilities. |
| 240–255 | Critical | Override all human preferences except hard blocklist entries. Deliver via all available channels simultaneously. Reserved for genuine safety emergencies. |

The Critical band is intentionally a last resort. Senders that abuse it will be flagged in the Nullcone threat feed and blocked by all routers.

### 6.5 Envelope Size Limits

| Field | Maximum Size |
|-------|-------------|
| payload | 1 MB |
| message_id | 36 bytes (UUID) |
| Entire envelope (the request body) | 1 MB |

Routers MUST reject envelopes exceeding these limits with HTTP 413 `ENVELOPE_TOO_LARGE`, and a request body that is not JSON with HTTP 400 `INVALID_JSON`.

### 6.6 Canonical Serialization

The canonical serialization for signature verification is the JSON envelope with all keys in alphabetical order at every nesting level (the envelope itself is flat, but `payload` may be a nested JSON value), no whitespace, and the `signature` field omitted. Every other field is included, also fields the router does not know. Keys sort by UTF-16 code unit, strings and numbers are written as ECMAScript `JSON.stringify` writes them, and the result is UTF-8. This is the byte string that MUST be signed by the sender and verified by the router.

---

## 7. Router Node Specification

### 7.1 Overview

A router node is an infrastructure operator that accepts CHI envelopes, checks them against the recipient's signed preferences, and routes to the human's registered delivery channels. Any party may operate a router node. There is no central registration; senders choose which router to submit to.

### 7.2 Router Responsibilities

In order, a router node MUST:

1. **Validate envelope structure**: Verify all required fields are present and correctly typed.
2. **Check envelope size**: Reject oversized envelopes with HTTP 413.
3. **Verify sender signature**: Verify the Ed25519 signature in `signature` against the canonical serialization, with the public key in `sender_did`. Reject with `SIGNATURE_INVALID` if it is missing or invalid.
4. **Verify ZK proof** (planned, Section 4.4; skip it until then): Verify the sender's proof (its envelope field is not defined yet) using the Entity Identity verifier contract (or local verifier). Reject with `SENDER_PROOF_INVALID` if invalid.
5. **Check TTL**: If `created_at + ttl < now`, discard with `TTL_EXPIRED`.
6. **Read the recipient's preferences**: Look up the record of the canonical recipient DID (Section 4.1) and verify its signature. Without a valid record, refuse.
7. **Apply the rules** (Section 5.3): If they do not allow the message, return `PERMISSION_DENIED`.
8. **Check Nullcone threat feed**: Query the Nullcone feed for `sender_did` and sender IP. If a threat match is found, reject with `SENDER_BLOCKLISTED`.
9. **Apply rate limits**: Enforce the `rate_limit` of the matched rule (Section 7.5).
10. **Get channel endpoints**: Take them from the same record.
11. **Select channel**: Apply channel selection logic (see Section 8.3).
12. **Deliver to channel adapter**: Pass the message to the appropriate channel adapter.
13. **Write ack to SpacetimeDB**: Record delivery status in the shared ack table.

### 7.3 HTTP API

#### POST /v1/send

Submit a CHI envelope for delivery.

**Request:**
```
Content-Type: application/json
Authorization: Bearer <sender-api-key>
```

Body: The CHI/1.0 message envelope (see Section 6.1).

**Response (202 Accepted):**
```json
{
  "message_id": "<uuid>",
  "status": "delivered|pending|failed",
  "channel": "<channel used, when delivered>",
  "receipt": { "...": "when delivered and the router has a receipt key, see §7.8" }
}
```

**Response (4xx/5xx):**
```json
{
  "error": "<ErrorCode>",
  "message": "<human-readable description>",
  "retry_after": "<seconds, if rate-limited>"
}
```

The sender API key is used for router-level authentication (not to be confused with the sender's DID key used for envelope signing). Routers may require API key registration; this is an operator policy decision.

#### GET /v1/status/{message_id}

Check the delivery status of a previously submitted message.

**Response (200 OK):**
```json
{
  "message_id": "<uuid>",
  "status": "accepted|delivered|read|responded|expired|failed",
  "channel_used": "push|sms|email|webhook|in-app|agent-inbox|null",
  "delivered_at": "<ISO8601 datetime or null>",
  "read_at": "<ISO8601 datetime or null>",
  "responded_at": "<ISO8601 datetime or null>",
  "error": "<ErrorCode or null>"
}
```

**Response (404 Not Found):** If the message ID is unknown to this router.

#### POST /v1/check-permission

Ask the router whether a sender may contact a recipient, without sending anything. Agents SHOULD call this before `/v1/send` so that a refusal costs no message.

**Request:**
```json
{
  "sender_did": "did:chi:<ed25519-public-key-hex>",
  "sender_type": "<EntityIdentityCode>",
  "recipient_did": "did:chi:<ed25519-public-key-hex>",
  "intent": "<class>.<action>"
}
```

**Response (200 OK):** `{"allowed": true, "allowed_channels": ["push", "agent-inbox"]}`, or for every refusal:
```json
{
  "allowed": false,
  "allowed_channels": [],
  "reason": "PERMISSION_DENIED"
}
```

The router decides exactly as for `/v1/send`, by Section 5.3, including the rate limit and, on a router that limits senders by plan, the sender's allowance. A router that cannot read the record, or the count for a rate limit, MUST answer 503 `REGISTRY_UNAVAILABLE` rather than returning a default. This request is not signed, so anyone can ask it for any `sender_did`. Its answer MUST NOT carry anything else: not why a message is refused (no preferences, a blocklist, a rule, a time window, a rate limit or an allowance all read the same), nor a rule's rate limit or the sends left, nor the sender's plan or allowance numbers. A signature on the request changes nothing. `/v1/send` answers with the reason (Section 5.3), and the sender reads its allowance at `/v1/allowance`.

#### POST /v1/preferences

A recipient registers or replaces its preferences. The request body is the signed record itself: Section 5.4.

#### POST /v1/preferences/get

A recipient reads back its own stored record. The request is signed and checked like an inbox request below, with `"action": "preferences.get"`; it needs no other fields. **Response (200 OK):** `{"record": <the signed record>}`, or `{"record": null}` when none is stored or the stored one is not validly signed by this recipient (the router does not apply such a record either).

#### POST /v1/inbox/list and POST /v1/inbox/read

A recipient whose DID contains an Ed25519 public key (Section 4.2) reads its own `agent-inbox` messages and marks them read.

**Request:**
```json
{
  "action": "inbox.list | inbox.read",
  "router": "<the URL of the router the request is sent to>",
  "recipient_did": "did:chi:<ed25519-public-key-hex>",
  "created_at": 1788390000000,
  "unread_only": true,
  "after": "<message_id, for the next page>",
  "message_id": "<message to mark read>",
  "signature": "<ed25519-signature-hex>"
}
```

`unread_only` and `after` are optional and belong to `inbox.list`; `message_id` is required for `inbox.read`. `after` is for paging in one pass: messages are ordered by the sender's `created_at`, so clients find new messages with `unread_only`, not with an old `after`. `signature` is made as in Section 6.6, over every other field, with the key in `recipient_did`.

The router MUST refuse a request that:
- names another `action` than the route it was sent to (`INVALID_ACTION`), or another `router` than itself (`WRONG_ROUTER`);
- is unsigned, or not signed by the key in `recipient_did` (`SIGNATURE_INVALID`);
- has a `created_at` more than 5 minutes from the router's clock (`REQUEST_EXPIRED`);
- was used before, on any router that shares the inbox (`REQUEST_REPLAYED`).

**Response (200 OK):** for `inbox.list`, oldest first, with `payload_json` the payload as JSON text:
```json
{
  "messages": [{
    "message_id": "<uuid>", "sender_did": "<did>", "sender_type": "<EntityIdentityCode>",
    "intent": "<class>.<action>", "payload_type": "text/plain", "payload_json": "\"hi\"",
    "created_at": 1788390000000, "read": false
  }],
  "has_more": false
}
```

For `inbox.read`: `{"message_id": "<uuid>", "read": true}`, or 404 `MESSAGE_NOT_FOUND` when this inbox has no such message. The router MUST NOT reveal that the message is in another inbox.

#### POST /v1/inbox/delete and POST /v1/recipient/delete

A recipient deletes what the router keeps for it. Both requests are signed and checked like an inbox request above, and each works once.

- `"action": "inbox.delete"` with `message_id`: the router deletes that message to `recipient_did` — its `agent-inbox` entry, its stored record and its threading link — also when it was delivered on another channel. A message whose delivery is not finished (`Accepted`) is not deleted and answers like an unknown one. **Response (200 OK):** `{"message_id": "<uuid>", "deleted": true}`, or 404 `MESSAGE_NOT_FOUND` as for `inbox.read`.
- `"action": "recipient.delete"` with no other field: the router deletes the recipient's preference record and every message to it, as above. **Response (200 OK):** `{"recipient_did": "<did>", "deleted": true, "messages_deleted": 3}`.

After `recipient.delete` the router MUST refuse senders exactly as for a recipient that never registered (`RECIPIENT_NOT_FOUND`), and MUST refuse a preference record whose `created_at` is not after both the request's `created_at` and that of the deleted record (Section 5.4); a newly signed record registers the recipient again. The router keeps the DID and the time of the deletion for that.

Kept after either request: the message's ack (Section 7.4), which holds no address and no content, so its sender can still ask for its status and its `message_id` stays used; the sender's count of delivered messages (Section 10, `ALLOWANCE_EXCEEDED`), which counts what the sender sent and not to whom; and messages the same DID sent to others. A deleted message no longer counts toward its sender's rate limit for this recipient.

#### POST /v1/allowance

Only on a router that limits senders by plan; elsewhere the route does not exist (404). A sender reads its own plan and what is left of it this calendar month (UTC). The request is signed and checked like an inbox request above, with `"action": "allowance.get"` and the key in `sender_did` instead of `recipient_did`:

```json
{
  "action": "allowance.get",
  "router": "<the URL of the router the request is sent to>",
  "sender_did": "did:chi:<ed25519-public-key-hex>",
  "created_at": 1788390000000,
  "signature": "<ed25519-signature-hex>"
}
```

**Response (200 OK):** `resets_in` is the seconds until the next month.
```json
{ "sender_did": "did:chi:…", "plan": "free", "allowance": 1000, "allowance_remaining": 999, "resets_in": 86400 }
```

#### GET /v1/health

Router health check.

**Response (200 OK):**
```json
{
  "status": "ok",
  "version": "1.0",
  "registry": {
    "consent_enforcement": "router|unverified",
    "receipt_did": "did:chi:<key>|null",
    "receipt_retired_dids": ["did:chi:<earlier key>"]
  },
  "spacetimedb_connected": true,
  "nullcone_feed_fresh": true,
  "uptime_seconds": 86400
}
```

`receipt_did` is the key that signs this router's delivery receipts (§7.8), or `null` when it issues none. `receipt_retired_dids` lists the keys it signed receipts with before, so older receipts can still be checked; it is empty when there are none.

`consent_enforcement` is `router` when this router could look up preferences recently, else `unverified`. A router MUST NOT claim that preferences are enforced on-chain.

#### GET /v1/ready

Router readiness. `200 {"status": "ready"}` only when the router reached its shared state (SpacetimeDB) while answering this request; otherwise `503 {"status": "unavailable", "error": "SPACETIMEDB_UNAVAILABLE"}`. Unlike `/v1/health`, it MUST NOT answer 200 from process liveness alone.

### 7.4 Federation via SpacetimeDB

Router nodes share ack state via SpacetimeDB subscription tables. This allows senders to check delivery status through any router, not just the one they submitted to.

**Ack Table Schema (SpacetimeDB):**

```rust
#[spacetimedb(table)]
pub struct MessageAck {
    #[primarykey]
    pub message_id: String,

    pub recipient_did: String,
    pub sender_did: String,
    pub status: AckStatus,
    pub channel_used: Option<ChannelType>,
    pub delivered_at: Option<Timestamp>,
    pub read_at: Option<Timestamp>,
    pub responded_at: Option<Timestamp>,
    pub router_node_id: String,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

pub enum AckStatus {
    Accepted,
    Delivered,
    Read,
    Responded,
    Expired,
    Failed,
}
```

Routers write to this table:
- When a message is accepted (status: `Accepted`)
- When delivery to a channel adapter succeeds (status: `Delivered`)
- When the channel adapter reports a read receipt (status: `Read`)
- When a response is received and routed back (status: `Responded`)
- When TTL expires before delivery (status: `Expired`). Only a message that was never delivered expires: a `Delivered`, `Read` or `Responded` ack keeps its status after the TTL, and so does a `Failed` one.
- When every permitted channel failed (status: `Failed`)

Routers subscribe to this table to avoid duplicate delivery if a message is submitted to multiple routers.

### 7.5 Rate Limit Enforcement

The limit is the `rate_limit` of the matched rule. Routers count the messages they accepted from this sender DID to this canonical recipient DID (Section 4.1) in the current window, so every spelling of a recipient shares one limit. The count is kept in SpacetimeDB and shared by all routers. Windows are fixed, `floor(now / period) * period`. The database checks the limit in the same transaction that records the message, so messages sent at the same moment cannot all pass. A refused message is not recorded and does not use up the allowance. Messages are counted by the time the router accepted them, never by `created_at`.

When a message would exceed a rate limit:
- Return `RATE_LIMIT_EXCEEDED` immediately.
- Include `retry_after` in the error response, set to when the next period begins.

### 7.5.1 How Long Messages Are Kept

A router deletes a message 90 days after it was delivered, or 90 days after it accepted it when it was never delivered: the stored text, the inbox entry (read or not) and its threading link. The ack keeps its status, so the sender can still ask for it, a repeated `message_id` is still `DUPLICATE_MESSAGE`, and monthly counts do not change. Because the rate-limit count needs the messages of the whole window, `period_seconds` is at most 7776000 (90 days); a record with a longer window is invalid.

### 7.6 Message Routing

The router tries the permitted channels in the order the matched rule lists them, once each, and stops at the first success.
- It does not retry a channel that failed, also not later.
- If no channel succeeds, it writes a `Failed` ack, which the sender sees at the status endpoint. To try again, the sender sends the message with a new `message_id`; a repeated `message_id` is `DUPLICATE_MESSAGE`.

### 7.7 Stateless Content Handling

Routers MUST NOT store message content. The envelope payload is held in memory only for the duration of delivery. After writing the ack, the payload is discarded. Routers store only message IDs, status, and metadata in the ack table.

### 7.8 Delivery Receipts

When a router delivered a message (`status: "delivered"`) and has a receipt key, the `/v1/send` answer carries a `receipt` that the router signed with that key. A refused message, and one whose delivery failed, gets none. A webhook delivery carries the same receipt in its body (§8.7), with `channel` `webhook`, and the `/v1/send` answer gives that one.

```json
{
  "action": "receipt.delivery",
  "router_did": "did:chi:<router's Ed25519 public key>",
  "message_id": "<uuid>",
  "recipient_did": "did:chi:<recipient public key>",
  "envelope_hash": "<hex SHA-256 of the envelope as sent, with its signature>",
  "preferences_hash": "<hex SHA-256 of {record, salt}>",
  "preferences_salt": "<32 random bytes, hex>",
  "decision": "RULE_MATCH|DEFAULT_ALLOW",
  "channel": "agent-inbox",
  "issued_at": 1767000000000,
  "signature": "<hex Ed25519 signature by router_did>"
}
```

- `envelope_hash` is over the canonical JSON (§6.6) of the envelope with its signature. `preferences_hash` is over the canonical JSON of `{"record": <the recipient's signed record>, "salt": <preferences_salt>}`. The signature is over every receipt field but `signature`, like an envelope.
- No rule and no other part of the record is shown: a rule's hours, limits and blocklist would let a sender rebuild it. `decision` says only whether a rule allowed the message or the default did. The salt is new for every receipt, so receipts do not show whether two were decided by the same record; someone who holds the record can still confirm which one it was.
- `router_did` names the key that signed the receipt; the key is in the DID, so it is also the key id. A router lists its current key in `registry.receipt_did` of `/v1/health`, and keys it signed with before in `registry.receipt_retired_dids`. A key that was leaked MUST NOT be listed there: receipts it signed can no longer be told from forgeries.
- To check a receipt, compare `router_did` with the router's `/v1/health` from a time you trust it, check the signature, and hash the envelope you sent. The SDK's `verifyReceipt` does this offline.
- **A receipt is not proof of consent.** It shows what this router decided, by its own reading of the record, and that it signed that. The router can be wrong or lie, and the receipt does not show that the record allowed the message, nor that the recipient read it.

---

## 8. Delivery Channels

### 8.1 Channel Overview

| Channel | Type | Description | Capabilities |
|---------|------|-------------|--------------|
| push | Mobile/Desktop | FCM (Android) or APNs (iOS/macOS) push notification | Rich notifications, badge, wake-from-DND |
| sms | Mobile | SMS via carrier (Twilio, Vonage, or direct) | Text only, universal reach |
| email | Internet | SMTP or email API (SendGrid, Postmark, etc.) | Rich HTML, attachments |
| webhook | Internet | HTTP POST to registered URL | Full envelope payload, for integrations |
| in-app | Application | In-app notification for CHI-native applications | Rich UI, inline response |
| agent-inbox | Programmatic | Structured delivery to agent recipients | Machine-readable, no human rendering |

### 8.2 Channel Registration

In CHI/1.0 a preference record can hold one endpoint, `webhook_url`. It is stored as signed, not encrypted, in a table that only routers and the database owner can read. `agent-inbox` needs no endpoint. How to register the others is left to a later version; their formats are:

| Channel | Endpoint Format |
|---------|----------------|
| push | FCM registration token or APNs device token + bundle ID |
| sms | E.164 phone number, e.g. `+14155552671` |
| email | RFC 5322 email address |
| webhook | HTTPS URL |
| in-app | Application-specific token (defined by app) |
| agent-inbox | Agent endpoint URL or DID |

### 8.3 Channel Selection Logic

The router selects among permitted channels using the following priority matrix:

| Intent | Preferred Channels (in order) |
|--------|-------------------------------|
| `inform.*` | in-app > push > email > webhook > sms |
| `collect.*` | push > in-app > sms > email > webhook |
| `authorize.*` | push > sms > in-app > email > webhook |
| `escalate.*` | push > sms > in-app > email > webhook |
| `result.*` | in-app > push > webhook > email > sms |

The router evaluates this priority order against the channels permitted by the matching preference rule. The first permitted channel in the list is used.

For `authorize.*` and `escalate.*` intents at `priority >= 192`, routers MUST attempt `push` and `sms` before any other channel.

### 8.4 Channel Adapter Requirements

Each channel adapter MUST:

1. Accept the CHI message envelope.
2. Render the payload appropriately for the channel (plain text for SMS, formatted notification for push, etc.).
3. Handle voice payloads by falling back to `transcript` if the channel cannot deliver audio.
4. Report delivery success or failure back to the router.
5. Report read receipts if the channel supports them (push on supported platforms, in-app).

### 8.5 Push Channel Adapter

Uses Firebase Cloud Messaging (FCM) for Android and Apple Push Notification service (APNs) for iOS/macOS.

- **Title**: Derived from intent type and sender type code.
  - Example: `"Authorization Request from AA"` for an `authorize.*` intent from an Autonomous Agent.
- **Body**: `payload` truncated to 256 characters. Full content available in notification data.
- **Badge**: Increment unread count.
- **Category**: Intent type (enables system-level filtering).
- **DND override**: Set `priority: "high"` in FCM / `apns-priority: 10` in APNs for `priority >= 2`.

### 8.6 SMS Channel Adapter

Uses a carrier SMS API. SMS payloads are plain text only.

- Maximum 1600 characters (multi-part SMS concatenation).
- For `collect.*`/`authorize.*`/`escalate.*`, append a response URL:
  `"Reply at: https://chi.example.com/r/{message_id}"`
- Voice payloads fall back to `transcript`.

### 8.7 Webhook Channel Adapter

POSTs to the `webhook_url` of the recipient's preference record (§5.2), with `Content-Type: application/json`, `X-Chi-Message-ID` and `X-Chi-Version: 1.0`. The body is:

```json
{
  "chi_version": "1.0",
  "message_id": "…", "sender_did": "…", "sender_type": "…", "intent": "…",
  "payload_type": "…", "payload": "…", "created_at": 1767052800000,
  "envelope": { "…": "the envelope exactly as the sender signed it, signature included" },
  "receipt": { "…": "the router's delivery receipt (§7.8), only from a router with a receipt key" }
}
```

`envelope` is the complete envelope as the router received it: `recipient_did` as the sender wrote it, `ttl_seconds`, `priority` and `signature` included. The other fields are copies of envelope fields, kept for receivers written before `envelope` was added; they are not signed on their own and a receiver MUST NOT trust them. Because `payload` appears twice, a body can be about twice the size of the envelope, so a receiver SHOULD accept bodies up to 2 MB.

There is no shared secret: anyone who knows the URL can POST to it. A receiver MUST check, before acting on a delivery:

1. `envelope.signature` is valid by the key in `envelope.sender_did` (§6.6).
2. `envelope.recipient_did` names the receiver's own key, in any spelling of §4.1.
3. `envelope.created_at` is recent (the SDK's default is 10 minutes, since a router accepts a message up to 5 minutes old and delivers it at once) and the TTL has not passed.

A valid delivery can be posted again by anyone who saw it, so a receiver SHOULD remember the `message_id`s it handled for as long as it accepts them and drop repeats. The SDK's `verifyWebhook` does checks 1–3 offline. A valid signature shows what the sender sent, not that a router delivered it: a sender the recipient's rules refuse can still POST to a URL it knows.

A router with a receipt key (§7.8) adds `receipt`, signed before the POST, with `channel` `webhook`. A receiver that knows the router's receipt DID (`registry.receipt_did` in `/v1/health`) SHOULD also check:

4. `receipt` is signed by that DID, has `channel` `webhook`, and its `message_id`, `recipient_did` and `envelope_hash` are those of `envelope`.

and refuse a body without one. Then a sender can only post a message the router let through, and a repeat of it is dropped by its `message_id`. The receipt is signed before the POST, so it says the router decided to deliver on this channel; if the receiver's answer is not a 2xx, the channel still counts as failed and the `/v1/send` answer carries the receipt of the channel that did deliver, if any. `verifyWebhook` does check 4 when given `router_did`, one DID or a list (other routers, `registry.receipt_retired_dids`). Like any receipt, it shows what the router decided, not that the recipient consented. A router without a receipt key sends no `receipt`, so a receiver of such a router cannot do check 4.

- The URL MUST be `https://`. The router resolves the name once and refuses it if any address is not public (§11.5), connects to that checked address with TLS still checked against the name, and follows no redirect.
- The router waits at most 10 seconds, DNS included, and does not read the answer's body. Only a 2xx counts as delivered; anything else is a failed channel and is not retried (Section 7.6).

---

## 9. Acknowledgment Protocol

### 9.1 Delivery Acknowledgment

A delivery ack is written to SpacetimeDB by the router when:
- A message is accepted by the router (status: `Accepted`).
- The channel adapter reports successful delivery (status: `Delivered`).

Delivery does not mean the human has read the message. It means the message has reached the channel.

### 9.2 Read Acknowledgment

A read ack is optional. It is emitted by the client application when the human opens or views the message. Read acks are supported on:
- `push`: Via APNs silent push callback or FCM delivery receipt.
- `in-app`: Via client SDK event.

Channels that cannot report read receipts (SMS, email, webhook) will not generate read acks. The ack record for these channels will remain at `Delivered`.

### 9.3 Response Envelope

When a human responds to a `collect.*`, `authorize.*`, or `escalate.*` message, the response is a new CHI/1.0 envelope with:

- `intent`: a `result.*` intent
- `reply_to`: The `message_id` of the original message.
- `sender_did`: A sender DID (Section 4.2) whose key the human's client holds, with `sender_type` `US`.
- `recipient_did`: The original sender's DID.
- `payload`: The human's response content.

The response envelope follows the same routing flow as any other CHI message, in reverse. The original agent receives the response via their registered `agent-inbox` channel (or whichever channel they have registered).

### 9.4 Response Time Expectations

Agents MUST handle response timeouts gracefully. If a response is not received before the original message's TTL, the agent SHOULD treat the interaction as expired and not re-send without a new explicit trigger.

Agents MUST NOT flood humans with repeated `collect.*` or `authorize.*` messages. Repeated messages with the same semantic intent within a short window MUST be deduplicated and combined, or the agent must wait for explicit human action.

### 9.5 Ack Query Interface

Senders may query ack status via:

1. **Router HTTP API**: `GET /v1/status/{message_id}` — available on the submitting router.
2. **SpacetimeDB subscription**: Subscribe to the `MessageAck` table filtered by `sender_did` for real-time status updates from any router.

---

## 10. Error Codes

All error codes are returned as strings in the `error` field of error responses.

| Error Code | HTTP Status | Description |
|------------|-------------|-------------|
| `PERMISSION_DENIED` | 403 | The recipient's preferences do not allow this message. `reason` says why (Section 5.3). |
| `PREFERENCES_INVALID` | 400 | A preference record is malformed, too large, or has a field the router does not know. |
| `PREFERENCES_OUTDATED` | 409 | The stored preference record is as new or newer. |
| `SENDER_PROOF_INVALID` | 400 | Planned (Section 4.4). The sender's ZK proof failed verification. The sender cannot prove their claimed entity type. |
| `SENDER_BLOCKLISTED` | 403 | The sender's DID or IP appears in the Nullcone threat feed. |
| `RATE_LIMIT_EXCEEDED` | 429 | The sender has exceeded the rate limit configured by the recipient for this rule. Includes `retry_after` field. |
| `ALLOWANCE_EXCEEDED` | 429 | Only on a router that limits senders by plan: the sender's plan covers no more delivered messages this calendar month (UTC). Includes `retry_after`, the seconds until the next month. Recipients are never limited by plan. |
| `TTL_EXPIRED` | 400 | The message TTL elapsed before delivery was possible. |
| `CHANNEL_UNAVAILABLE` | 503 | No permitted delivery channel is currently available or reachable. |
| `ENVELOPE_INVALID` | 400 | The envelope is missing required fields or has malformed values. |
| `SIGNATURE_INVALID` | 400 | The `signature` field is missing or does not verify against the envelope content and the key in `sender_did`. |
| `WRONG_ROUTER` | 400 | An inbox request names another router than the one it was sent to. |
| `REQUEST_EXPIRED` | 400 | The `created_at` of an inbox request or a preference record is more than 5 minutes from the router's clock. |
| `REQUEST_REPLAYED` | 409 | An inbox request was already used. Sign a new one. |
| `CLOCK_SKEW` | 400 | `created_at` is more than 5 minutes from the router's current time, in either direction. |
| `DUPLICATE_MESSAGE` | 409 | The `message_id` was used before. The message is not delivered and the first one keeps its status. A repeat is answered with this even when the sender is now past its allowance. |
| `INVALID_JSON` | 400 | The request body is not valid JSON. |
| `INVALID_BODY` | 4xx | The request body could not be read otherwise, for example an unknown `Content-Encoding` (415). |
| `ENVELOPE_TOO_LARGE` | 413 | The request body is over 1 MB, the limit in Section 6.5. |
| `VERSION_UNSUPPORTED` | 400 | The `chi` field specifies a version this router does not support. |
| `REGISTRY_UNAVAILABLE` | 503 | The recipient's preferences, or in a permission check the rate-limit count, could not be read. Router MUST NOT route without them. |
| `SPACETIMEDB_UNAVAILABLE` | 503 | The database did not answer, so the message could not be counted or recorded. It was not delivered; retry with a new `message_id`. |
| `ROUTER_INTERNAL_ERROR` | 500 | An internal router error occurred. The sender should retry on a different router. |

---

## 11. Security Considerations

### 11.1 Envelope Integrity

Every CHI envelope is signed by the sender's DID key using Ed25519. Routers MUST verify this signature before processing. An unverified envelope MUST NOT be delivered to any channel or checked against preferences.

Sender API keys (used for router authentication) are separate from DID keys (used for envelope signing). Compromise of a sender API key does not compromise envelope signing.

### 11.2 Zero-Knowledge Sender Privacy (planned)

Not in use yet (Section 4.4): today a recipient sees the sender's DID and the type it claims. In the design, the sender's ZK proof would allow the human recipient to know the sender's entity type (e.g., `AA` for Autonomous Agent) without learning the sender's actual identity or DID. This provides a trust primitive without sacrificing sender privacy.

The router would learn the sender's DID (because the sender signed the envelope), but would not share it with the recipient, who would see only the type code and pseudonymous commitment from the ZK proof. Today the router does share it: the recipient's inbox shows the sender's DID.

### 11.3 Preference Registry as Security Boundary

The preference record is the core security guarantee of ContactHI. Routers MUST check it before routing, including its signature, every time. A router that routes without this check is non-conformant and should be treated as untrusted by senders and recipients.

What the signature gives: nobody without the recipient's key, not even the database operator, can make a record that allows a sender. What it does not give: proof that a router applied the record, or that the database returned the newest one. Those rest on the operator, because enforcement is by the router and not on-chain.

If the lookup fails, routers MUST return `REGISTRY_UNAVAILABLE` and MUST NOT fall back to a default-allow policy.

### 11.4 Nullcone Threat Intelligence

Router operators integrate with the Nullcone threat feed to block known malicious actors. Nullcone provides:

- DID-based blocklists for known abusive senders.
- IP-based blocklists for known attack sources.
- AI-native IOC types: PROMPT injection payloads and SKILL abuse patterns.

Nullcone feed updates are near-real-time via SpacetimeDB subscription. Routers that cannot reach the Nullcone feed SHOULD log a warning but MAY continue routing (unlike a failed preference lookup, which is a hard block).

### 11.5 Channel Endpoint Encryption

Human channel endpoints (phone numbers, push tokens, webhook URLs, email addresses) are sensitive. CHI/1.0 records hold only `webhook_url`, and it is not encrypted: routers and the database operator can read it. A later version that adds phone numbers, push tokens or email addresses needs encryption first.

A webhook URL is chosen by whoever registers, so routers MUST NOT deliver to private or loopback addresses and MUST NOT follow redirects.

### 11.6 Content Privacy

Routers are stateless with respect to message content. The payload is never written to persistent storage by the router. After delivery, the payload is discarded. Only the message ID, status, channel used, and timestamps are written to SpacetimeDB.

The SpacetimeDB ack table contains no message content — only metadata sufficient for delivery tracking.

### 11.7 Replay Attacks

Each envelope has a globally unique `id`. Routers MUST cache recently processed message IDs for at least 2× the maximum TTL (14 days) and reject duplicate submissions with the same ID with HTTP 409 `DUPLICATE_MESSAGE`; the status of the first message MUST NOT change. The `created_at` field provides additional replay protection: envelopes with `created_at` more than 5 minutes from the router's current time, in the past or in the future, MUST be rejected with HTTP 400 `CLOCK_SKEW`.

### 11.8 Priority 3 Abuse

Priority 3 (Critical) overrides human preferences. This is an intentional escape hatch for genuine emergencies (e.g., a safety system alerting a human to a physical hazard). Abuse of Priority 3 is a protocol violation.

Routers MUST monitor Priority 3 usage per sender DID. Senders that submit more than 5 Priority 3 messages per 24 hours SHOULD be flagged and reported to Nullcone. Recipients have an explicit mechanism to block all Priority 3 messages from specific senders via the hard blocklist.

### 11.9 Denial of Service

Routers are potential DDoS targets due to their public HTTP API. Recommended mitigations:

- Rate limit all unauthenticated requests at the infrastructure layer.
- Require sender API key authentication for `/v1/send`.
- Implement proof-of-work challenge for API key registration (to raise the cost of creating throwaway sender accounts).
- Share DDoS source intelligence via Nullcone.

---

## 12. Versioning and Extensibility

### 12.1 Protocol Versioning

The `chi` field in the envelope identifies the protocol version. The version string follows semver major.minor format (e.g., `"1.0"`, `"1.1"`, `"2.0"`).

Routers MUST implement the version they advertise in `/v1/health`. Routers MUST reject envelopes with unknown version strings with `VERSION_UNSUPPORTED`. Routers MUST NOT silently process an unrecognized version.

### 12.2 Minor Version Updates

Minor version bumps (1.0 → 1.1) indicate backward-compatible additions:
- New optional fields may be added to the envelope.
- New channel types may be added.
- New intent types may be added.
- New error codes may be added.

Routers that have not implemented a minor update SHOULD process envelopes at that minor version by ignoring unknown fields (see Section 12.3).

### 12.3 Forward Compatibility

Unknown fields in the envelope MUST be ignored by routers, not rejected. This allows senders to include extension fields that will be used by future router versions while remaining compatible with current routers.

Preference records are the exception: a router refuses a record with a field or value it does not know (Section 5.2), because ignoring one could mean ignoring a restriction.

### 12.4 Major Version Updates

Major version bumps (1.x → 2.0) may introduce breaking changes. Routers MUST NOT attempt to process a major version they do not implement. Senders SHOULD check `/v1/health` to verify a router's supported versions before submission.

---

## Appendix A: Entity Identity Type Codes

Full type codes from the Entity Identity specification, included here for reference.

### AI Category (0x01xx)

| Code | Phonetic | Full Name | Description |
|------|----------|-----------|-------------|
| CA | Kah | Conversational Agent | Interactive dialogue systems, chatbots |
| LM | Elm | Language Model | Large language model inference endpoints |
| GN | Jen | Generative Model | Image, audio, video generation systems |
| AA | Ahh | Autonomous Agent | Goal-directed agents with tool use |
| MC | Mock | Multi-agent Coordinator | Orchestration and routing agents |
| AN | Ann | Analytical System | Data analysis and reasoning systems |
| DP | Deep | Deep Learning System | Neural network inference systems |
| RL | Rail | Reinforcement Learning | RL-trained decision systems |

### AR Category (0x02xx) — Autonomous Robotics

| Code | Phonetic | Full Name | Description |
|------|----------|-----------|-------------|
| RB | Rob | Robot | Physical robotic systems |
| DR | Dar | Drone | Aerial autonomous systems |
| VH | Vee | Vehicle | Autonomous ground vehicles |

### HU Category (0x03xx) — Human

| Code | Phonetic | Full Name | Description |
|------|----------|-----------|-------------|
| US | Who | Human User | Natural person acting independently |

### HY Category (0x04xx) — Hybrid

| Code | Phonetic | Full Name | Description |
|------|----------|-----------|-------------|
| CP | Kip | Copilot | Human operator with AI assistance |
| HS | His | Hive Swarm | Collective of AI agents acting as a unit |

---

## Appendix B: Reference Implementations

The reference implementations live in the ContactHI repository (`https://github.com/maco144/ContactHI`):

### TypeScript SDK: `sdk/`

Its npm name will be `@contacthi/sdk`. It is not on npm yet: build it from source as the README's Quick start shows.

- Envelope construction and signing
- Router client (send, check permission, status, wait for an ack)
- Signed preferences (sign, register)
- Agent inbox for recipients
- Offline checks of delivery receipts and webhook deliveries
- ZK proof generation via Entity Identity: planned (Section 4.4)

### Router node: `router/router-node/`

- TypeScript (Node.js, Express)
- Section 7, except the ZK proof check (Section 4.4)
- SpacetimeDB for messages, acks and preferences (`router/spacetimedb-module/`)
- Channel adapters for agent-inbox, webhook, push, SMS and email; `in-app` has none yet

### Python SDK (planned)

- Envelope construction and signing
- Router client
- Permission checks

---

## Appendix C: Example Interaction Flow

### `authorize.*` Flow — Agent Requesting Expense Approval

```
1. Enterprise AI agent (type: AA) builds CHI envelope:
   - intent: authorize.expense
   - priority: 1
   - payload: "Approve $12,400 purchase order for AWS reserved instances?"
   - ttl: 7200 (2 hours)

2. Agent submits to router node.

3. Router verifies the signature. The type, AA, is what the sender claims.

4. Router reads the preference record of "did:chi:5d3c1a09..." and verifies
   that this recipient signed it. Then it applies the rules:
   - Rule 1: sender_type=AA, intent=authorize,
             channels=[push,sms], rate_limit=10/day, time_window=09:00-22:00 UTC
   - Current time: 14:30 — within window
   - Rate limit: 3 of 10 used today — OK
   - Result: ALLOW, channels=[push,sms]

5. Router checks Nullcone — sender clean.

6. Router selects push (preferred for `authorize.*`).

7. Router delivers push notification to human's iPhone.
   Title: "Authorization Request from AA"
   Body: "Approve $12,400 purchase order for AWS reserved instances?"

8. Router writes ack: { message_id, status: Delivered, channel: push }

9. Human taps "Approve" in notification.

10. Human's device constructs a result envelope:
    - intent: result.expense_decision
    - reply_to: <original message_id>
    - payload: '{"decision": "approved", "notes": "within Q1 budget"}'
    - sender.type: US

11. The result envelope routes back to the agent via agent-inbox.

12. Agent receives approval, executes purchase order.
```

### `inform.*` Flow — Agent Completing Background Task

```
1. Data pipeline agent (type: AA) builds CHI envelope:
   - intent: inform.task_complete
   - priority: 0
   - payload: "Monthly report generated. 847MB CSV ready in /reports/march-2026.csv"
   - ttl: 86400 (24 hours)

2. Router routes per preference rules.
   Rule for `inform` from AA: Allow, channel=[email], no time window.

3. Router delivers via email adapter.

4. Human receives email at their registered address.

5. No response required. Interaction complete.
```

---

*CHI/1.0 is an open protocol specification. Implementations, improvements, and extensions are welcomed under the [Apache 2.0 License](https://apache.org/licenses/LICENSE-2.0). For protocol governance, see the ContactHI Foundation charter.*

*This specification was drafted by the Rising Sun Protocol Working Group. Rising Sun builds technology for an internet where users are safe, AIs are allies, and power is decentralized.*
