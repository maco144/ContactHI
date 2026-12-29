import express from 'express';
import { config } from './config';
import { healthRouter } from './routes/health';
import { readyRouter } from './routes/ready';
import { sendRouter } from './routes/send';
import { statusRouter } from './routes/status';
import { checkPermissionRouter } from './routes/checkPermission';
import { inboxRouter } from './routes/inbox';
import { preferencesRouter } from './routes/preferences';
import { allowanceRouter } from './routes/allowance';
import { meRouter } from './routes/me';
import { installRateLimit } from './middleware/rateLimit';
import { installJsonBody } from './middleware/jsonBody';
import { registerNode, startHeartbeat, startExpirySweep } from './services/spacetime';
import { checkReceiptKey as receiptKeyDid, retiredReceiptDids } from './services/receipt';

const app = express();

// Global rate limit: 200 req/min per IP. Before the body parser, so that
// requests with an invalid body count too.
installRateLimit(app);

// JSON bodies up to 1 MB: malformed is 400, too large is 413
installJsonBody(app);

// Routes
app.use('/v1/health', healthRouter);
app.use('/v1/ready', readyRouter);
app.use('/v1/send', sendRouter);
app.use('/v1/status', statusRouter);
app.use('/v1/check-permission', checkPermissionRouter);
app.use('/v1/inbox', inboxRouter);
app.use('/v1/preferences', preferencesRouter);
// Off (the default), /me and its files are 404.
if (config.me_page) app.use('/me', meRouter);
// Off (the default), there is no such route and nothing is read.
if (config.sender_allowances) app.use('/v1/allowance', allowanceRouter);

// Root — node info page
app.get('/', (_req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>chi.delivery — CHI/1.0 Router Node</title>
<link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;700&display=swap" rel="stylesheet"/>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#0a0a0a;color:#e0e0e0;font-family:'JetBrains Mono',monospace;font-size:14px;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:2rem}
.box{border:1px solid #222;padding:2.5rem 3rem;max-width:520px;width:100%}
.label{color:#606060;font-size:.7rem;letter-spacing:.1em;margin-bottom:1.5rem}
h1{color:#ffb000;font-size:1.4rem;margin-bottom:.4rem}
.sub{color:#606060;font-size:.82rem;margin-bottom:2rem}
.row{display:flex;justify-content:space-between;padding:.4rem 0;border-bottom:1px solid #1a1a1a;font-size:.82rem}
.row:last-of-type{border-bottom:none}
.k{color:#606060}.v{color:#00ff41}
.links{margin-top:1.8rem;display:flex;gap:1.5rem;flex-wrap:wrap}
.links a{color:#00d4ff;font-size:.78rem;text-decoration:none}
.links a:hover{color:#00ff41}
</style>
</head>
<body>
<div class="box">
  <div class="label">// CHI/1.0 ROUTER NODE</div>
  <h1>chi.delivery</h1>
  <p class="sub">Federated router node for the ContactHI protocol.<br/>Agents submit envelopes here. Humans set the rules at <a href="https://chi.contact" style="color:#00d4ff">chi.contact</a>.</p>
  <div class="row"><span class="k">status</span><span class="v">operational</span></div>
  <div class="row"><span class="k">protocol</span><span class="v">CHI/1.0-draft</span></div>
  <div class="row"><span class="k">health</span><span class="v"><a href="/v1/health" style="color:#00ff41">/v1/health</a></span></div>
  <div class="row"><span class="k">ready</span><span class="v"><a href="/v1/ready" style="color:#00ff41">/v1/ready</a></span></div>
  <div class="row"><span class="k">send endpoint</span><span class="v">POST /v1/send</span></div>
  <div class="row"><span class="k">status endpoint</span><span class="v">GET /v1/status/:id</span></div>
  <div class="row"><span class="k">permission check</span><span class="v">POST /v1/check-permission</span></div>
  <div class="links">
    <a href="https://chi.codes" target="_blank">Developer Docs →</a>
    <a href="https://chi.contact" target="_blank">For Humans →</a>
    <a href="https://github.com/maco144/ContactHI" target="_blank">GitHub →</a>
  </div>
</div>
</body>
</html>`);
});

// 404 catch-all
app.use((_req, res) => {
  res.status(404).json({ error: 'NOT_FOUND', message: 'Route not found' });
});

// Error handler
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('[error]', err.message, err.stack);
  res.status(500).json({ error: 'INTERNAL_ERROR', message: 'An unexpected error occurred' });
});

/** Every reducer checks its caller, so a node without a token cannot do anything. */
function assertSpacetimeToken(): void {
  if (config.spacetimedb_token) return;

  console.error(
    '[startup] SPACETIMEDB_TOKEN is not set. The database accepts writes only from\n' +
      '          authorized routers. Refusing to start. See "Connecting to SpacetimeDB"\n' +
      '          in router/router-node/README.md for how to create and authorize a token.'
  );
  process.exit(1);
}

/** A bad key stops the router; no key means no receipts; a refused retired DID is skipped. */
function checkReceiptKey(): void {
  let did: string | null;
  try {
    did = receiptKeyDid();
  } catch (err) {
    console.error(`[startup] ${(err as Error).message}. Refusing to start.`);
    process.exit(1);
  }
  console.log(did ? `[startup] Signing delivery receipts as ${did}` : '[startup] ROUTER_RECEIPT_KEY is not set: no delivery receipts');
  for (const { entry, reason } of retiredReceiptDids().skipped) {
    console.warn(`[startup] ROUTER_RECEIPT_RETIRED_DIDS: entry ${entry} ${reason}; left out of /v1/health`);
  }
}

async function main() {
  assertSpacetimeToken();
  checkReceiptKey();

  // Register this node with SpacetimeDB on startup
  try {
    await registerNode();
    console.log(`[startup] Registered node ${config.node_id} with SpacetimeDB`);
  } catch (err) {
    console.warn('[startup] Could not register node with SpacetimeDB (will retry on next heartbeat):', err);
  }

  startHeartbeat();
  startExpirySweep();

  app.listen(config.port, () => {
    console.log(`[startup] ContactHI router node "${config.node_id}" listening on port ${config.port}`);
    console.log(`[startup] SpacetimeDB: ${config.spacetimedb_url} / db: ${config.spacetimedb_db}`);
  });
}

main();
