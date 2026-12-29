/**
 * The page at /me in a real headless Chromium at phone width (390 px), against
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
  const { meRouter } = await import('../src/routes/me');
  const server = express();
  installJsonBody(server);
  server.use('/v1/preferences', preferencesRouter);
  server.use('/v1/send', sendRouter);
  server.use('/v1/inbox', inboxRouter);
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
  assert.match(await text(page, '#key .warn'), /Clearing this browser's data deletes it.*shared or public computer/);
  assert.equal(await page.eval(`document.querySelector('label[for=seed-in]').textContent`), 'Your private key');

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
