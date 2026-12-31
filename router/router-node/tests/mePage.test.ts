/**
 * The page at /me in a real headless Chromium, at phone width (390 px) unless a test says otherwise, against
 * the real routes and a fake SpacetimeDB: what a person sees and can do.
 */
import assert from 'node:assert/strict';
import { createServer, Server } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import express from 'express';
import { Browser, Page } from './browser';
import { FakeSpacetime, listen } from './fakeSpacetime';

const db = new FakeSpacetime();
let app: Server, url: string, browser: Browser, page: Page;

before(async () => {
  process.env.SPACETIMEDB_URL = await listen(db.server);
  process.env.NULLCONE_URL = 'http://127.0.0.1:9';
  app = createServer();
  url = await listen(app);
  // The page signs inbox requests for this router's own URL.
  process.env.NODE_ENDPOINT_URL = url;
  const { installJsonBody } = await import('../src/middleware/jsonBody');
  const { preferencesRouter } = await import('../src/routes/preferences');
  const { sendRouter } = await import('../src/routes/send');
  const { inboxRouter } = await import('../src/routes/inbox');
  const { recipientRouter } = await import('../src/routes/recipient');
  const { meRouter } = await import('../src/routes/me');
  const server = express();
  installJsonBody(server);
  server.use('/v1/preferences', preferencesRouter);
  server.use('/v1/send', sendRouter);
  server.use('/v1/inbox', inboxRouter);
  server.use('/v1/recipient', recipientRouter);
  server.use('/me', meRouter);
  app.on('request', server);
  browser = await Browser.launch();
  page = await browser.page();
});

after(() => {
  browser?.close();
  app.closeAllConnections();
  app.close();
  db.server.close();
});

beforeEach(async () => {
  db.records.clear();
  db.inbox = [];
  db.read.clear();
  db.broken = {};
  db.before = undefined;
  db.inboxPage = Infinity;
  page.dialogs = [];
  page.answer = true;
  await page.goto(`${url}/me`);
  await page.eval('localStorage.clear()');
  await page.goto(`${url}/me`);
});

