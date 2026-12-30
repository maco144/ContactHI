/**
 * The SDK as npm would ship it: `npm pack` in sdk/, the tarball installed in an
 * empty folder, and the quick start from sdk/README.md run from an ES module, a
 * CommonJS file and TypeScript against routes of this router and a fake
 * SpacetimeDB. Offline: @noble/ed25519 comes from sdk/node_modules, packed too.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer, Server } from 'node:http';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import { didFromPrivateKey, signPreferences } from '../../../sdk/src';
import { FakeSpacetime, listen } from './fakeSpacetime';
import { installJsonBody } from '../src/middleware/jsonBody';

const run = promisify(execFile);
const SDK = path.join(__dirname, '../../../sdk');
const TSC = path.join(__dirname, '../node_modules/typescript/bin/tsc');
const TYPES = path.join(__dirname, '../node_modules/@types');
const KEY = 'a'.repeat(64); // test keys, used nowhere else
const RECIPIENT_KEY = 'c'.repeat(64);

const db = new FakeSpacetime();
let router: Server, url: string, dir: string, app: string, quickStart: string;

/** Pack `cwd` into `dir` and return the tarball's path. */
async function pack(cwd: string, ...flags: string[]): Promise<string> {
  const { stdout } = await run('npm', ['pack', '--json', '--pack-destination', dir, ...flags], { cwd });
  return path.join(dir, JSON.parse(stdout)[0].filename);
}

/** Replace `from` in `code`, which must hold it `times` times. */
function swap(code: string, from: string, to: string, times = 1): string {
  assert.equal(code.split(from).length - 1, times, `quick start holds ${from} ${times} times`);
  return code.split(from).join(to);
}

/** Run `file` with node in the installed folder: it prints `delivered`, and one message reached the inbox. */
async function delivers(file: string): Promise<void> {
  const earlier = db.inbox.length;
  const { stdout } = await run(process.execPath, [file], {
    cwd: app, env: { PATH: process.env.PATH, CHI_PRIVATE_KEY: KEY },
  });
  assert.equal(stdout, 'delivered\n');
  assert.equal(db.inbox.length, earlier + 1);
  assert.equal(db.inbox.at(-1)![2], await didFromPrivateKey(KEY), 'sent with the key in CHI_PRIVATE_KEY');
}

before(async () => {
  process.env.SPACETIMEDB_URL = await listen(db.server);
  delete process.env.NULLCONE_URL;
  const record = await signPreferences({
    default_policy: 'block',
    rules: [{ sender_type: 'AA', intent: 'inform', allowed_channels: ['agent-inbox'] }],
  }, RECIPIENT_KEY);
  db.records.set(record.recipient_did, [JSON.stringify(record), record.created_at]);

  // Loaded here because config reads the environment on import.
  const { sendRouter } = await import('../src/routes/send');
  const { checkPermissionRouter } = await import('../src/routes/checkPermission');
  const { statusRouter } = await import('../src/routes/status');
  const routes = express();
  installJsonBody(routes);
  routes.use('/v1/send', sendRouter);
  routes.use('/v1/check-permission', checkPermissionRouter);
  routes.use('/v1/status', statusRouter);
  router = createServer(routes);
  url = await listen(router);

  dir = await mkdtemp(path.join(tmpdir(), 'chi-packed-sdk-'));
  app = path.join(dir, 'app');
  await mkdir(app);
  // Packed from a copy: prepack rebuilds dist/, which must not touch the checkout.
  const copy = path.join(dir, 'sdk');
  await cp(SDK, copy, { recursive: true, filter: (from) => !/[\\/](node_modules|dist)$/.test(from) });
  await symlink(path.join(SDK, 'node_modules'), path.join(copy, 'node_modules'));
  const sdk = await pack(copy);
  const noble = await pack(path.join(SDK, 'node_modules/@noble/ed25519'), '--ignore-scripts');
  await writeFile(path.join(app, 'package.json'), '{ "name": "quick-start", "private": true }\n');
  await run('npm', ['install', '--offline', '--no-audit', '--no-fund', sdk, noble], { cwd: app });

  const readme = await readFile(path.join(SDK, 'README.md'), 'utf8');
  const code = /## Quick Start\n[\s\S]*?```typescript\n([\s\S]*?)```/.exec(readme)![1];
  quickStart = swap(
    swap(code, "'https://chi.delivery'", JSON.stringify(url)),
    "'did:chi:<recipient public key>'", JSON.stringify(record.recipient_did), 2,
  );
});
after(async () => {
  router.close();
  db.server.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('the tarball holds the build and the README, not the sources, tests or source maps', async () => {
  const { stdout } = await run('npm', ['ls', '--json', '--all'], { cwd: app });
  const { version } = JSON.parse(await readFile(path.join(SDK, 'package.json'), 'utf8'));
  assert.equal(JSON.parse(stdout).dependencies['@contacthi/sdk'].version, version);
  const installed = path.join(app, 'node_modules/@contacthi/sdk');
  for (const file of ['dist/index.js', 'dist/index.d.ts', 'README.md', 'LICENSE.md', 'package.json']) {
    await assert.doesNotReject(readFile(path.join(installed, file)), file);
  }
  for (const file of ['src/index.ts', 'tests/setup.ts', 'tsconfig.json', 'dist/index.js.map', 'RELEASING.md']) {
    await assert.rejects(readFile(path.join(installed, file)), file);
  }
});

test('README quick start from an ES module', async () => {
  await writeFile(path.join(app, 'quick.mjs'), swap(quickStart, 'CHI_PRIVATE_KEY!', 'CHI_PRIVATE_KEY'));
  await delivers('quick.mjs');
});

test('README quick start from a CommonJS file', async () => {
  let code = swap(quickStart, 'CHI_PRIVATE_KEY!', 'CHI_PRIVATE_KEY');
  code = swap(code, "import { ChiClient, didFromPrivateKey } from '@contacthi/sdk'",
    "const { ChiClient, didFromPrivateKey } = require('@contacthi/sdk')\nvoid (async () => {");
  await writeFile(path.join(app, 'quick.cjs'), `${code}})()\n`);
  await delivers('quick.cjs');
});

test('README quick start from TypeScript, type-checked against the packed declarations', async () => {
  await writeFile(path.join(app, 'quick.mts'), quickStart);
  await run(process.execPath, [
    TSC, '--strict', '--module', 'nodenext', '--target', 'es2022', '--types', 'node',
    '--typeRoots', TYPES, '--outDir', 'out', 'quick.mts',
  ], { cwd: app });
  await delivers('out/quick.mjs');
});
