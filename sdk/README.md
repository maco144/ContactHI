# @contacthi/sdk

TypeScript SDK for **CHI/1.0** — an open async communication protocol for the agentic era.

ContactHI lets AI agents and humans send async messages to other humans, routing through a federated network of router nodes that check the recipient's signed preferences before delivering. Recipients control exactly who can contact them, how often, and via which channels.

---

## Quick Start

Not on npm yet: build it from source.

```bash
git clone https://github.com/maco144/ContactHI
cd ContactHI/sdk && npm install && npm run build
cd /path/to/your-project && npm install /path/to/ContactHI/sdk
```

```typescript
import { ChiClient, didFromPrivateKey } from '@contacthi/sdk'

const private_key = process.env.CHI_PRIVATE_KEY!  // 32-byte ed25519 key, hex

const client = new ChiClient({
  router_url:    'https://chi.delivery',
  sender_did:    await didFromPrivateKey(private_key),
  sender_type:   'AA',  // Autonomous Agent
  private_key,
})

// Check permission before sending
const perm = await client.checkPermission({
  recipient: 'did:chi:<recipient public key>',
  intent: 'inform.shipping_update',
})

if (perm.allowed) {
  const { message_id } = await client.send({
    to:      'did:chi:<recipient public key>',
    intent:  'inform.shipping_update',
    content: 'Your order has shipped.',
  })

  const ack = await client.waitForAck(message_id)
  console.log(ack.status)  // 'delivered'
}
```

---

## Installation

```bash
npm install @contacthi/sdk
# or
yarn add @contacthi/sdk
```

**Requirements**: Node.js 20.19 or newer on 20.x, or 22.12 or newer: the SDK is CommonJS and loads `@noble/ed25519`, an ES module, with `require`.

---

## API Reference

### `new ChiClient(config)`

Main SDK entry point.

```typescript
const client = new ChiClient({
  router_url:        'https://chi.delivery',  // required
  sender_did:        'did:chi:<public key>',         // required for sending
  sender_type:       'AA',                           // default: 'US'
  private_key:       'hex...',                       // 32-byte ed25519 key, required for sending
})
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `router_url` | `string` | yes | CHI router node base URL |
| `sender_did` | `string` | for sending | Your DID: `await didFromPrivateKey(private_key)`. A new key is a new identity. |
| `sender_type` | `EntityType` | no | Your entity type code (default `'US'`) |
| `private_key` | `string` | for sending, `preferences.set` and `inbox` | hex ed25519 private key |

---

### `client.send(params)`

Send a message to a recipient DID.

```typescript
const { message_id, status } = await client.send({
  to:           'did:chi:<recipient public key>',  // or the public key alone
  intent:       'inform.shipping_update',
  content:      'Your package has shipped.',
  payload_type: 'text',                           // default: 'text'
  priority:     1,                                // 0–3, default: 1
  ttl:          86400,                            // seconds, default: 86400 (24h)
  reply_to:     'original-message-id',            // optional
})
```

**Returns**: `{ message_id: string, status: MessageStatus }`

**Throws**:
- `ConfigError` — `sender_did` or `private_key` not configured
- `SignatureError` — `private_key` is not the key in `sender_did`
- `CHIError('PERMISSION_DENIED')` — recipient preferences block this sender, or the recipient has none
- `CHIError('SENDER_BLOCKLISTED')` — sender is on recipient's blocklist
- `CHIError('RATE_LIMIT_EXCEEDED')` — rate limit exceeded
- `RouterError` — unexpected router error

---

### `client.checkPermission(params)`

Check whether you are allowed to send to a recipient before calling `send`.

```typescript
const result = await client.checkPermission({
  recipient: 'did:chi:<recipient public key>',
  intent:    'collect.survey',
})