const text = (p: Page, sel: string) => p.eval<string>(`document.querySelector(${JSON.stringify(sel)}).textContent`);
const visible = (p: Page, sel: string) =>
  p.eval<boolean>(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return !!e && e.getClientRects().length > 0 })()`);

/** The status line answering `button`: its text, after it changed, and that it is on screen just below. */
async function answer(p: Page, button: string, ms = 5000): Promise<string> {
  const near = `document.querySelector(${JSON.stringify(button)}).closest('.has-status').querySelector(':scope > .status')`;
  await p.until(`${near}.textContent`, ms);
  const where = await p.eval(`(() => {
    const s = ${near}.getBoundingClientRect(), b = document.querySelector(${JSON.stringify(button)}).getBoundingClientRect();
    return { top: s.top, bottom: s.bottom, gap: s.top - b.bottom, h: innerHeight };
  })()`);
  assert.ok(where.top >= -1 && where.bottom <= where.h + 1, `status of ${button} is off screen: ${JSON.stringify(where)}`);
  assert.ok(where.gap < 250, `status of ${button} is far from it: ${JSON.stringify(where)}`);
  return p.eval(`${near}.textContent`);
}

async function clearStatus(p: Page) {
  await p.eval(`document.querySelectorAll('.status').forEach((s) => { s.textContent = '' })`);
}

async function makeKey(p: Page): Promise<string> {
  await p.press('#make-key');
  await p.until(`document.getElementById('did').textContent`);
  await p.eval(`document.getElementById('backed-up').click()`);
  await p.until(`!document.getElementById('rules').hidden && document.getElementById('rules-state').textContent.startsWith('No rules')`);
  return p.eval(`document.getElementById('did').textContent`);
}

async function addRule(p: Page, count: string) {
  await p.eval(`document.getElementById('add-rule').click()`);
  await p.eval(`document.querySelector('#rule-list .rule:last-child .count').focus()`);
  await p.type(count);
}

test('a new person makes a key, backs it up, saves a rule, gets a test message and reads it, by keyboard', async () => {
  assert.ok(await visible(page, '#make-key'));
  assert.equal(await page.eval('document.documentElement.scrollWidth <= innerWidth'), true, 'no sideways scroll at 390 px');
  assert.match(await text(page, '#key .warn'), /Clearing this browser's data deletes only the key, not what the router keeps: your rules stay.*90 days after delivery.*use "4\. Delete everything" below first\. Do not make a key on a shared or public computer/);
  assert.equal(await page.eval(`document.querySelector('label[for=seed-in]').textContent`), 'Your private key, or your whole backup file');

  await page.press('#make-key');
  await page.until(`document.getElementById('did').textContent`);
  assert.equal(await page.eval('document.activeElement.id'), 'copy-key', 'focus moves to the backup step, not to the body');
  assert.match(await answer(page, '#copy-key'), /Key kept in this browser/);
  const seed = await page.eval<string>(`localStorage.getItem('chi.me.seed')`);
  assert.match(seed, /^[0-9a-f]{64}$/);
  // The private key is in the page only while "Show" is open; the rest waits for the backup.
  assert.equal(await page.eval(`document.body.innerHTML.includes(${JSON.stringify(seed)})`), false);
  assert.equal(await visible(page, '#rules'), false);
  await page.eval(`document.querySelector('#show-key summary').click()`);
  await page.until(`document.getElementById('seed').textContent === ${JSON.stringify(seed)}`);
  await page.eval(`document.querySelector('#show-key summary').click()`);
  await page.until(`!document.body.innerHTML.includes(${JSON.stringify(seed)})`);
  await page.press('#download-key');
  assert.match(await answer(page, '#download-key'), /downloaded/);
  await page.eval(`document.getElementById('backed-up').click()`);
  await page.until(`!document.getElementById('rules').hidden`);

  // No rules yet: none shown, and a test message says what to do in words.
  await page.until(`document.getElementById('rules-state').textContent.startsWith('No rules saved yet')`);
  assert.equal(await page.eval(`document.querySelectorAll('#rule-list .rule').length`), 0);
  await page.press('#test');
  assert.equal(await answer(page, '#test'), 'Save your rules first: until then, every message to you is refused.');
  await clearStatus(page);

  // A mistyped limit is an error, not "no limit".
  await addRule(page, 'e');
  await page.press('#save-rules');
  assert.match(await answer(page, '#save-rules'), /Rule 1: "At most" must be a whole number/);
  assert.equal(db.records.size, 0);
  await page.eval(`document.querySelector('#rule-list .count').value = '5'`);
  await clearStatus(page);
  await page.press('#save-rules');
  assert.equal(await answer(page, '#save-rules'), 'Rules saved. Only messages they allow reach you.');
  assert.equal(await page.eval('document.activeElement.id'), 'save-rules', 'focus stays on the button');
  assert.equal(db.records.size, 1);
  assert.equal(page.dialogs.length, 0, 'nothing changed elsewhere: no question');

  // After a reload the page shows the router's rules.
  await page.goto(`${url}/me`);
  await page.until(`document.querySelector('#rule-list .count')?.value === '5'`);
  assert.match(await text(page, '#rules-state'), /^Saved /);

  await page.press('#test');
  assert.equal(await answer(page, '#test'), 'Test message delivered: it is in your messages below.');
  assert.match(await text(page, '#messages li .from'), /which says it is autonomous agents \(AA\)$/);
  await page.press('#messages li .mark');
  await page.until(`document.querySelector('#messages li .mark').textContent === 'Read'`);
  assert.equal(await page.eval(`document.activeElement === document.querySelector('#messages li .mark')`), true);
  assert.equal(db.read.size, 1);
  assert.equal(await page.eval('document.documentElement.scrollWidth <= innerWidth'), true);
  assert.deepEqual(page.errors, []);
});

test('rules changed in another tab are not replaced without asking', async () => {
  await makeKey(page);
  const other = await browser.page();
  await other.goto(`${url}/me`);
  await other.until(`document.getElementById('rules-state').textContent.startsWith('No rules')`);
  await addRule(other, '3');
  await other.press('#save-rules');
  assert.match(await answer(other, '#save-rules'), /Rules saved/);

  await addRule(page, '9');
  page.answer = false;
  await page.press('#save-rules');
  assert.equal(await answer(page, '#save-rules'), 'Not saved. These are your saved rules now.');
  assert.match(page.dialogs[0], /changed elsewhere/);
  assert.equal(await page.eval(`document.querySelector('#rule-list .count').value`), '3');
  assert.equal(JSON.parse([...db.records.values()][0][0]).rules[0].rate_limit.count, 3);
  other.close();
});

test('a second tab never replaces the key, and refused storage is said', async () => {
  const first = await makeKey(page);
  const other = await browser.page();
  await other.goto(`${url}/me`);
  await other.until(`document.getElementById('did').textContent`);
  assert.equal(await text(other, '#did'), first, 'the other tab shows the key this browser holds');

  // A tab opened before the key existed, and not yet told of it, cannot replace it either.
  await page.eval(`localStorage.clear()`);
  const late = await browser.page();
  await late.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `addEventListener('storage', (e) => e.stopImmediatePropagation(), true)`,
  });
  await late.goto(`${url}/me`);
  await other.goto(`${url}/me`);
  const kept = await makeKey(other);
  await late.press('#make-key');
  assert.match(await answer(late, '#copy-key'), /already holds a key, made in another tab/);
  assert.equal(await text(late, '#did'), kept);
  assert.equal(await late.eval(`localStorage.getItem('chi.me.seed')`), await other.eval(`localStorage.getItem('chi.me.seed')`));
  other.close();
  late.close();

  const refused = await browser.page();
  await refused.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `Storage.prototype.setItem = function () { throw new DOMException('refused', 'SecurityError') }`,
  });
  await refused.goto(`${url}/me?x`);
  await refused.eval(`localStorage.removeItem('chi.me.seed')`);
  await refused.goto(`${url}/me?y`);
  await refused.press('#make-key');
  assert.match(await answer(refused, '#copy-key'), /refused to keep your key: it is gone when this tab closes/);
  refused.close();
});

test('the test message says delivered only when it was', async () => {
  await makeKey(page);
  await addRule(page, '');
  await page.press('#save-rules');
  await answer(page, '#save-rules');

  db.broken.write_agent_inbox = [500, 'down'];
  await page.press('#test');
  assert.match(await answer(page, '#test'), /accepted the test message but could not deliver it/);
  delete db.broken.write_agent_inbox;
  await clearStatus(page);

  db.broken.list_inbox = [500, 'down'];
  await page.press('#test');
  assert.match(await answer(page, '#test'), /^The test message was delivered, but your messages could not be read\./);
});

test('every message is shown newest first, none stops the list, and paging survives a deleted message', async () => {
  const did = await makeKey(page);
  const from = 'did:chi:' + 'ab'.repeat(32);
  const entry = (id: string, at: unknown, payload_json: unknown, type = 'AA') =>
    [id, did, from, type, 'inform.x', 'application/json', payload_json, at];
  let nested: unknown = 'deep';
  for (let i = 0; i < 300; i++) nested = { a: [nested] };
  db.inbox = [
    entry('old', 1000, JSON.stringify('first')),
    entry('long', 2000, JSON.stringify('x'.repeat(5000))),
    entry('nested', 3000, JSON.stringify(nested)),
    entry('gone', 4000, JSON.stringify('expires while reading')),
    entry('broken', 'not a time', '{not json', 'ZZ'),
    entry('new', 5000, JSON.stringify('latest')),
  ];
  db.inboxPage = 2;
  let lists = 0;
  db.before = (name) => {
    // The message the third page starts after expires before that page is read.
    if (name === 'list_inbox' && ++lists === 3) db.inbox = db.inbox.filter((m) => m[0] !== 'gone');
  };
  await page.press('#refresh');
  assert.match(await answer(page, '#refresh'), /^5 messages, 5 unread\.$/);
  const ids = await page.eval(`[...document.querySelectorAll('#messages li .text')].map((e) => e.textContent.slice(0, 12))`);
  assert.deepEqual(ids, ['latest', '{"a":[{"a":[', 'xxxxxxxxxxxx', 'first', '{not json']);
  assert.equal(await page.eval(`document.querySelectorAll('#messages li')[1].querySelector('.text').textContent.includes('\\n')`), false);
  assert.match(await page.eval(`document.querySelectorAll('#messages li')[4].querySelector('.from').textContent`), /which says it is ZZ$/);
  // Long text: cut, with "Show all".
  assert.equal((await page.eval<string>(`document.querySelectorAll('#messages li')[2].querySelector('.text').textContent`)).length, 2001);
  await page.eval(`document.querySelectorAll('#messages li')[2].querySelector('.all').click()`);
  assert.equal((await page.eval<string>(`document.querySelectorAll('#messages li')[2].querySelector('.text').textContent`)).length, 5000);
  assert.equal(await page.eval('document.documentElement.scrollWidth <= innerWidth'), true);
  // Every one can be marked read, also the one that is not well formed.
  for (let i = 0; i < 5; i++) {
    await page.press(`#messages li:nth-child(${i + 1}) .mark`);
    await page.until(`document.querySelector('#messages li:nth-child(${i + 1}) .mark').textContent === 'Read'`);
  }
  assert.equal(db.read.size, 5);

  // Unread only, and "Older messages" for long inboxes.
  db.before = undefined;
  db.inbox = Array.from({ length: 25 }, (_, i) => entry(`m${i}`, 10_000 + i, JSON.stringify(`m${i}`)));
  db.read.clear();
  db.read.add('m24');
  await clearStatus(page);
  await page.eval(`document.getElementById('unread-only').click()`);
  assert.match(await answer(page, '#unread-only'), /^24 messages, 24 unread\./);
  assert.equal(await page.eval(`document.querySelectorAll('#messages li').length`), 20);
  assert.equal(await text(page, '#messages li .text'), 'm23');
  await page.press('#more');
  assert.equal(await page.eval(`document.querySelectorAll('#messages li').length`), 24);
  assert.equal(await page.eval(`document.activeElement === document.querySelector('#messages li:nth-child(21) .mark')`), true);
  assert.deepEqual(page.errors, []);
});

