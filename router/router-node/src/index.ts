import express from 'express';
import { config } from './config';
import { healthRouter } from './routes/health';
import { readyRouter } from './routes/ready';
import { sendRouter } from './routes/send';
import { statusRouter } from './routes/status';
import { checkPermissionRouter } from './routes/checkPermission';
import { inboxRouter } from './routes/inbox';
import { recipientRouter } from './routes/recipient';
import { preferencesRouter } from './routes/preferences';
import { allowanceRouter } from './routes/allowance';
import { meRouter } from './routes/me';
import { rootPage } from './routes/root';
import { privacyPage, termsPage } from './routes/legal';
import { installSecurityHeaders } from './middleware/securityHeaders';
import { installRateLimit } from './middleware/rateLimit';
import { installJsonBody } from './middleware/jsonBody';
import { registerNode, repairDeliveredAcks, startHeartbeat, startExpirySweep } from './services/spacetime';
import { checkReceiptKey as receiptKeyDid, retiredReceiptDids } from './services/receipt';

const app = express();

// First, so that every answer has them, a 429 or a 500 too.
installSecurityHeaders(app);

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
app.use('/v1/recipient', recipientRouter);
app.use('/v1/preferences', preferencesRouter);
// Off (the default), /me and its files are 404.
if (config.me_page) app.use('/me', meRouter);
// Off (the default), there is no such route and nothing is read.
if (config.sender_allowances) app.use('/v1/allowance', allowanceRouter);

// Root — node info page
app.get('/', rootPage);
app.get('/privacy', privacyPage);
app.get('/terms', termsPage);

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

  // Not fatal: a module published before this reducer existed simply lacks it.
  try {
    await repairDeliveredAcks();
  } catch (err) {
    console.warn('[startup] Could not repair delivered acks:', err);
  }

  startHeartbeat();
  startExpirySweep();

  app.listen(config.port, () => {
    console.log(`[startup] ContactHI router node "${config.node_id}" listening on port ${config.port}`);
    console.log(`[startup] SpacetimeDB: ${config.spacetimedb_url} / db: ${config.spacetimedb_db}`);
  });
}

main();
