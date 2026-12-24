/** checkSender() remembers the threat feed's answers: for how long, and how many. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { listen } from './fakeSpacetime';

let asked: string[] = [];
const feed = createServer((req, res) => {
  const did = new URL(req.url!, 'http://feed').searchParams.get('did')!;
  asked.push(did);
  if (did.startsWith('unknown')) res.statusCode = 404;
  if (did.startsWith('broken')) res.statusCode = 500;
  res.setHeader('content-type', 'application/json');
  // 'turning' is clean at first; from the second lookup on it is blocked, and that answer comes later.
  const turned = did === 'turning' && asked.length > 1;
  const malformed: Record<string, unknown> = { 'odd-missing': { did }, 'odd-string': { did, blocked: 'false' }, 'odd-null': null };
  const answer = JSON.stringify(did in malformed ? malformed[did] : { did, blocked: turned || did.startsWith('bad') });
  setTimeout(() => res.end(answer), turned ? 50 : 0);
});
let nullcone: typeof import('../src/services/nullcone');

before(async () => {
  process.env.NULLCONE_URL = await listen(feed);
  // Loaded here because config reads the environment on import.
  nullcone = await import('../src/services/nullcone');
});
after(() => feed.close());
beforeEach(() => { asked = []; });

const isBlocked = async (did: string) => (await nullcone.checkSender(did)).blocked;

test('a blocked sender is asked for again after 1 minute, a clean one after 5', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const all = async () => [await isBlocked('bad'), await isBlocked('good'), await isBlocked('unknown')];
  const round = async (tick: number, expected: string[]) => {
    t.mock.timers.tick(tick);
    asked = [];
    assert.deepEqual(await all(), [true, false, false]);
    assert.deepEqual(asked, expected);
  };
  await round(0, ['bad', 'good', 'unknown']);
  await round(59_999, []);
  await round(1, ['bad']);
  await round(4 * 60_000 - 1, ['bad']);
  await round(1, ['good', 'unknown']);
});

test('a failed lookup lets the sender through and is not remembered', async () => {
  assert.equal(await isBlocked('broken'), false);
  assert.equal(await isBlocked('broken'), false);
  assert.deepEqual(asked, ['broken', 'broken']);
});

test('a malformed answer is a failed lookup and is not remembered', async () => {
  for (const did of ['odd-missing', 'odd-string', 'odd-null']) {
    asked = [];
    assert.deepEqual(await nullcone.checkSender(did), { blocked: false, reason: 'NULLCONE_ERROR' });
    assert.deepEqual(await nullcone.checkSender(did), { blocked: false, reason: 'NULLCONE_ERROR' });
    assert.deepEqual(asked, [did, did]);
  }
});

test('two lookups at once: the later answer replaces the earlier one', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  assert.deepEqual((await Promise.all([isBlocked('turning'), isBlocked('turning')])).sort(), [false, true]);
  assert.equal(await isBlocked('turning'), true);
  assert.equal(asked.length, 2);
  t.mock.timers.tick(60_000);
  assert.equal(await isBlocked('turning'), true);
  assert.equal(asked.length, 3);
});

test('the oldest of too many senders is asked for again', async () => {
  await isBlocked('first');
  await isBlocked('second');
  const rest = Array.from({ length: nullcone.MAX_CACHED_SENDERS - 1 }, (_, i) => `sender-${i}`);
  while (rest.length) await Promise.all(rest.splice(0, 100).map(isBlocked));

  asked = [];
  await isBlocked('second');
  await isBlocked('first');
  assert.deepEqual(asked, ['first']);
});
