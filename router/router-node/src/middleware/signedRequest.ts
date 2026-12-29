import { Request, Response, NextFunction } from 'express';
import { config } from '../config';
import { MAX_CLOCK_SKEW_MS } from './validate';
import { isSenderDid, isSignedBy } from './verifySender';
import { useRequest } from '../services/spacetime';

/**
 * Requests that only the owner of a key may make: a recipient reading its
 * inbox, a sender reading its allowance. Each is a flat JSON object signed like
 * an envelope (spec §6.6) by the key in the DID field it names.
 */

const withoutSlash = (url: string) => url.replace(/\/+$/, '');

export function unavailable(res: Response, err: unknown, label: string): void {
  console.error(`[${label}] SpacetimeDB failed:`, err);
  res.status(503).json({
    error: 'SPACETIMEDB_UNAVAILABLE',
    message: 'Could not reach SpacetimeDB. Sign a new request and try again shortly.',
  });
}

/**
 * Lets a request through once, when the key in `body[did_field]` signed it for
 * this `action` on this router in the last 5 minutes. Action and router are
 * part of what is signed, so a signed envelope, a request for another route, or
 * one that another router received is of no use here.
 */
export function verifySignedRequest(action: string, did_field: 'recipient_did' | 'sender_did') {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const refuse = (status: number, error: string, message: string) =>
      void res.status(status).json({ error, message });

    if (body.action !== action) {
      return refuse(400, 'INVALID_ACTION', `action must be "${action}".`);
    }
    if (typeof body.router !== 'string' || withoutSlash(body.router) !== withoutSlash(config.endpoint_url)) {
      return refuse(400, 'WRONG_ROUTER', `router must be this router's URL, ${config.endpoint_url}.`);
    }
    const did = body[did_field];
    if (!isSenderDid(did)) {
      return refuse(400, 'INVALID_DID',
        `${did_field} must be did:chi:<Ed25519 public key as 64 lowercase hex characters>.`);
    }
    if (!Number.isInteger(body.created_at)) {
      return refuse(400, 'INVALID_TIMESTAMP', 'created_at must be a Unix timestamp in milliseconds.');
    }
    if (!isSignedBy(did, body)) {
      return refuse(400, 'SIGNATURE_INVALID',
        `signature must be the hex Ed25519 signature of this request by the key in ${did_field}. ` +
        'See protocol-spec.md §6.6.');
    }
    if (Math.abs(Date.now() - (body.created_at as number)) > MAX_CLOCK_SKEW_MS) {
      return refuse(400, 'REQUEST_EXPIRED',
        'created_at is more than 5 minutes from the time here. Sign a new request.');
    }

    try {
      if (!(await useRequest(body.signature as string))) {
        return refuse(409, 'REQUEST_REPLAYED', 'This request was already used. Sign a new one.');
      }
    } catch (err) {
      return unavailable(res, err, action.split('.')[0]);
    }
    next();
  };
}
