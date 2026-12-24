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
  res.end(JSON.stringify({ did, blocked: did.startsWith('bad') }));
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

for (const kind of ['good', 'bad', 'unknown']) {
  test(`the oldest of too many senders is asked for again (${kind})`, async (t) => {
    t.mock.method(console, 'warn', () => {}); // one line per blocked sender
    const first = `${kind}-first`, second = `${kind}-second`;
    await isBlocked(first);
    await isBlocked(second);
    const rest = Array.from({ length: nullcone.MAX_CACHED_SENDERS - 1 }, (_, i) => `${kind}-${i}`);
    while (rest.length) await Promise.all(rest.splice(0, 100).map(isBlocked));

    asked = [];
    await isBlocked(second);
    await isBlocked(first);
    assert.deepEqual(asked, [first]);
  });
}