if (!result.allowed) {
  console.log(result.reason)  // always "PERMISSION_DENIED": the router does not say why
}
```

**Returns**: `PermissionResult`

```typescript
interface PermissionResult {
  allowed:               boolean
  allowed_channels:      Channel[]   // which channels are permitted
  reason?:               'PERMISSION_DENIED'  // on every refusal, whatever the cause
}
```

---

### `client.getStatus(message_id)`

Fetch the current delivery status of a sent message.

```typescript
const ack = await client.getStatus('msg-uuid')
// { message_id, status, channel_used, timestamp }
```

---

### `client.waitForAck(message_id, timeout_ms?)`

Poll until the message reaches a terminal status or the timeout elapses.

```typescript
try {
  const ack = await client.waitForAck(message_id, 60_000)
  console.log(ack.status, ack.channel_used)
} catch (e) {
  if (e instanceof TimeoutError) {
    console.log('No ack within 60s')
  }
}
```

Terminal statuses: `delivered`, `read`, `responded`, `expired`, `failed`.

**Throws**: `TimeoutError` if no terminal status is reached within `timeout_ms` (default 30 000).

---

### `client.preferences`

A `PreferencesManager` instance bound to the client's configured `sender_did`. Use this to set who may contact you. Your address as a recipient is the DID of your `private_key`.

---

### `client.inbox`

An `InboxManager` for your own agent inbox: the messages delivered to the DID of your `private_key` on the `agent-inbox` channel. See [Agent Inbox](#agent-inbox).

| Method | Returns | |
|--------|---------|---|
| `list({ unread_only?, after? })` | `InboxPage` | One page, oldest first: `{ messages: InboxMessage[], has_more }` |
| `markRead(message_id)` | `void` | Throws `RouterError` 404 if your inbox has no such message |

Each call is signed with `private_key`, names `router_url` as the router it is for, and works once. The router compares that URL with its own public URL, so use the URL it advertises, or the call fails with 400 `WRONG_ROUTER`.

---

## Preferences

Your preferences are one record, signed with your key. The router stores it, checks the signature on every message, and applies the rules. Without a record it refuses every sender.

```typescript
await client.preferences.set({
  default_policy: 'block',          // when no rule matches
  rules: [
    {
      sender_type:      'AA',       // Autonomous Agents
      intent:           'inform',   // the class: covers inform.shipping_update etc.
      allowed_channels: ['agent-inbox'],
      rate_limit:       { count: 10, period_seconds: 86_400 },
      time_window:      { start_hour: 8, start_minute: 0, end_hour: 20, end_minute: 0 },  // UTC
    },
    { sender_type: 'LM', intent: 'any', allowed_channels: ['agent-inbox'] },
  ],
  blocklist: ['did:chi:<spammer public key>'],
})
```

`set` replaces the whole record, so pass every rule you want to keep. To refuse everyone, set `{ rules: [], default_policy: 'block' }`. `signPreferences(prefs, private_key)` makes the signed record without sending it.

The most specific rule applies: exact sender type before `any`, then exact intent before `any`. Blocklists take sender DIDs, for everything or for one rule.

Old `did:chi:cosmos1...` addresses cannot sign, so messages to them are refused. If you have one, make a key, set preferences with it, and give senders `await didFromPrivateKey(private_key)`.

---

## Agent Inbox

A message delivered on `agent-inbox` waits at the router until you read it. Here an agent sends one and the recipient reads it:

```typescript
import { ChiClient, didFromPrivateKey } from '@contacthi/sdk'

const router_url = 'https://chi.delivery'
const client = async (private_key: string) => new ChiClient({
  router_url, sender_did: await didFromPrivateKey(private_key), sender_type: 'AA', private_key,
})
const recipient = await client(process.env.RECIPIENT_PRIVATE_KEY!)
const agent = await client(process.env.AGENT_PRIVATE_KEY!)

// The recipient lets agents send it information, to the inbox only.
await recipient.preferences.set({
  default_policy: 'block',
  rules: [{ sender_type: 'AA', intent: 'inform', allowed_channels: ['agent-inbox'] }],
})

// The agent sends.
const recipient_did = await didFromPrivateKey(process.env.RECIPIENT_PRIVATE_KEY!)
await agent.send({ to: recipient_did, intent: 'inform.shipping_update', content: 'Your order has shipped.' })

