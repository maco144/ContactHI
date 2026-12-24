/**
 * The registry caches stay at their cap, and an entry thrown out is asked for
 * again. The registry client is replaced here; consent.test.ts covers the wire.
 */
import assert from 'node:assert/strict';
import { before, beforeEach, mock, test } from 'node:test';
import { CosmWasmClient } from '@cosmjs/cosmwasm-stargate';
import { toBech32 } from '@cosmjs/encoding';
import { TtlCache } from '../src/services/ttlCache';

const address = (n: number, length = 20) => {
  const bytes = Buffer.alloc(length);
  bytes.writeUInt32BE(n);
  return toBech32('cosmos', bytes);
};
const recipient = (n: number) => `did:chi:${address(n)}`;
const senderDid = (n: number) => `did:chi:${n.toString(16).padStart(64, '0')}`;

let registry: typeof import('../src/services/registry');
let answer: () => unknown;
let queries = 0;

before(async () => {
  process.env.REGISTRY_CONTRACT = address(1, 32);
  mock.method(CosmWasmClient, 'connect', async () => ({
    queryContractSmart: async () => {
      queries += 1;
      return answer();
    },
  }));
  // Loaded here because config reads the environment on import.
  registry = await import('../src/services/registry');
});
beforeEach(() => {
  queries = 0;
});

/** Number of registry queries that `ask` causes. */
async function asked(ask: () => Promise<unknown>): Promise<number> {
  const start = queries;
  await ask();
  return queries - start;
}

test('TtlCache: never above its cap, oldest out first, a renewed entry is the newest', () => {
  const cache = new TtlCache<number>(1000, 3);
  for (const key of ['a', 'b', 'c']) cache.set(key, 1);
  cache.set('a', 2);
  cache.set('d', 1);
  assert.equal(cache.size, 3);
  assert.deepEqual(['a', 'b', 'c', 'd'].map((key) => cache.get(key)), [2, undefined, 1, 1]);
  for (let i = 0; i < 50_000; i++) {
    cache.set(`k${i}`, i);
    assert.ok(cache.size <= 3);
  }
});

test('TtlCache: expired entries are not returned, and the next write removes them', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const cache = new TtlCache<number>(1000, 100);
  cache.set('a', 1);
  cache.set('b', 1);
  t.mock.timers.tick(999);
  cache.set('c', 1);
  assert.equal(cache.get('a'), 1);
  t.mock.timers.tick(1);
  assert.deepEqual([cache.get('a'), cache.get('c')], [undefined, 1]);
  cache.set('d', 1);
  assert.equal(cache.size, 2);
});

test('permissions: many senders keep the cache at its cap; one thrown out is asked again', async () => {
  const check = (n: number) => registry.checkPermission(senderDid(n), 'AA', recipient(2), 'inform.x');
  const extra = 5_000;
  answer = () => ({ allowed: true, allowed_channels: ['agent_inbox'] });
  for (let n = 0; n < registry.MAX_CACHED_PERMISSIONS + extra; n++) await check(n);
  assert.equal(queries, registry.MAX_CACHED_PERMISSIONS + extra);

  // Exactly the newest MAX_CACHED_PERMISSIONS are still held.
  assert.equal(await asked(() => check(extra)), 0);
  assert.equal(await asked(() => check(registry.MAX_CACHED_PERMISSIONS + extra - 1)), 0);

  // The others were allowed once. Now only the registry's new answer counts.
  answer = () => {
    throw new Error('registry down');
  };
  await assert.rejects(check(extra - 1), /Registry query failed/);
  answer = () => ({ allowed: false, allowed_channels: [], reason: 'default_block' });
  assert.equal((await check(extra - 1)).granted, false);
  assert.equal((await check(0)).granted, false);
  assert.equal(queries, registry.MAX_CACHED_PERMISSIONS + extra + 3);
});

test('preferences: capped too, and "no profile" is a cached answer', async () => {
  const get = (n: number) => registry.getPreferences(recipient(n));
  const extra = 500;
  answer = () => {
    throw new Error('address not found');
  };
  for (let n = 0; n < registry.MAX_CACHED_PREFERENCES + extra; n++) assert.equal(await get(n), null);
  assert.equal(await asked(() => get(extra)), 0);
  assert.equal(await asked(() => get(extra - 1)), 1);
});
