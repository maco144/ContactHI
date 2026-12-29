/*
 * CHI/1.0 in the browser: an Ed25519 key, canonical JSON and signed requests,
 * with WebCrypto only. A classic script so tests can run it unchanged in Node.
 * The private key never leaves this browser; the router sees only signatures.
 */
(function (root) {
  'use strict';
  const subtle = root.crypto && root.crypto.subtle;
  // PKCS#8 wrapping of a raw 32-byte Ed25519 seed (RFC 8410).
  const PKCS8_PREFIX = '302e020100300506032b657004220420';

  const toHex = (bytes) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
  const fromHex = (hex) => new Uint8Array(hex.match(/../g).map((h) => parseInt(h, 16)));
  const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

  /** Same bytes as `canonicalize` in src/middleware/verifySender.ts (spec §6.6). */
  function canonicalize(value) {
    if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
    if (value !== null && typeof value === 'object') {
      const members = Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`);
      return `{${members.join(',')}}`;
    }
    return JSON.stringify(value);
  }

  /** Null when this browser can make Ed25519 keys, else why not, in a sentence. */
  async function unsupported() {
    if (!subtle) {
      return 'This browser does not offer WebCrypto here, so this page cannot make or use a key. Open it over https in a current browser.';
    }
    try {
      await subtle.generateKey({ name: 'Ed25519' }, false, ['sign']);
      return null;
    } catch {
      return 'This browser cannot make Ed25519 keys, so this page cannot work in it. Current Chrome, Edge, Firefox and Safari can.';
    }
  }

  /** A key from its 64-hex seed: { seed, did, key }. */
  async function loadKey(seed) {
    if (!/^[0-9a-f]{64}$/.test(seed)) throw new Error('A private key is 64 characters 0-9 and a-f.');
    const key = await subtle.importKey('pkcs8', fromHex(PKCS8_PREFIX + seed), { name: 'Ed25519' }, true, ['sign']);
    const { x } = await subtle.exportKey('jwk', key);
    return { seed, did: `did:chi:${toHex(fromB64url(x))}`, key };
  }

  async function newKey() {
    const pair = await subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const { d } = await subtle.exportKey('jwk', pair.privateKey);
    return loadKey(toHex(fromB64url(d)));
  }

  /** `message` with `signature`: the hex signature of every other field. */
  async function sign(message, key) {
    const { signature: _drop, ...signed } = message;
    const bytes = new TextEncoder().encode(canonicalize(signed));
    return { ...signed, signature: toHex(await subtle.sign({ name: 'Ed25519' }, key.key, bytes)) };
  }

  /** A preference record (spec §5.2), signed by its recipient. */
  function preferences(key, default_policy, rules) {
    return sign({ action: 'preferences.put', recipient_did: key.did, created_at: Date.now(), default_policy, rules }, key);
  }

  /** A request only the key's owner may make (spec §7.3), for the router at `router`. */
  function request(key, action, router, fields) {
    return sign({ ...fields, action, router, recipient_did: key.did, created_at: Date.now() }, key);
  }

  /** A signed text envelope (spec §6.1) from `key` to `recipient_did`. */
  function envelope(key, sender_type, recipient_did, intent, text) {
    return sign({
      version: '1.0', message_id: root.crypto.randomUUID(), sender_did: key.did, sender_type, recipient_did,
      intent, priority: 128, ttl_seconds: 86400, payload_type: 'text/plain', payload: text, created_at: Date.now(),
    }, key);
  }

  root.Chi = { unsupported, canonicalize, loadKey, newKey, sign, preferences, request, envelope };
})(globalThis);