test('offline and a router that does not answer get plain words', async () => {
  await makeKey(page);
  await page.send('Network.enable');
  await page.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await page.press('#refresh');
  assert.equal(await answer(page, '#refresh'), 'This device is offline. Connect and try again.');
  await page.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });

  // The 15 s limit, shortened here; SpacetimeDB never answers.
  await page.eval(`(() => { const t = AbortSignal.timeout; AbortSignal.timeout = () => t.call(AbortSignal, 300) })()`);
  db.broken.list_inbox = 'silent';
  await clearStatus(page);
  await page.press('#refresh');
  assert.equal(await answer(page, '#refresh'), 'The router did not answer within 15 seconds. Try again.');
});

test('a browser without WebCrypto or Ed25519, or without JavaScript, is told so', async () => {
  for (const source of [
    `Object.defineProperty(Crypto.prototype, 'subtle', { get: () => undefined })`,
    `SubtleCrypto.prototype.generateKey = () => Promise.reject(new DOMException('no', 'NotSupportedError'))`,
  ]) {
    const p = await browser.page();
    await p.send('Page.addScriptToEvaluateOnNewDocument', { source });
    await p.goto(`${url}/me`);
    await p.until(`!document.getElementById('unsupported').hidden`);
    assert.match(await text(p, '#unsupported'), /^This browser (does not offer WebCrypto|cannot make Ed25519 keys)/);
    assert.equal(await visible(p, '#key'), false);
    p.close();
  }
  const p = await browser.page();
  await p.send('Emulation.setScriptExecutionDisabled', { value: true });
  await p.goto(`${url}/me`);
  assert.match(await p.eval<string>('document.body.innerText'), /This page needs JavaScript/);
  p.close();
});

