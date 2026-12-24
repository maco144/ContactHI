/**
 * Consent decisions of a real router process, against a fake Cosmos RPC and a
 * fake SpacetimeDB on localhost. No network, no mocks inside the router.
 */
import assert from 'node:assert/strict';
import { ChildProcess, spawn } from 'node:child_process';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { toBech32 } from '@cosmjs/encoding';
import { QuerySmartContractStateResponse } from 'cosmjs-types/cosmwasm/wasm/v1/query';
import { didFromPrivateKey, signEnvelope } from '../../../sdk/src';

const address = (byte: number, prefix = 'cosmos', length = 20) =>
  toBech32(prefix, new Uint8Array(length).fill(byte));
const REGISTRY = address(1, 'cosmos', 32);
const did = (byte: number) => `did:chi:${address(byte)}`;

// --- fake Cosmos RPC --------------------------------------------------------

type Chain = 'no-contract' | 'silent' | { answer: unknown };
let chain: Chain = 'no-contract';
let chainQueries = 0;

const HASH = 'AA'.repeat(32);
const STATUS = {
  node_info: {
    id: 'aa', listen_addr: 'x', network: 'test', version: '0.37.0', channels: '', moniker: 'x',
    other: {}, protocol_version: { app: '1', block: '1', p2p: '1' },
  },
  sync_info: {
    latest_block_hash: HASH, latest_app_hash: HASH, latest_block_height: '1',
    latest_block_time: '2026-01-01T00:00:00Z', catching_up: false,
  },
  validator_info: {
    address: 'AA', voting_power: '1',
    pub_key: { type: 'tendermint/PubKeyEd25519', value: Buffer.alloc(32).toString('base64') },
  },
};

function abciQuery(): unknown {
  chainQueries += 1;
  if (typeof chain === 'string') {
    return { response: { code: 22, height: '1', log: `no such contract: ${REGISTRY}: not found` } };
  }
  const value = QuerySmartContractStateResponse.encode({
    data: Buffer.from(JSON.stringify(chain.answer)),
  }).finish();
  return { response: { code: 0, height: '1', value: Buffer.from(value).toString('base64') } };
}

const rpc = http.createServer(async (req, res) => {
  const { id, method } = JSON.parse(await readBody(req));
  if (chain === 'silent') return;
  const result = method === 'status' ? STATUS : abciQuery();
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
});

// --- fake SpacetimeDB: records every function the router calls ---------------

let dbCalls: string[] = [];
let dbAnswers: Record<string, unknown> = {}; // function name, or `sql` → JSON answer
const db = http.createServer(async (req, res) => {
  await readBody(req);
  const name = path.basename(req.url ?? '');
  dbCalls.push(name);
  res.end(name in dbAnswers ? JSON.stringify(dbAnswers[name]) : '');
});

// --- helpers ----------------------------------------------------------------

async function readBody(req: http.IncomingMessage): Promise<string> {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body;
}

