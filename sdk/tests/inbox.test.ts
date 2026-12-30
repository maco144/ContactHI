/**
 * Tests for inbox.ts. HTTP calls are mocked. The router's tests send requests
 * from this SDK to the real /v1/inbox routes.
 */

import { ChiClient } from '../src/client'
import { InboxManager } from '../src/inbox'
import { ChiError, ConfigError, RouterError, SignatureError } from '../src/errors'
import { createPublicKey, verify } from 'crypto'

const mockFetch = jest.fn()
global.fetch = mockFetch as unknown as typeof fetch

const ROUTER_URL = 'https://router.chi.test'
const KEY = 'a'.repeat(64)
/** The DID of KEY */
const DID = 'did:chi:e734ea6c2b6257de72355e472aa05a4c487e6b463c029ed306df2f01b5636b58'

const PAGE = {
  messages: [{
    message_id: 'm1', sender_did: `did:chi:${'b'.repeat(64)}`, sender_type: 'AA', intent: 'inform.x',
    payload_type: 'text/plain', payload_json: '"hi"', created_at: 7, read: false,
  }],
  has_more: false,
}

const answer = (status: number, body: unknown = {}) =>
  mockFetch.mockResolvedValue({
    ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body),
  })
const sent = () => JSON.parse(mockFetch.mock.calls[0][1].body)

/** Checked without the SDK: the request's keys sorted, signature left out. */
function signedByKey(request: Record<string, unknown>): boolean {
  const { signature, ...fields } = request
  const canonical = JSON.stringify(fields, Object.keys(fields).sort())
  const key = createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(DID.slice(8), 'hex').toString('base64url') },
    format: 'jwk',
  })
  return verify(null, Buffer.from(canonical), key, Buffer.from(signature as string, 'hex'))
}

beforeEach(() => jest.clearAllMocks())

describe('InboxManager.list()', () => {
  const inbox = new InboxManager({ router_url: `${ROUTER_URL}/`, private_key: KEY })

  it('POSTs a request signed by the key, for this router, and returns the page', async () => {
    answer(200, PAGE)
    const before = Date.now()
    expect(await inbox.list()).toEqual(PAGE)
    expect(mockFetch).toHaveBeenCalledWith(`${ROUTER_URL}/v1/inbox/list`, expect.objectContaining({ method: 'POST' }))
    const request = sent()
    expect(request).toEqual({
      action: 'inbox.list', router: ROUTER_URL, recipient_did: DID,
      created_at: request.created_at, signature: request.signature,
    })
    expect(request.created_at).toBeGreaterThanOrEqual(before)
    expect(signedByKey(request)).toBe(true)
  })

  it('passes unread_only and after, under the signature', async () => {
    answer(200, PAGE)
    await inbox.list({ unread_only: true, after: 'm0' })
    const request = sent()
    expect([request.unread_only, request.after]).toEqual([true, 'm0'])
    expect(signedByKey(request)).toBe(true)
  })

  it('throws RouterError when the router refuses', async () => {
    answer(409, { error: 'REQUEST_REPLAYED' })
    const err = await inbox.list().catch((e) => e)
    expect(err).toBeInstanceOf(RouterError)
    expect(err.message).toContain('REQUEST_REPLAYED')
  })

  it('needs a private key, and refuses a sender_did of another key', async () => {
    await expect(new InboxManager({ router_url: ROUTER_URL }).list()).rejects.toThrow(ConfigError)
    const wrong = new InboxManager({ router_url: ROUTER_URL, private_key: KEY, sender_did: `did:chi:${'c'.repeat(64)}` })
    await expect(wrong.list()).rejects.toThrow(SignatureError)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('InboxManager.markRead()', () => {
  const inbox = new InboxManager({ router_url: ROUTER_URL, private_key: KEY, sender_did: DID })

  it('POSTs a signed inbox.read for the message', async () => {
    answer(200, { message_id: 'm1', read: true })
    await inbox.markRead('m1')
    expect(mockFetch).toHaveBeenCalledWith(`${ROUTER_URL}/v1/inbox/read`, expect.anything())
    const request = sent()
    expect([request.action, request.router, request.recipient_did, request.message_id])
      .toEqual(['inbox.read', ROUTER_URL, DID, 'm1'])
    expect(signedByKey(request)).toBe(true)
  })

  it('throws RouterError 404 for a message that is not in this inbox', async () => {
    answer(404, { error: 'MESSAGE_NOT_FOUND' })
    await expect(inbox.markRead('theirs')).rejects.toMatchObject({ statusCode: 404 })
  })

  it('needs a message_id', async () => {
    await expect(inbox.markRead('')).rejects.toThrow(ChiError)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('InboxManager.delete() and deleteEverything()', () => {
  const inbox = new InboxManager({ router_url: ROUTER_URL, private_key: KEY, sender_did: DID })

  it('POSTs a signed inbox.delete for the message', async () => {
    answer(200, { message_id: 'm1', deleted: true })
    await inbox.delete('m1')
    expect(mockFetch).toHaveBeenCalledWith(`${ROUTER_URL}/v1/inbox/delete`, expect.anything())
    const request = sent()
    expect([request.action, request.router, request.recipient_did, request.message_id])
      .toEqual(['inbox.delete', ROUTER_URL, DID, 'm1'])
    expect(signedByKey(request)).toBe(true)
  })

  it('needs a message_id, and throws RouterError 404 for one that is not yours', async () => {
    await expect(inbox.delete('')).rejects.toThrow(ChiError)
    expect(mockFetch).not.toHaveBeenCalled()
    answer(404, { error: 'MESSAGE_NOT_FOUND' })
    await expect(inbox.delete('theirs')).rejects.toMatchObject({ statusCode: 404 })
  })

  it('POSTs a signed recipient.delete with nothing else, and returns the count', async () => {
    answer(200, { recipient_did: DID, deleted: true, messages_deleted: 3 })
    expect(await inbox.deleteEverything()).toEqual({ messages_deleted: 3 })
    expect(mockFetch).toHaveBeenCalledWith(`${ROUTER_URL}/v1/recipient/delete`, expect.anything())
    const request = sent()
    expect(request).toEqual({
      action: 'recipient.delete', router: ROUTER_URL, recipient_did: DID,
      created_at: request.created_at, signature: request.signature,
    })
    expect(signedByKey(request)).toBe(true)
  })
})

it('ChiClient has an inbox for its own key', async () => {
  const client = new ChiClient({ router_url: ROUTER_URL, sender_did: DID, private_key: KEY })
  answer(200, PAGE)
  await client.inbox.list()
  expect(sent().recipient_did).toBe(DID)
})