test('text has a contrast of at least 4.5 in light and dark', async () => {
  await makeKey(page);
  await page.press('#refresh');
  await answer(page, '#refresh');
  for (const value of ['light', 'dark']) {
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] });
    const low = await page.eval(`(() => {
      const rgb = (c) => c.match(/[\\d.]+/g).map(Number);
      const lum = ([r, g, b]) => [r, g, b].map((v) => (v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
        .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
      const bg = (e) => { for (; e; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor; if (rgb(c)[3] !== 0 && c !== 'transparent') return rgb(c); } return [255, 255, 255]; };
      const out = [];
      for (const e of document.querySelectorAll('body *')) {
        if (!e.getClientRects().length || ![...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
        const s = getComputedStyle(e);
        if (Number(s.opacity) < 1) out.push(e.tagName + ' opacity');
        const [a, b] = [lum(rgb(s.color)), lum(bg(e))];
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        if (ratio < 4.5) out.push(e.tagName + '.' + e.className + ' ' + ratio.toFixed(2));
      }
      return out;
    })()`);
    assert.deepEqual(low, [], value);
  }
});

test('saved rules are never replaced unseen, duplicates are refused, and a key that cannot be read can be forgotten', async () => {
  // The first read of the rules fails: saving shows them first instead of replacing them.
  db.broken.get_preferences = [500, 'down'];
  await makeKey(page).catch(() => undefined);
  await page.until(`document.getElementById('rules-state').textContent.startsWith('Could not read')`);
  delete db.broken.get_preferences;
  const other = await browser.page();
  await other.goto(`${url}/me`);
  await other.until(`document.getElementById('rules-state').textContent.startsWith('No rules')`);
  await addRule(other, '4');
  await other.press('#save-rules');
  assert.match(await answer(other, '#save-rules'), /Rules saved/);
  other.close();
  await page.press('#save-rules');
  assert.equal(await answer(page, '#save-rules'), 'Not saved yet. These are your saved rules; change them and save again.');
  assert.equal(await page.eval(`document.querySelector('#rule-list .count').value`), '4');
  assert.equal(page.dialogs.length, 0);

  await addRule(page, '');
  await page.eval(`document.querySelector('#rule-list .rule:last-child .intent').value = 'inform'`);
  await clearStatus(page);
  await page.press('#save-rules');
  assert.match(await answer(page, '#save-rules'), /^Rule 2 is for the same senders and messages as an earlier one/);

  // "Read" stays disabled after marking.
  await page.eval(`document.querySelector('#rule-list .rule:last-child .remove').click()`);
  await page.press('#test');
  await answer(page, '#test');
  await page.press('#messages li .mark');
  await page.until(`document.querySelector('#messages li .mark').textContent === 'Read'`);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(await page.eval(`document.querySelector('#messages li .mark').getAttribute('aria-disabled')`), 'true');

  await page.eval(`localStorage.setItem('chi.me.seed', 'zz')`);
  await page.goto(`${url}/me`);
  await page.until(`!document.getElementById('forget-broken').hidden`);
  await page.press('#forget-broken');
  await page.until(`document.readyState === 'complete' && document.getElementById('forget-broken')?.hidden && !localStorage.getItem('chi.me.seed')`);
  assert.ok(await visible(page, '#make-key'));
});

/** The text of the next file the page offers to download. */
async function nextDownload(p: Page): Promise<() => Promise<string>> {
  await p.eval(`(() => { const make = URL.createObjectURL; URL.createObjectURL = (b) => { window.saved = b; return make(b) } })()`);
  return () => p.until(`window.saved && window.saved.text()`);
}

