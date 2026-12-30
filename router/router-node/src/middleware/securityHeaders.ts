import express from 'express';

/** Sent on every answer; a route that serves a page sets its own, stricter or wider, CSP. */
export const API_CSP = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * Security headers on every router answer, refusals and errors included, and
 * no `X-Powered-By`. Install first, before anything that can answer.
 */
export function installSecurityHeaders(app: express.Express): void {
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.set({
      'Strict-Transport-Security': 'max-age=31536000',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': API_CSP,
    });
    next();
  });
}
