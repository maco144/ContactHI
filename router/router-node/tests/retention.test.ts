/**
 * The regular sweep also deletes old messages, with the one retention constant.
 * What the module then deletes and keeps: `cargo test` in router/spacetimedb-module
 * and the "old messages" part of scripts/test-spacetime.sh.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { FakeSpacetime, listen } from './fakeSpacetime';

const db = new FakeSpacetime();
let spacetime: typeof import('../src/services/spacetime');

before(async () => {
  process.env.SPACETIMEDB_URL = await listen(db.server);
  // Loaded here because config reads the environment on import.
  spacetime = await import('../src/services/spacetime');
});
after(() => db.server.close());

test('messages are kept 90 days', () => {
  assert.equal(spacetime.MESSAGE_KEEP_SECONDS, 90 * 86_400);
});

test('the sweep expires, then deletes what is older than 90 days', async () => {
  db.calls = [];
  await spacetime.sweep();
  assert.deepEqual(db.calls, ['expire_messages', 'delete_old_messages']);
  assert.deepEqual(db.keptMs, [90 * 86_400_000]);
});

test('a failed expiry does not stop the deletion, nor the other way round', async () => {
  db.broken.expire_messages = [530, 'broken'];
  db.calls = [];
  db.keptMs = [];
  await spacetime.sweep();
  assert.deepEqual(db.calls, ['expire_messages', 'delete_old_messages']);
  delete db.broken.expire_messages;
  db.broken.delete_old_messages = [530, 'broken'];
  await assert.doesNotReject(spacetime.sweep());
  delete db.broken.delete_old_messages;
});