test('the backup file brings the key back, whole or by its key line; the address is refused as a key', async () => {
  const did = await makeKey(page);
  const file = await nextDownload(page);
  await page.press('#download-key');
  const backup = await file();
  const seed = await page.eval<string>(`localStorage.getItem('chi.me.seed')`);
  assert.match(backup, new RegExp(`^Address \\(public.*\\): ${did}$`, 'm'));
  assert.match(backup, new RegExp(`^Private key \\(secret.*\\): ${seed}$`, 'm'));
  assert.match(backup, /open http:\/\/127\.0\.0\.1:\d+\/me, choose "I already have a key"/);

  const use = async (pasted: string) => {
    await page.eval(`localStorage.clear()`);
    await page.goto(`${url}/me`);
    await page.eval(`document.querySelector('#no-key details').open = true`);
    await page.eval(`document.getElementById('seed-in').focus()`);
    await page.type(pasted);
    await page.press('#use-key');
  };
  const addressLine = backup.split('\n').find((l) => l.startsWith('Address'))!;
  for (const pasted of [addressLine, did]) {
    await use(pasted);
    assert.match(await answer(page, '#use-key'), /^That is your address, which is public/);
    assert.equal(await page.eval(`localStorage.getItem('chi.me.seed')`), null);
  }
  // A key line that lost a character is a mistyped key, not the address.
  await use(backup.replace(seed, seed.slice(1)));
  assert.equal(await answer(page, '#use-key'), 'A private key is 64 characters 0-9 and a-f.');
  const other = 'did:chi:' + 'ab'.repeat(32);
  await use(backup.replace(did, other));
  assert.match(await answer(page, '#use-key'), /does not belong to the address next to it/);

  for (const pasted of [backup, backup.split('\n').find((l) => l.startsWith('Private key'))!, `CHI private key for ${did}\n${seed}\n`]) {
    await use(pasted);
    await page.until(`document.getElementById('did').textContent`);
    assert.equal(await text(page, '#did'), did);
    assert.equal(await page.eval(`localStorage.getItem('chi.me.seed')`), seed);
  }
  assert.deepEqual(page.errors, []);
});

test('a long intent is cut with "Show all", at 390 and 1300 px', async () => {
  const did = await makeKey(page);
  const wide = await browser.page(1300);
  await wide.goto(`${url}/me`);
  await wide.eval(`localStorage.setItem('chi.me.seed', ${JSON.stringify(await page.eval(`localStorage.getItem('chi.me.seed')`))})`);
  await wide.goto(`${url}/me`);
  await wide.until(`!document.getElementById('inbox').hidden`);
  // Stored before routers refused intents over 128 characters.
  const intent = 'inform.' + 'a'.repeat(900_000);
  db.inbox = [['long', did, 'did:chi:' + 'ab'.repeat(32), 'AA', intent, 'text/plain', JSON.stringify('hi'), 1000]];
  for (const p of [page, wide]) {
    await p.press('#refresh');
    assert.match(await answer(p, '#refresh'), /^1 message, 1 unread\.$/);
    assert.ok(await p.eval<number>(`document.querySelector('#messages li').offsetHeight`) < 400);
    assert.equal(await p.eval<number>(`document.querySelector('#messages li .intent').textContent.length`), 129);
    assert.equal(await text(p, '#messages li .meta .all'), `Show all (${intent.length} characters)`);
    await p.eval(`document.querySelector('#messages li .meta .all').click()`);
    assert.equal(await p.eval<number>(`document.querySelector('#messages li .intent').textContent.length`), intent.length);
    assert.equal(await p.eval('document.documentElement.scrollWidth <= innerWidth'), true);
  }
  wide.close();
});

test('a big inbox shows its newest messages', async () => {
  const did = await makeKey(page);
  const from = 'did:chi:' + 'ab'.repeat(32);
  // 42 pages of 50: more than a check used to read.
  db.inbox = Array.from({ length: 2100 }, (_, i) => [`m${i}`, did, from, 'AA', 'inform.x', 'text/plain', JSON.stringify(`m${i}`), 10_000 + i]);
  db.inboxPage = 50;
  await page.press('#refresh');
  assert.equal(await answer(page, '#refresh', 20_000),
    'The newest 1000 messages, 1000 unread. 1100 older ones are not shown: mark some read and use "Unread only".');
  assert.equal(await text(page, '#messages li .text'), 'm2099');

  // A few big ones: the newest are kept, up to 20 million characters.
  db.inbox = Array.from({ length: 30 }, (_, i) => [`b${i}`, did, from, 'AA', 'inform.x', 'text/plain', JSON.stringify('x'.repeat(900_000) + i), 10_000 + i]);
  db.inboxPage = 1;
  await clearStatus(page);
  await page.press('#refresh');
  assert.match(await answer(page, '#refresh', 20_000), /^The newest 22 messages, 22 unread\. 8 older ones are not shown/);
  assert.equal(await page.eval(`document.querySelector('#messages li .all').textContent`), 'Show all (900002 characters)');
  assert.deepEqual(page.errors, []);
});

test('a script that does not load or cannot run is said; with JavaScript off only <noscript> speaks', async () => {
  const started = await page.eval<boolean>(`!document.getElementById('not-started')`);
  assert.equal(started, true, 'a page that started removes the sentence');
  for (const blocked of ['*/me/chi.js', '*/me/me.js']) {
    const p = await browser.page();
    await p.send('Network.enable');
    await p.send('Network.setBlockedURLs', { urls: [blocked] });
    await p.goto(`${url}/me`);
    await p.until(`getComputedStyle(document.getElementById('not-started')).visibility === 'visible'`);
    assert.match(await p.eval<string>('document.body.innerText'), /This page has not started: its script did not load or could not run\./);
    p.close();
  }
  const off = await browser.page();
  await off.send('Emulation.setScriptExecutionDisabled', { value: true });
  await off.goto(`${url}/me`);
  await new Promise((r) => setTimeout(r, 3500));
  const said = await off.eval<string>('document.body.innerText');
  assert.match(said, /This page needs JavaScript/);
  assert.doesNotMatch(said, /has not started/);
  off.close();
});

