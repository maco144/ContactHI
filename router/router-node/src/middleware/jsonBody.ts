import express from 'express';

/** Largest request body the router reads (protocol-spec.md §6.5). */
export const BODY_LIMIT = '1mb';

/**
 * Parses JSON bodies up to BODY_LIMIT. A body that is not JSON is 400
 * `INVALID_JSON` and a body over the limit is 413 `ENVELOPE_TOO_LARGE`;
 * without the handler below both would reach the catch-all as a 500.
 * Install before the routes.
 */
export function installJsonBody(app: express.Express): void {
  app.use(express.json({ limit: BODY_LIMIT }));
  app.use(((err, _req, res, next) => {
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'INVALID_JSON', message: 'The request body is not valid JSON.' });
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: 'ENVELOPE_TOO_LARGE', message: `The request body is over ${BODY_LIMIT}.` });
    }
    // Other body-parser refusals (unknown Content-Encoding or charset, aborted upload) keep their 4xx.
    if (err?.expose && err.status >= 400 && err.status < 500) {
      return res.status(err.status).json({ error: 'INVALID_BODY', message: err.message });
    }
    next(err);
  }) as express.ErrorRequestHandler);
}
