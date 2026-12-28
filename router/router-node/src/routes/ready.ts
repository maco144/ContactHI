import { Router, Request, Response } from 'express';
import { reachSpacetime } from '../services/spacetime';

export const readyRouter = Router();

/**
 * GET /v1/ready
 *
 * 200 only when this router can use SpacetimeDB right now: the database answers,
 * the module is published and this router's token is authorized. Otherwise 503.
 * Unlike /v1/health, this is what an uptime alarm should watch.
 */
readyRouter.get('/', async (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    await reachSpacetime();
    return res.status(200).json({ status: 'ready' });
  } catch (err) {
    console.warn('[ready] SpacetimeDB unreachable:', err);
    return res.status(503).json({
      status: 'unavailable',
      error: 'SPACETIMEDB_UNAVAILABLE',
      message: 'This router cannot reach its database.',
    });
  }
});