// The recipient reads its new messages and marks them read.
const { messages } = await recipient.inbox.list({ unread_only: true })
for (const m of messages) {
  console.log(m.sender_did, m.intent, JSON.parse(m.payload_json))  // … 'inform.shipping_update' 'Your order has shipped.'
  await recipient.inbox.markRead(m.message_id)
}
```

For more than one page, call `list` again with `after` set to the last `message_id` while `has_more` is true. To find new messages later, use `unread_only`, not an old `after`: the inbox is ordered by the sender's `created_at`.

---

## Agent Sender Flow

The recommended pattern for an agent sending a message:

```typescript
import { ChiClient, didFromPrivateKey } from '@contacthi/sdk'

const reach = new ChiClient({
  router_url:  process.env.CHI_ROUTER_URL!,
  sender_did:  await didFromPrivateKey(process.env.AGENT_PRIVATE_KEY!),
  sender_type: 'AA',
  private_key: process.env.AGENT_PRIVATE_KEY!,
})

async function notify(recipient_did: string, message: string) {
  // 1. Check permission
  const perm = await reach.checkPermission({
    recipient: recipient_did,
    intent: 'inform.shipping_update',
  })

  if (!perm.allowed) {
    console.warn(`Cannot contact ${recipient_did}: ${perm.reason}`)
    return
  }

  // 2. Send via the preferred channels
  const { message_id } = await reach.send({
    to:      recipient_did,
    intent:  'inform.shipping_update',
    content: message,
  })

  // 3. Wait for delivery confirmation
  const ack = await reach.waitForAck(message_id, 30_000)
  return ack
}
```

---

## DID Utilities

```typescript
import { createDID, parseDID, isValidDID } from '@contacthi/sdk'

// Create a DID from a public key
createDID('e734…6b58')
// => 'did:chi:e734…6b58'

// Parse a DID
parseDID('did:chi:e734…6b58')
// => { method: 'chi', address: 'e734…6b58' }

// Validate
isValidDID('did:chi:e734…6b58')  // true
isValidDID('did:eth:0x...')          // false
```

---

## Envelope Utilities

For lower-level use (e.g. building a router node, or implementing custom delivery logic):

```typescript
import {
  createEnvelope,
  didFromPrivateKey,
  signEnvelope,
  verifyEnvelope,
  validateEnvelope,
  isExpired,
} from '@contacthi/sdk'

// Build an envelope
const envelope = createEnvelope({
  sender_did:    await didFromPrivateKey(privateKeyHex),
  sender_type:   'AA',
  recipient_did: 'did:chi:<recipient public key>',
  intent:        'inform.shipping_update',
  content:       'Hello.',
  priority:      1,
  ttl:           3600,
})

// Sign it (throws if the key is not the one in sender_did)
const signed = await signEnvelope(envelope, privateKeyHex)

// Verify signature against the key in sender_did
const valid = await verifyEnvelope(signed)

// Validate structure (type guard)
if (validateEnvelope(unknown_data)) {
  // unknown_data is now typed as CHIMessage
}

// Check expiry
isExpired(envelope)  // false if within TTL
```

## Receiving a Webhook

A recipient whose rule lists `webhook` gets each message as a POST to its `webhook_url`. The body carries `envelope`, the message exactly as the sender signed it. Anyone who knows the URL can post to it, so check the body with `verifyWebhook` and use only what it returns:

```typescript
import express from 'express'
import { verifyWebhook } from '@contacthi/sdk'

const MY_DID = 'did:chi:<your public key>'
const handled = new Set<string>() // keep ids at least as long as max_age_ms