test('a save whose answer was lost is not "changed elsewhere"; "Unread only" during a check counts', async () => {
  const did = await makeKey(page);
  await addRule(page, '');
  await page.eval(`(() => {
    const f = fetch; let lost = 0;
    window.fetch = async (u, o) => { const r = await f(u, o); if (u === '/v1/preferences' && !lost++) throw new TypeError('lost'); return r; };
  })()`);
  await page.press('#save-rules');
  assert.match(await answer(page, '#save-rules'), /could not be reached/);
  assert.equal(db.records.size, 1, 'the router kept it');
  await clearStatus(page);
  await page.press('#save-rules');
  assert.equal(await answer(page, '#save-rules'), 'Rules saved. Only messages they allow reach you.');
  assert.deepEqual(page.dialogs, []);

  const from = 'did:chi:' + 'ab'.repeat(32);
  db.inbox = ['a', 'b'].map((id, i) => [id, did, from, 'AA', 'inform.x', 'text/plain', JSON.stringify(id), 1000 + i]);
  db.read.add('a');
  // A slow first page: "Unread only" is ticked while it is read.
  await page.eval(`(() => {
    const f = window.fetch; let slow = true;
    window.fetch = async (u, o) => {
      if (u === '/v1/inbox/list' && slow) { slow = false; await new Promise((r) => setTimeout(r, 400)); }
      return f(u, o);
    };
  })()`);
  await page.press('#refresh');
  await page.eval(`document.getElementById('unread-only').click()`);
  assert.equal(await answer(page, '#refresh'), '1 message, 1 unread.');
  assert.equal(await text(page, '#messages li .text'), 'b');
  assert.deepEqual(page.errors, []);
});

test('an address pasted without "did:chi:" is refused; a key with no address beside it asks first', async () => {
  const did = await makeKey(page);
  const seed = await page.eval<string>(`localStorage.getItem('chi.me.seed')`);
  const use = async (pasted: string, keepSeed = '') => {
    await page.eval(`localStorage.clear()`);
    await page.goto(`${url}/me`);
    // A key held in this browser, by another tab.
    if (keepSeed) await page.eval(`localStorage.setItem('chi.me.seed', ${JSON.stringify(keepSeed)})`);
    await page.eval(`document.querySelector('#no-key details').open = true`);
    await page.eval(`document.getElementById('seed-in').focus()`);
    await page.type(pasted);
    await page.press('#use-key');
  };
  const pub = did.slice('did:chi:'.length);
  for (const [pasted, held] of [[pub, seed], [`Address: ${did}\n${pub}\n`, '']]) {
    await use(pasted, held);
    assert.match(await answer(page, '#use-key'), /^That is your address, which is public/);
    assert.equal(await page.eval(`localStorage.getItem('chi.me.seed')`), held || null);
  }
  assert.deepEqual(page.dialogs, []);

  // Any other 64 characters make a key: it says whose, and asks.
  page.answer = false;
  await use(pub);
  assert.match(page.dialogs[0], /^This private key opens the inbox of did:chi:[0-9a-f]{64}\. If that is not your address/);
  assert.doesNotMatch(page.dialogs[0], new RegExp(did));
  assert.match(await answer(page, '#use-key'), /^Not used\. That key belongs to did:chi:/);
  assert.equal(await page.eval(`localStorage.getItem('chi.me.seed')`), null);
  page.answer = true;
  page.dialogs = [];
  await use(seed);
  assert.equal(page.dialogs.length, 1);
  assert.match(page.dialogs[0], new RegExp(`inbox of ${did}\\.`));
  await page.until(`document.getElementById('did').textContent`);
  assert.equal(await text(page, '#did'), did);
  assert.equal(await page.eval(`localStorage.getItem('chi.me.seed')`), seed);
  assert.deepEqual(page.errors, []);
});

test('a later check, "Unread only" and a test message ask only for what is new', async () => {
  const did = await makeKey(page);
  await addRule(page, '');
  await page.press('#save-rules');
  assert.match(await answer(page, '#save-rules'), /^Rules saved/);
  const from = 'did:chi:' + 'ab'.repeat(32);
  const at = (id: string, created: number) => [id, did, from, 'AA', 'inform.x', 'text/plain', JSON.stringify(id), created];
  db.inbox = Array.from({ length: 120 }, (_, i) => at(`m${i}`, 10_000 + i));
  db.inboxPage = 50;
  const lists = async (button: string, expect: RegExp) => {
    const start = db.calls.filter((c) => c === 'list_inbox').length;
    await clearStatus(page);
    if (button === '#unread-only') await page.eval(`document.getElementById('unread-only').click()`);
    else await page.press(button);
    assert.match(await answer(page, button), expect);
    return db.calls.filter((c) => c === 'list_inbox').length - start;
  };
  assert.equal(await lists('#refresh', /^120 messages, 120 unread\.$/), 3);
  assert.equal(await lists('#refresh', /^120 messages, 120 unread\.$/), 1);

  // New messages; one dated just now is read again by the next check, and so shows it read elsewhere.
  db.inbox.push(at('m120', 10_000 + 120), at('recent', Date.now())); // in date order, as the database lists them
  assert.equal(await lists('#refresh', /^122 messages, 122 unread\.$/), 1);
  db.read.add('recent');
  assert.equal(await lists('#refresh', /^122 messages, 121 unread\.$/), 1);

  assert.equal(await lists('#unread-only', /^121 messages, 121 unread\.$/), 3);
  assert.equal(await lists('#unread-only', /^122 messages, 121 unread\.$/), 1);
  assert.equal(await lists('#unread-only', /^121 messages, 121 unread\.$/), 1);
  // One marked read here leaves "Unread only" at the next check, and is read without it.
  assert.equal(await text(page, '#messages li .text'), 'm120');
  await page.press('#messages li:nth-child(1) .mark');
  await page.until(`document.querySelector('#messages li:nth-child(1) .mark').textContent === 'Read'`);
  assert.equal(await lists('#refresh', /^120 messages, 120 unread\.$/), 1);
  assert.equal(await lists('#test', /^Test message delivered: it is in your messages below\.$/), 1);
  assert.equal(await lists('#unread-only', /^123 messages, 121 unread\.$/), 1);
  assert.deepEqual(page.errors, []);
});

