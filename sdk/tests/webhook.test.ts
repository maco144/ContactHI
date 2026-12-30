/**
 * verifyWebhook on its own. The router suite (webhook.test.ts there) checks it
 * against a body the router really POSTed.
 */
import { createHash } from 'crypto'
import { createEnvelope, didFromPrivateKey, signEnvelope, verifyWebhook } from '../src'
import { canonicalize, signObject } from '../src/envelope'
import type { ChiEnvelope } from '../src'

const SENDER_KEY = 'a'.repeat(64) // test keys, used nowhere else
const RECIPIENT_KEY = 'c'.repeat(64)
const OTHER_KEY = 'e'.repeat(64)
const ROUTER_KEY = 'd'.repeat(64)
const sha256 = (v: unknown) => createHash('sha256').update(canonicalize(v)).digest('hex')

/** A delivery receipt for `envelope` as a router signs it (spec §7.8). */
async function receiptFor(envelope: ChiEnvelope, fields: Record<string, unknown> = {}, key = ROUTER_KEY) {
  return signObject({
    action: 'receipt.delivery' as const,
    router_did: await didFromPrivateKey(key),
    message_id: envelope.message_id,
    recipient_did: await didFromPrivateKey(RECIPIENT_KEY),
    envelope_hash: sha256(envelope),
    preferences_hash: '00'.repeat(32),
    preferences_salt: '5a'.repeat(32),
    decision: 'RULE_MATCH' as const,
    channel: 'webhook' as const,
    issued_at: Date.now(),
    ...fields,
  }, key)
}

async function delivery(fields: Partial<ChiEnvelope> = {}) {
  const recipient_did = await didFromPrivateKey(RECIPIENT_KEY)
  const envelope = await signEnvelope({
    ...createEnvelope({
      sender_did: await didFromPrivateKey(SENDER_KEY),
      sender_type: 'AA',
      recipient_did,
      intent: 'inform.test',
      content: 'hi',
      ttl: 3600,
    }),
    ...fields,
  }, SENDER_KEY)
  const body = {
    chi_version: '1.0', message_id: envelope.message_id, sender_did: envelope.sender_did,
    sender_type: envelope.sender_type, intent: envelope.intent, payload_type: envelope.payload_type,
    payload: envelope.payload, created_at: envelope.created_at, envelope,
  }
  return { recipient_did, envelope, body }
}