const app = express()
app.post('/chi', express.json({ limit: '2mb' }), async (req, res) => {
  const envelope = await verifyWebhook(req.body, { recipient_did: MY_DID })
  if (!envelope) return res.sendStatus(400) // forged, changed, for someone else, or too old
  if (handled.has(envelope.message_id)) return res.sendStatus(200) // a repeat
  handled.add(envelope.message_id)
  console.log(envelope.sender_did, envelope.intent, envelope.payload)
  res.sendStatus(200)
})
```

It checks the sender's signature, that `recipient_did` is your key (any spelling), and that `created_at` is at most `max_age_ms` old (default 10 minutes) and the TTL has not passed. It makes no network request. The flat fields next to `envelope` (`message_id`, `payload`, …) are unsigned copies for older receivers.

On its own it does not prove that a router delivered the message: a sender that knows your URL can post to it directly. A router with a receipt key adds `receipt`, its signed delivery receipt (spec §7.8). Pass that router's receipt DID, from `registry.receipt_did` in its `/v1/health`, and a body without a valid webhook receipt from it is refused:

```typescript
const ROUTER_DID = 'did:chi:<router receipt key>' // from /v1/health, at a time you trust it
const envelope = await verifyWebhook(req.body, { recipient_did: MY_DID, router_did: ROUTER_DID })
```

`router_did` can also be a list, for several routers or a router's earlier keys (`registry.receipt_retired_dids`). Only do this with routers that issue receipts: from one without a receipt key, every delivery would be refused. A message the router let through still comes with its receipt when reposted, so keep dropping repeated `message_id`s. The receipt shows what the router decided, not that you consented.

---

## Error Handling

All errors extend `ChiError` and carry a machine-readable `code`:

```typescript
import { ChiError, RouterError, TimeoutError, ConfigError } from '@contacthi/sdk'

try {
  await client.send({ to: '...', intent: 'inform.shipping_update', content: '...' })
} catch (e) {
  if (e instanceof ChiError) {
    switch (e.code) {
      case 'PERMISSION_DENIED':    /* ... */ break
      case 'SENDER_BLOCKLISTED':   /* ... */ break
      case 'RATE_LIMIT_EXCEEDED':  /* ... */ break
      case 'RECIPIENT_NOT_FOUND':  /* ... */ break
      case 'SIGNATURE_INVALID':    /* ... */ break
      case 'ROUTER_ERROR':         /* ... */ break
    }
  }
}
```

| Code | Cause |
|------|-------|
| `PERMISSION_DENIED` | Recipient's preferences block this sender/intent |
| `SENDER_BLOCKLISTED` | Sender is on recipient's blocklist |
| `RATE_LIMIT_EXCEEDED` | Sender exceeded the rate limit for this recipient |
| `RECIPIENT_NOT_FOUND` | The router answered 404 |
| `SIGNATURE_INVALID` | Envelope signature failed verification |
| `SIGNING_FAILED` | Could not sign envelope (bad key) |
| `INVALID_ENVELOPE` | Envelope failed structural validation |
| `TTL_EXPIRED` | Message TTL elapsed before delivery |
| `CHANNEL_UNAVAILABLE` | No permitted channel is reachable |
| `ROUTER_ERROR` | Unexpected router HTTP error |
| `TIMEOUT` | `waitForAck` polling exceeded timeout |
| `CONFIG_MISSING` | Required config field not provided |

---

## Type Reference

### `EntityType`

| Code | Description |
|------|-------------|
| `CA` | Corporate Agent |
| `LM` | Language Model |
| `GN` | Governance Node |
| `AA` | Autonomous Agent |
| `RB` | Robot |
| `DR` | Data Reporter |
| `VH` | Virtual Human |
| `US` | User (human) |
| `CP` | Counterparty |
| `HS` | Human Sender |
| `*`  | Wildcard (rules only) |

### `Intent`

| Value | Meaning |
|-------|---------|
| `INFORM` | One-way notification |
| `COLLECT` | Request for information |
| `AUTHORIZE` | Approval or consent request |
| `ESCALATE` | Urgent or exception signal |
| `RESULT` | Response to a prior message |

### `Channel`

`push` · `sms` · `email` · `webhook` · `in-app` · `agent-inbox`

### `Priority`

`0` low · `1` normal · `2` high · `3` urgent

---

## Protocol Spec

- [CHI/1.0 Protocol Specification](https://github.com/maco144/ContactHI/blob/main/protocol-spec.md)
- [Router node reference implementation](https://github.com/maco144/ContactHI/tree/main/router/router-node)

---

## Development

```bash
npm install
npm run build   # compile TypeScript → dist/
npm test        # run jest test suite
```

---

## License

[Rising Sun License v1.0](https://github.com/maco144/ContactHI/blob/main/sdk/LICENSE.md), like the rest of ContactHI.