async function listen(server: http.Server, port = 0): Promise<number> {
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

async function close(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

async function freePort(): Promise<number> {
  const server = http.createServer();
  const port = await listen(server);
  await close(server);
  return port;
}

const routers: ChildProcess[] = [];
let dbPort: number;

const KEY = 'a'.repeat(64); // a test key, used nowhere else
let sender: string;

async function startRouter(env: Record<string, string>): Promise<string> {
  const port = await freePort();
  const router = spawn(process.execPath, ['-r', 'ts-node/register', 'src/index.ts'], {
    cwd: path.join(__dirname, '..'),
    // A clean environment: nothing from the caller's shell may configure the router.
    env: {
      PATH: process.env.PATH, PORT: String(port), SPACETIMEDB_TOKEN: 'test',
      SPACETIMEDB_URL: `http://127.0.0.1:${dbPort}`, NULLCONE_URL: 'http://127.0.0.1:9', ...env,
    },
  });
  routers.push(router);
  let log = '';
  router.stdout.on('data', (d) => (log += d));
  router.stderr.on('data', (d) => (log += d));
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 300; i++) {
    if (router.exitCode !== null) break;
    if (await fetch(`${url}/v1/health`).then((r) => r.ok, () => false)) return url;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`router did not start:\n${log}`);
}

async function post(url: string, body: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const question = (recipient_did: unknown) => ({
  sender_did: sender, sender_type: 'AA', recipient_did, intent: 'inform.test',
});
let nextId = 0;

/** Ask both endpoints about one recipient; `stored` is what the send wrote. */
async function ask(url: string, recipient_did: unknown) {
  const check = await post(`${url}/v1/check-permission`, question(recipient_did));
  dbCalls = [];
  const envelope = {
    ...question(recipient_did), version: '1.0', message_id: `m${nextId++}`, payload: 'hi',
    payload_type: 'text/plain', created_at: Date.now(), ttl_seconds: 300,
  };
  const send = await post(`${url}/v1/send`, await signEnvelope(envelope as any, KEY));
  // register_node is the heartbeat, not part of a send.
  return { check, send, stored: dbCalls.filter((name) => name !== 'register_node') };
}

const enforcement = async (url: string) =>
  ((await (await fetch(`${url}/v1/health`)).json()) as any).registry.consent_enforcement;

async function assertUnavailable(url: string, recipient: string): Promise<void> {
  const { check, send, stored } = await ask(url, recipient);
  assert.deepEqual([check.status, check.body.error], [503, 'REGISTRY_UNAVAILABLE']);
  assert.deepEqual([send.status, send.body.error], [503, 'REGISTRY_UNAVAILABLE']);
  assert.deepEqual(stored, []);
  assert.equal(await enforcement(url), 'unverified');
}

// --- tests: one router throughout, while the chain behind it changes ---------

const GRANT = { answer: { allowed: true, allowed_channels: ['agent_inbox'] } };
let url: string;
let rpcPort: number;

before(async () => {
  sender = await didFromPrivateKey(KEY);
  dbPort = await listen(db);
  rpcPort = await freePort(); // nothing listens here yet
  url = await startRouter({
    REGISTRY_CONTRACT: REGISTRY,
    COSMOS_RPC: `http://127.0.0.1:${rpcPort}`,
  });
});

after(async () => {
  routers.forEach((router) => router.kill());
  await Promise.all([close(db), close(rpc)]);
});

test('health claims nothing before the first query', async () => {
  assert.equal(await enforcement(url), 'unverified');
});

test('unreachable RPC: 503, nothing stored', async () => {
  await assertUnavailable(url, did(10));
});

test('nonexistent contract: 503, nothing stored', async () => {
  await listen(rpc, rpcPort);
  chain = 'no-contract';
  await assertUnavailable(url, did(10));
  assert.ok(chainQueries > 0, 'the registry was asked');
});

test('an answer that is not a permission decision: 503, nothing stored', async () => {
  chain = { answer: { balance: '1' } };
  await assertUnavailable(url, did(10));
});

test('registry grants: delivered, and health reports enforcement', async () => {
  chain = GRANT;
  const { check, send, stored } = await ask(url, did(10));
  assert.deepEqual([check.status, check.body.allowed], [200, true]);
  assert.deepEqual([send.status, send.body.status], [202, 'delivered']);
  assert.deepEqual(stored, ['submit_message', 'write_agent_inbox', 'update_ack']);
  assert.equal(await enforcement(url), 'on-chain');
});

test('limit used up: 429, or 409 when it is the same message again', async () => {
  chain = { answer: { ...GRANT.answer, rate_limit: { count: 1, period_seconds: 86_400 } } };
  const acks = (rows: unknown[][]) => [{ schema: { elements: [{ name: { some: 'message_id' } }] }, rows }];
  dbAnswers = { count_messages_since: [0, 1], sql: acks([]) };
  const fresh = await ask(url, did(16));
  assert.deepEqual([fresh.send.status, fresh.send.body.error], [429, 'RATE_LIMIT_EXCEEDED']);
  dbAnswers.sql = acks([['m']]);
  const again = await ask(url, did(16));
  assert.deepEqual([again.send.status, again.send.body.error], [409, 'DUPLICATE_MESSAGE']);
  assert.deepEqual(again.stored, ['count_messages_since', 'sql'], 'nothing written');
  dbAnswers = {};
});

test('registry denies: 403, nothing stored', async () => {
  chain = { answer: { allowed: false, allowed_channels: [], reason: 'default_block' } };
  const { check, send, stored } = await ask(url, did(11));
  assert.deepEqual([check.status, check.body.allowed], [200, false]);
  assert.deepEqual([send.status, send.body.reason], [403, 'default_block']);
  assert.deepEqual(stored, []);
});

test('malformed recipient: denied without asking the registry', async () => {
  chain = GRANT; // the registry would say yes to anything
  const valid = address(12);
  const before = chainQueries;
  for (const recipient of [
    'did:chi:nobody',
    'did:chi:',
    `did:chi:${valid.slice(0, -1)}${valid.endsWith('q') ? 'p' : 'q'}`, // bad checksum
    `did:chi:${valid.toUpperCase()}`,
    `did:chi:${address(12, 'osmo')}`, // another chain
    `did:chi:${address(12, 'cosmos', 5)}`, // not an account length
    `did:chi:${valid}#nonsense`,
  ]) {
    const { check, send, stored } = await ask(url, recipient);
    assert.deepEqual([check.status, check.body.allowed, check.body.reason],
      [200, false, 'INVALID_RECIPIENT'], recipient);
    assert.deepEqual([send.status, send.body.reason], [403, 'INVALID_RECIPIENT'], recipient);
    assert.deepEqual(stored, [], recipient);
  }
  for (const recipient of [7, [did(12)]]) {
    const { check, send, stored } = await ask(url, recipient);
    assert.deepEqual([check.status, check.body.error], [400, 'MISSING_FIELD']);
    assert.deepEqual([send.status, send.body.error], [400, 'MISSING_FIELD']);
    assert.deepEqual(stored, []);
  }
  assert.equal(chainQueries, before);
});

test('recipient with an entity-type fragment, or a bare address in a check', async () => {
  chain = GRANT;
  const { check, send } = await ask(url, `${did(14)}#AA`);
  assert.deepEqual([check.body.allowed, send.status], [true, 202]);
  const bare = await post(`${url}/v1/check-permission`, question(address(14)));
  assert.equal(bare.body.allowed, true);
});

test('invalid field types are 400 and do not change what health reports', async () => {
  const res = await post(`${url}/v1/check-permission`, { ...question(did(15)), sender_did: 7 });
  assert.equal(res.status, 400);
  assert.equal(await enforcement(url), 'on-chain');
});

test('registry stops answering: 503 after the timeout, and health stops claiming', async () => {
  chain = 'silent';
  assert.equal(await enforcement(url), 'on-chain');
  await assertUnavailable(url, did(13));
});

test('a malformed REGISTRY_CONTRACT refuses to start', async () => {
  await assert.rejects(startRouter({ REGISTRY_CONTRACT: 'cosmos1abc...xyz' }), /not a valid bech32/);
});

test('CHI_ALLOW_NO_REGISTRY: still delivers to agent-inbox and says it is unenforced', async () => {
  const open = await startRouter({ CHI_ALLOW_NO_REGISTRY: 'true' });
  const { check, send } = await ask(open, 'did:chi:anyone');
  assert.deepEqual([check.body.allowed, check.body.reason], [true, 'NO_REGISTRY_CONFIGURED']);
  assert.deepEqual([send.status, send.body.channel], [202, 'agent-inbox']);
  assert.equal(await enforcement(open), 'none');
});

test('requests with an invalid body count toward the per-IP limit', async () => {
  const router = await startRouter({ CHI_ALLOW_NO_REGISTRY: 'true' });
  const invalid = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' };
  for (let i = 0; i < 200; i++) await (await fetch(`${router}/v1/send`, invalid)).text();
  assert.equal((await fetch(`${router}/v1/send`, invalid)).status, 429);
});