test('messages that all came in the last minutes are read again whole, so one read elsewhere leaves "Unread only"', async () => {
  const did = await makeKey(page);
  const from = 'did:chi:' + 'ab'.repeat(32);
  db.inbox = ['a', 'b'].map((id) => [id, did, from, 'AA', 'inform.x', 'text/plain', JSON.stringify(id), Date.now()]);
  await page.eval(`document.getElementById('unread-only').click()`);
  assert.equal(await answer(page, '#unread-only'), '2 messages, 2 unread.');
  db.read.add('a');
  await clearStatus(page);
  await page.press('#refresh');
  assert.equal(await answer(page, '#refresh'), '1 message, 1 unread.');
  assert.equal(await text(page, '#messages li .text'), 'b');
  assert.deepEqual(page.errors, []);
});

/** Saves one rule and puts one test message in the inbox, shown. */
async function ruleAndMessage(p: Page) {
  await addRule(p, '5');
  await p.press('#save-rules');
  assert.match(await answer(p, '#save-rules'), /Rules saved/);
  await clearStatus(p);
  await p.press('#test');
  assert.equal(await answer(p, '#test'), 'Test message delivered: it is in your messages below.');
}

test('one message is deleted only after a clear yes; cancelled or refused, it stays and says so', async () => {
  const did = await makeKey(page);
  await ruleAndMessage(page);
  await page.press('#test');
  await page.until(`document.querySelectorAll('#messages li').length === 2`);
  assert.equal(await text(page, '#messages li .kind'), 'news: ');
  await clearStatus(page);

  page.answer = false;
  await page.press('#messages li:first-child .delete');
  assert.equal(await answer(page, '#messages li:first-child .delete'), 'Not deleted.');
  assert.match(page.dialogs[0], /^Delete this message for good\?.*cannot be brought back.*What stays: the note that it was delivered/);
  assert.equal(db.inbox.length, 2);
  page.answer = true;

  db.broken.delete_message = [500, 'down'];
  await clearStatus(page);
  await page.press('#messages li:first-child .delete');
  const refused = await answer(page, '#messages li:first-child .delete');
  assert.equal(refused, 'Not deleted. Deleting is not switched on at this router yet. Try again later.');
  assert.equal(await page.eval(`document.querySelector('#messages li:first-child .status').className`), 'status bad');
  assert.equal(await page.eval(`document.querySelectorAll('#messages li').length`), 2);
  delete db.broken.delete_message;

  const first = await page.eval<string>(`document.querySelector('#messages li:first-child .text').textContent`);
  await clearStatus(page);
  await page.press('#messages li:first-child .delete');
  assert.equal(await answer(page, '#refresh'), 'Message deleted for good.');
  assert.equal(db.inbox.length, 1);
  assert.equal(db.inbox[0][1], did);
  assert.equal(await page.eval(`document.querySelectorAll('#messages li').length`), 1);
  assert.equal(await page.eval(`document.activeElement === document.querySelector('#messages li .delete')`), true, 'focus goes to the next message');
  // Gone also after checking again; a message the router no longer holds is not "deleted".
  await clearStatus(page);
  await page.press('#refresh');
  assert.match(await answer(page, '#refresh'), /^1 message, 1 unread\.$/);
  db.inbox = [];
  db.messages.clear(); // deleted elsewhere meanwhile
  await clearStatus(page);
  await page.press('#messages li .delete');
  assert.match(await answer(page, '#messages li .delete'), /^Not deleted: the router does not hold this message now/);
  assert.notEqual(first, '');
  assert.deepEqual(page.errors, []);
});

