/**
 * verifyWebhook on its own. The router suite (webhook.test.ts there) checks it
 * against a body the router really POSTed.
 */
import { createEnvelope, didFromPrivateKey, signEnvelope, verifyWebhook } from '../src'
import type { ChiEnvelope } from '../src'

const SENDER_KEY = 'a'.repeat(64) // test keys, used nowhere else
const RECIPIENT_KEY = 'c'.repeat(64)
const OTHER_KEY = 'e'.repeat(64)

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
})
