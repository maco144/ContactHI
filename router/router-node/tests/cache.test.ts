/** TtlCache stays at its cap and forgets on time. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TtlCache } from '../src/services/ttlCache';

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
