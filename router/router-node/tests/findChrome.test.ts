/** findChrome: CHROME, then the Playwright cache, then a system Chrome or Chromium, else a clear error. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findChrome } from './browser';

const home = '/home/fake';
const cache = '/home/fake/.cache/ms-playwright';
const playwright = `${cache}/chromium-1248/chrome-linux64/chrome`;

function lookup(files: string[], env: NodeJS.ProcessEnv = { PATH: '/opt/a:/opt/b' }) {
  const have = new Set(files);
  return {
    env,
    home,
    exists: (file: string) => have.has(file),
    list: (dir: string) => (dir === cache && files.some((f) => f.startsWith(cache)) ? ['chromium-1100', 'chromium-1248'] : []),
  };
}

test('findChrome: CHROME wins over everything', () => {
  assert.equal(findChrome(lookup([playwright, '/usr/bin/google-chrome'], { CHROME: '/x/chrome', PATH: '/opt/a' })), '/x/chrome');
});

test('findChrome: the newest Playwright download comes before a system Chrome', () => {
  assert.equal(findChrome(lookup([playwright, '/opt/a/google-chrome', '/usr/bin/chromium'])), playwright);
});

test('findChrome: system binaries in name order, each on PATH before /usr/bin', () => {
  const all = ['/usr/bin/google-chrome', '/opt/b/google-chrome', '/opt/a/google-chrome-stable', '/opt/a/chromium', '/usr/bin/chromium-browser'];
  assert.equal(findChrome(lookup(all)), '/opt/b/google-chrome');
  assert.equal(findChrome(lookup(all.slice(2))), '/opt/a/google-chrome-stable');
  assert.equal(findChrome(lookup(['/usr/bin/chromium-browser', '/opt/b/chromium'])), '/opt/b/chromium');
  assert.equal(findChrome(lookup(['/usr/bin/chromium-browser'], {})), '/usr/bin/chromium-browser');
});

test('findChrome: without any browser it throws the same clear error', () => {
  assert.throws(() => findChrome(lookup(['/opt/a/firefox'])), /No Chromium found for the browser tests: set CHROME/);
});
