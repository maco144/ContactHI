/**
 * Tests for preferences.ts. HTTP calls are mocked. The router's own tests send
 * records from this SDK to the real route.
 */

import { PreferencesManager, signPreferences } from '../src/preferences'
import { signObject } from '../src/envelope'
import type { Preferences } from '../src/types'
import { ConfigError, RouterError, SignatureError } from '../src/errors'
import { createPublicKey, verify } from 'crypto'

const mockFetch = jest.fn()
global.fetch = mockFetch as unknown as typeof fetch

const ROUTER_URL = 'https://router.chi.test'
const KEY = 'a'.repeat(64)
/** The DID of KEY */
const DID = 'did:chi:e734ea6c2b6257de72355e472aa05a4c487e6b463c029ed306df2f01b5636b58'
const SENDER = `did:chi:${'b'.repeat(64)}`

const PREFS: Preferences = {
  default_policy: 'block',
  rules: [{
    sender_type: 'AA',
    intent: 'inform',
    allowed_channels: ['agent-inbox'],
    rate_limit: { count: 3, period_seconds: 86_400 },
    time_window: { start_hour: 9, start_minute: 0, end_hour: 17, end_minute: 30 },
  }],
  blocklist: [SENDER],
}

const answer = (status: number, body: unknown = {}) =>
  mockFetch.mockResolvedValue({
    ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body),
  })
const sent = () => JSON.parse(mockFetch.mock.calls[0][1].body)

beforeEach(() => jest.clearAllMocks())

describe('signPreferences()', () => {
  it('makes a record for the DID of the key, signed over every other field', async () => {
    const before = Date.now()
    const { signature, ...record } = await signPreferences(PREFS, KEY)
    expect(record).toEqual({ ...PREFS, action: 'preferences.put', recipient_did: DID, created_at: record.created_at })
    expect(record.created_at).toBeGreaterThanOrEqual(before)

    // Checked without the SDK: canonical JSON written out by hand.
    const canonical =
      `{"action":"preferences.put","blocklist":["${SENDER}"],"created_at":${record.created_at},` +
      `"default_policy":"block","recipient_did":"${DID}","rules":[{"allowed_channels":["agent-inbox"],` +
      '"intent":"inform","rate_limit":{"count":3,"period_seconds":86400},"sender_type":"AA",' +
      '"time_window":{"end_hour":17,"end_minute":30,"start_hour":9,"start_minute":0}}]}'
    const key = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(DID.slice(8), 'hex').toString('base64url') },
      format: 'jwk',
    })
    expect(verify(null, Buffer.from(canonical), key, Buffer.from(signature, 'hex'))).toBe(true)
  })

  it('cannot be made to sign for another DID or another action', async () => {
    const tricked = { ...PREFS, recipient_did: SENDER, action: 'inbox.list', created_at: 1 } as Preferences
    const record = await signPreferences(tricked, KEY)
    expect([record.recipient_did, record.action]).toEqual([DID, 'preferences.put'])
    expect(record.created_at).toBeGreaterThan(1)
  })

  it('refuses an invalid key', async () => {
    await expect(signPreferences(PREFS, 'abc')).rejects.toThrow(SignatureError)
    await expect(signObject({}, '')).rejects.toThrow(SignatureError)
  })
})

describe('PreferencesManager.set()', () => {
  const manager = new PreferencesManager({ router_url: `${ROUTER_URL}/`, private_key: KEY })

  it('POSTs the signed record to the router', async () => {
    answer(200)
    await manager.set(PREFS)
    expect(mockFetch).toHaveBeenCalledWith(`${ROUTER_URL}/v1/preferences`, expect.objectContaining({ method: 'POST' }))
    expect(sent()).toMatchObject({ ...PREFS, action: 'preferences.put', recipient_did: DID })
    expect(sent().signature).toMatch(/^[0-9a-f]{128}$/)
  })

  it('throws ConfigError without private_key, and sends nothing', async () => {
    await expect(new PreferencesManager({ router_url: ROUTER_URL }).set(PREFS)).rejects.toThrow(ConfigError)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('refuses a private_key that is not the key in sender_did, and sends nothing', async () => {
    const mixed = new PreferencesManager({ router_url: ROUTER_URL, private_key: KEY, sender_did: SENDER })
    await expect(mixed.set(PREFS)).rejects.toThrow(SignatureError)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('throws RouterError when the router refuses the record', async () => {
    answer(409, { error: 'PREFERENCES_OUTDATED' })
    await expect(manager.set(PREFS)).rejects.toThrow(RouterError)
    await expect(manager.set(PREFS)).rejects.toThrow(/PREFERENCES_OUTDATED/)
  })
})

describe('PreferencesManager.checkPermission()', () => {
  const RESULT = { allowed: true, allowed_channels: ['agent-inbox'], rate_limit: 3, rate_limit_remaining: 2 }

  it('asks the router', async () => {
    answer(200, RESULT)
    const manager = new PreferencesManager({ router_url: ROUTER_URL })
    expect(await manager.checkPermission(SENDER, 'AA', 'inform.notice', DID)).toEqual(RESULT)
    expect(mockFetch.mock.calls[0][0]).toBe(`${ROUTER_URL}/v1/check-permission`)
    expect(sent()).toEqual({ sender_did: SENDER, sender_type: 'AA', recipient_did: DID, intent: 'inform.notice' })
  })

  it('asks about the configured DID by default, and needs one of the two', async () => {
    answer(200, RESULT)
    await new PreferencesManager({ router_url: ROUTER_URL, sender_did: DID })
      .checkPermission(SENDER, 'AA', 'inform.notice')
    expect(sent().recipient_did).toBe(DID)
    await expect(new PreferencesManager({ router_url: ROUTER_URL })
      .checkPermission(SENDER, 'AA', 'inform.notice')).rejects.toThrow(ConfigError)
  })

  it('throws RouterError when the router cannot decide', async () => {
    answer(503, { error: 'REGISTRY_UNAVAILABLE' })
    await expect(new PreferencesManager({ router_url: ROUTER_URL })
      .checkPermission(SENDER, 'AA', 'inform.notice', DID)).rejects.toThrow(RouterError)
  })
})
