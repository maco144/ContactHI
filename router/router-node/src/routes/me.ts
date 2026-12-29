import express, { Router } from 'express';
import { readFileSync } from 'fs';
import path from 'path';
import { config } from '../config';

/**
 * GET /me: a page where a person makes a key, signs their preferences and
 * reads their agent inbox, with only a browser. The key stays in the browser;
 * the page uses the same signed routes as any client. Served here, so it calls
 * this router without CORS and signs for exactly this router's URL.
 * Off by default: index.ts mounts it only with ME_PAGE=on.
 */
export const meRouter = Router();

const PUBLIC = path.join(__dirname, '..', '..', 'public');

const escapeAttr = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Read on first use: with ME_PAGE off, nothing here runs at startup.
let page: string | undefined;
const html = () =>
  (page ??= readFileSync(path.join(PUBLIC, 'me.html'), 'utf8').replace('{{ROUTER}}', escapeAttr(config.endpoint_url)));
let main: URL | undefined;

// Only this router's own script, style and API: sender text cannot run.
meRouter.use((req, res, next) => {
  // www.<this router> shows the same page at the address it signs for.
  const host = (req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
  main ??= new URL(config.endpoint_url);
  if (host === `www.${main.hostname}`) return res.redirect(301, main.origin + req.originalUrl);
  res.set({
    'Content-Security-Policy':
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
      "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex',
  });
  next();
});

meRouter.get('/', (_req, res) => {
  res.type('html').send(html());
});

// Its script and style; the page itself only through the route above.
const ASSET = /^\/[a-z]+\.(js|css)$/;
const assets = express.static(PUBLIC, { index: false });
meRouter.use((req, res, next) => (ASSET.test(req.path) ? assets(req, res, next) : next()));