test('deleting everything says what goes and stays, refuses quietly on cancel, says a failure, and keeps the key until asked', async () => {
  const did = await makeKey(page);
  await ruleAndMessage(page);
  const seed = await page.eval<string>(`localStorage.getItem('chi.me.seed')`);
  await clearStatus(page);

  page.answer = false;
  await page.press('#delete-all');
  assert.equal(await answer(page, '#delete-all'), 'Nothing was deleted.');
  const asked = page.dialogs[0];
  assert.match(asked, /^Delete everything of this address, for good\? This cannot be undone\./);
  assert.match(asked, /Deleted: your rules and every message to you, read or not\./);
  assert.match(asked, /Stays: for each message, the note that it was delivered.*messages you sent to others/);
  assert.match(asked, /Your key stays in this browser until you choose to forget it\.$/);
  assert.equal(db.records.size, 1);
  assert.equal(db.inbox.length, 1);
  page.answer = true;

  db.broken.delete_recipient = [500, 'down'];
  await clearStatus(page);
  await page.press('#delete-all');
  assert.equal(await answer(page, '#delete-all'), 'Deleting was not confirmed. Deleting is not switched on at this router yet. Try again later.');
  assert.equal(await page.eval(`document.querySelector('#erase > .status').className`), 'status bad');
  assert.equal(db.records.size, 1);
  assert.equal(await page.eval(`document.querySelectorAll('#messages li').length`), 1, 'nothing looks deleted');
  assert.equal(await visible(page, '#forget-after'), false);
  delete db.broken.delete_recipient;

  await clearStatus(page);
  await page.press('#delete-all');
  assert.match(await answer(page, '#delete-all'), /^Deleted for good: your rules and 1 message\. Every sender is now refused\. Your key is still in this browser/);
  assert.equal(db.records.size, 0);
  assert.equal(db.inbox.length, 0);
  assert.equal(db.deleted.has(did), true);
  assert.equal(await page.eval(`document.querySelectorAll('#messages li, #rule-list .rule').length`), 0);
  assert.match(await text(page, '#rules-state'), /^No rules saved yet/);
  assert.equal(await page.eval(`localStorage.getItem('chi.me.seed')`), seed, 'the key is only forgotten when asked');
  await clearStatus(page);
  await page.press('#test');
  assert.equal(await answer(page, '#test'), 'Save your rules first: until then, every message to you is refused.');

  // Forgetting asks too; then the key is gone.
  assert.ok(await visible(page, '#forget-after'));
  page.dialogs = [];
  await page.press('#forget-after');
  await page.until(`document.readyState === 'complete' && !localStorage.getItem('chi.me.seed') && !document.getElementById('no-key').hidden`);
  assert.match(page.dialogs[0], /^Forget the key in this browser too\? Its rules and messages are already deleted\./);
  assert.deepEqual(page.errors, []);
});

test('at 360x640, 390x844 and desktop: no sideways scroll, 44 px controls on a phone, every control labelled and reachable by keyboard', async () => {
  const sizes: [number, number][] = [[360, 640], [390, 844], [1280, 800]];
  const seed = await (async () => { await makeKey(page); await ruleAndMessage(page); return page.eval<string>(`localStorage.getItem('chi.me.seed')`); })();
  for (const [w, h] of sizes) {
    const p = await browser.page(w, h);
    await p.goto(`${url}/me`);
    // Before a key: the first screen.
    assert.equal(await p.eval('document.documentElement.scrollWidth <= innerWidth'), true, `no sideways scroll at ${w} px before a key`);
    await p.eval(`localStorage.setItem('chi.me.seed', ${JSON.stringify(seed)})`);
    await p.goto(`${url}/me`);
    await p.until(`!document.getElementById('inbox').hidden && document.querySelector('#rule-list .rule')`);
    await p.press('#refresh');
    await p.until(`document.querySelector('#messages li .delete')`);
    await p.eval(`document.querySelectorAll('details').forEach((d) => { d.open = true })`);
    await p.eval(`document.getElementById('forget-after').hidden = false`);
    assert.equal(await p.eval('document.documentElement.scrollWidth <= innerWidth'), true, `no sideways scroll at ${w} px`);
    const controls = await p.eval<{ what: string; h: number; name: string; tab: number; right: number }[]>(`[...document.querySelectorAll('button, select, input, textarea, summary')]
      .filter((e) => e.getClientRects().length && !e.closest('[hidden]'))
      .map((e) => {
        const r = (e.type === 'checkbox' ? e.closest('label') : e).getBoundingClientRect();
        const name = e.matches('button, summary') ? e.textContent.trim() : [...e.labels].map((l) => l.textContent.trim()).join(' ');
        return { what: e.id || e.className || e.tagName, h: r.height, name, tab: e.tabIndex, right: r.right };
      })`);
    assert.ok(controls.length >= 15, `controls found at ${w} px: ${controls.length}`);
    for (const c of controls) {
      assert.ok(c.name, `${c.what} has a label at ${w} px`);
      assert.ok(c.tab >= 0, `${c.what} is reachable by keyboard at ${w} px`);
      assert.ok(c.right <= w + 0.5, `${c.what} stays on screen at ${w} px`);
      if (w < 600) assert.ok(c.h >= 44, `${c.what} is ${c.h} px high at ${w} px`);
    }
    // Nothing clickable is anything but a native control.
    assert.equal(await p.eval(`[...document.querySelectorAll('[onclick], [tabindex]:not(pre, span)')].length`), 0);
    p.close();
  }
});