describe('verifyWebhook', () => {
  it('returns the envelope of a genuine delivery, from the parsed body or the raw string', async () => {
    const { recipient_did, envelope, body } = await delivery()
    expect(await verifyWebhook(body, { recipient_did })).toEqual(envelope)
    expect(await verifyWebhook(JSON.stringify(body), { recipient_did })).toEqual(envelope)
  })

  it('accepts any spelling of the recipient the sender signed', async () => {
    const { recipient_did, envelope, body } = await delivery({
      recipient_did: `did:cosmos:chain-1:${(await didFromPrivateKey(RECIPIENT_KEY)).slice('did:chi:'.length)}`,
    })
    expect(await verifyWebhook(body, { recipient_did })).toEqual(envelope)
  })

  it('refuses a changed payload, also when only a copied field outside the envelope changed', async () => {
    const { recipient_did, body } = await delivery()
    const changed = { ...body, envelope: { ...body.envelope, payload: { content: 'send money' } } }
    expect(await verifyWebhook(changed, { recipient_did })).toBeNull()
    // The copies are not signed, so the helper never returns them.
    const copy = await verifyWebhook({ ...body, payload: 'send money' }, { recipient_did })
    expect(copy?.payload).toEqual(body.envelope.payload)
  })

  it('refuses a message signed for another recipient', async () => {
    const { body } = await delivery()
    expect(await verifyWebhook(body, { recipient_did: await didFromPrivateKey(OTHER_KEY) })).toBeNull()
    const { body: forOther } = await delivery({ recipient_did: await didFromPrivateKey(OTHER_KEY) })
    expect(await verifyWebhook(forOther, { recipient_did: await didFromPrivateKey(RECIPIENT_KEY) })).toBeNull()
  })

  it('refuses an old message, one from the future and one past its TTL', async () => {
    const { recipient_did, body } = await delivery({ created_at: Date.now() - 11 * 60 * 1000 })
    expect(await verifyWebhook(body, { recipient_did })).toBeNull()
    expect(await verifyWebhook(body, { recipient_did, max_age_ms: 60 * 60 * 1000 })).not.toBeNull()

    const { body: future } = await delivery({ created_at: Date.now() + 6 * 60 * 1000 })
    expect(await verifyWebhook(future, { recipient_did })).toBeNull()

    const { body: expired } = await delivery({ created_at: Date.now() - 2 * 60 * 1000, ttl_seconds: 60 })
    expect(await verifyWebhook(expired, { recipient_did })).toBeNull()
  })

  it('refuses a body without a signed envelope, and an unusable recipient_did of its own', async () => {
    const { recipient_did, body } = await delivery()
    const { signature: _, ...unsigned } = body.envelope
    expect(await verifyWebhook({ ...body, envelope: unsigned }, { recipient_did })).toBeNull()
    const { envelope: __, ...flat } = body
    expect(await verifyWebhook(flat, { recipient_did })).toBeNull()
    expect(await verifyWebhook('not json', { recipient_did })).toBeNull()
    expect(await verifyWebhook(null, { recipient_did })).toBeNull()
    expect(await verifyWebhook(body, { recipient_did: 'did:chi:cosmos1abc' })).toBeNull()
    const { body: badType } = await delivery({ recipient_did: `${await didFromPrivateKey(RECIPIENT_KEY)}#ZZ` })
    expect(await verifyWebhook(badType, { recipient_did })).toBeNull() // routers refuse it too
  })

  describe('with router_did: the router must have let it through', () => {
    it('accepts a body with that router\'s webhook receipt for this envelope', async () => {
      const { recipient_did, envelope, body } = await delivery()
      const router_did = await didFromPrivateKey(ROUTER_KEY)
      const receipt = await receiptFor(envelope)
      expect(await verifyWebhook({ ...body, receipt }, { recipient_did, router_did })).toEqual(envelope)
      expect(await verifyWebhook(JSON.stringify({ ...body, receipt }), { recipient_did, router_did })).toEqual(envelope)
      // Without router_did the receipt is not looked at.
      expect(await verifyWebhook({ ...body, receipt: 'junk' }, { recipient_did })).toEqual(envelope)
      // One of several trusted routers, e.g. a retired key.
      const other_did = await didFromPrivateKey(OTHER_KEY)
      expect(await verifyWebhook({ ...body, receipt }, { recipient_did, router_did: [other_did, router_did] })).toEqual(envelope)
      expect(await verifyWebhook({ ...body, receipt }, { recipient_did, router_did: [other_did] })).toBeNull()
      expect(await verifyWebhook({ ...body, receipt }, { recipient_did, router_did: [] })).toBeNull()
    })

    it('refuses a body without a receipt: a sender posting to the URL directly', async () => {
      const { recipient_did, body } = await delivery()
      const router_did = await didFromPrivateKey(ROUTER_KEY)
      for (const receipt of [undefined, null, 'x', {}]) {
        expect(await verifyWebhook({ ...body, receipt }, { recipient_did, router_did })).toBeNull()
      }
      expect(await verifyWebhook({ ...body, receipt: await receiptFor(body.envelope) }, { recipient_did, router_did: '' })).toBeNull()
    })

    it('refuses a forged receipt, or one for another envelope, router or channel', async () => {
      const { recipient_did, envelope, body } = await delivery()
      const router_did = await didFromPrivateKey(ROUTER_KEY)
      const verify = async (receipt: unknown, b: object = body) => verifyWebhook({ ...b, receipt }, { recipient_did, router_did })
      // Signed by another key (the sender's own) but naming the router.
      const forged = { ...(await receiptFor(envelope, {}, SENDER_KEY)), router_did }
      expect(await verify(forged)).toBeNull()
      // A genuine receipt with a field changed.
      const genuine = await receiptFor(envelope)
      expect(await verify({ ...genuine, decision: 'DEFAULT_ALLOW' })).toBeNull()
      // Signed by another router.
      expect(await verify(await receiptFor(envelope, {}, OTHER_KEY))).toBeNull()
      // For another message from the same sender.
      const { body: other } = await delivery()
      expect(await verify(genuine, other)).toBeNull()
      // For another channel: a receipt of an inbox delivery does not let the message be posted here.
      expect(await verify(await receiptFor(envelope, { channel: 'agent-inbox' }))).toBeNull()
    })
  })
})
