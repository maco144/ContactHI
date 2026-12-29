import express, { Router } from 'express';
import { readFileSync } from 'fs';
import path from 'path';
import { config } from '../config';

/**
 * GET /me: a page where a person makes a key, signs their preferences and
 * reads their agent inbox, with only a browser. The key stays in the browser;
 * the page uses the same signed routes as any client. Served here, so it calls
 * this router without CORS and signs for exactly this router's URL.
 */
export const meRouter = Router();

const PUBLIC = path.join(__dirname, '..', '..', 'public');

const escapeAttr = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const page = readFileSync(path.join(PUBLIC, 'me.html'), 'utf8')
  .replace('{{ROUTER}}', escapeAttr(config.endpoint_url));

// Only this router's own script, style and API: sender text cannot run.
meRouter.use((_req, res, next) => {
  res.set({
    'Content-Security-Policy':
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
      "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  next();
});

meRouter.get('/', (_req, res) => {
  res.type('html').send(page);
});

// Its script and style; the page itself only through the route above.
const ASSET = /^\/[a-z]+\.(js|css)$/;
const assets = express.static(PUBLIC, { index: false });
meRouter.use((req, res, next) => (ASSET.test(req.path) ? assets(req, res, next) : next()));
