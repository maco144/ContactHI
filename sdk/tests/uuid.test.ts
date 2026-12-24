/**
 * Tests for uuid.ts — each source of randomness, as browsers and Node offer them
 */

import { randomUUID } from '../src/uuid'

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

describe('randomUUID', () => {
  it('uses globalThis.crypto by default (Node >= 19, https pages)', () => {
    const spy = jest.spyOn(globalThis.crypto, 'randomUUID')
    try {
      expect(randomUUID()).toMatch(V4)
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      spy.mockRestore()
    }
  })

  it('prefers crypto.randomUUID when it exists, called as a method', () => {
    const source = {
      randomUUID(this: unknown) {
        expect(this).toBe(source)
        return 'from-randomUUID'
      },
      getRandomValues: jest.fn(),
    }
    expect(randomUUID(source)).toBe('from-randomUUID')
    expect(source.getRandomValues).not.toHaveBeenCalled()
  })

  it('falls back to crypto.getRandomValues without randomUUID (plain http pages)', () => {
    const source = {
      getRandomValues(this: unknown, a: Uint8Array) {
        expect(this).toBe(source)
        return globalThis.crypto.getRandomValues(a)
      },
    }
    const ids = new Set(Array.from({ length: 200 }, () => randomUUID(source)))
    expect(ids.size).toBe(200)
    for (const id of ids) expect(id).toMatch(V4)
  })

  it('sets the version and variant bits whatever the random bytes are', () => {
    expect(randomUUID({ getRandomValues: (a) => a.fill(0xff) })).toBe(
      'ffffffff-ffff-4fff-bfff-ffffffffffff',
    )
    expect(randomUUID({ getRandomValues: (a) => a.fill(0x00) })).toBe(
      '00000000-0000-4000-8000-000000000000',
    )
  })

  it("falls back to Node's crypto module without Web Crypto (older Node)", () => {
    const nodeCrypto = jest.requireActual<typeof import('crypto')>('crypto')
    const spy = jest.spyOn(nodeCrypto, 'randomBytes')
    try {
      expect(randomUUID({})).toMatch(V4)
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      spy.mockRestore()
    }
  })

  it('uses Node crypto by default when globalThis.crypto is absent', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
    Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true })
    try {
      expect(globalThis.crypto).toBeUndefined()
      expect(randomUUID()).toMatch(V4)
    } finally {
      if (original) Object.defineProperty(globalThis, 'crypto', original)
    }
    expect(globalThis.crypto).toBeDefined()
  })
})
