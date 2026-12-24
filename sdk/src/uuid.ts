/**
 * RFC 4122 version 4 UUIDs without the `uuid` package, in browsers and Node.
 *
 * 1. `globalThis.crypto.randomUUID()`: Node >= 19 and browsers on https pages.
 * 2. `globalThis.crypto.getRandomValues()`: browsers on plain http pages, where
 *    `randomUUID` is missing because it is limited to secure contexts.
 * 3. Node's `crypto` module, loaded only when needed (older Node). No top-level
 *    import, so browser bundles do not pull it in.
 */

/** The part of Web Crypto this module uses. */
export interface RandomSource {
  randomUUID?: () => string
  getRandomValues?: (array: Uint8Array) => Uint8Array
}

/** Format 16 random bytes as a version 4, variant 1 UUID. */
function formatV4(bytes: Uint8Array): string {
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * A random v4 UUID. `source` defaults to `globalThis.crypto`; tests pass their
 * own to reach each path.
 */
export function randomUUID(
  source: RandomSource | undefined = (globalThis as { crypto?: RandomSource }).crypto,
): string {
  // Called as methods: browsers throw "Illegal invocation" on a detached call.
  if (typeof source?.randomUUID === 'function') return source.randomUUID()
  if (typeof source?.getRandomValues === 'function') {
    return formatV4(source.getRandomValues(new Uint8Array(16)))
  }
  let nodeCrypto: typeof import('crypto')
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    nodeCrypto = require('crypto') as typeof import('crypto')
  } catch {
    throw new Error('No secure random source: need Web Crypto or Node crypto to make a message_id')
  }
  return formatV4(new Uint8Array(nodeCrypto.randomBytes(16)))
}
