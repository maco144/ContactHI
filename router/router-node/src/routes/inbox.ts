import { Router, Request, Response, NextFunction } from 'express';
import { config } from '../config';
import { isSenderDid, isSignedBy } from '../middleware/verifySender';
import { listInbox, markInboxRead, useRequest } from '../services/spacetime';

/**
 * A recipient reads its own agent inbox (spec §7.3). Every request is a flat
 * JSON object signed like an envelope, by the key in `recipient_did`.
 */
export const inboxRouter = Router();

/** How far `created_at` may be from this router's clock, in either direction. */
const MAX_AGE_MS = 5 * 60_000;

const withoutSlash = (url: string) => url.replace(/\/+$/, '');

function unavailable(res: Response, err: unknown): void {
  console.error('[inbox] SpacetimeDB failed:', err);
  res.status(503).json({
    error: 'SPACETIMEDB_UNAVAILABLE',
    message: 'Could not reach the inbox. Sign a new request and try again shortly.',
  });
}

/** The same answer for a message in another inbox: do not tell that it exists. */
function notFound(res: Response, message_id: string): void {
  res.status(404).json({ error: 'MESSAGE_NOT_FOUND', message: 'No such message in this inbox.', message_id });
}

/**
 * Lets a request through once, when the owner of the inbox signed it for this
 * `action` on this router in the last 5 minutes. Action and router are part of
 * what is signed, so a signed envelope, a request for the other route, or one
 * that another router received is of no use here.
 */
function verifyOwner(action: string) {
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
    if (!isSenderDid(body.recipient_did)) {
      return refuse(400, 'INVALID_DID',
        'recipient_did must be did:chi:<Ed25519 public key as 64 lowercase hex characters>.');
    }
    if (!Number.isInteger(body.created_at)) {
      return refuse(400, 'INVALID_TIMESTAMP', 'created_at must be a Unix timestamp in milliseconds.');
    }
    if (!isSignedBy(body.recipient_did, body)) {
      return refuse(400, 'SIGNATURE_INVALID',
        'signature must be the hex Ed25519 signature of this request by the key in recipient_did. ' +
        'See protocol-spec.md §6.6.');
    }
    if (Math.abs(Date.now() - (body.created_at as number)) > MAX_AGE_MS) {
      return refuse(400, 'REQUEST_EXPIRED',
        'created_at is more than 5 minutes from the time here. Sign a new request.');
    }

    try {
      if (!(await useRequest(body.signature as string))) {
        return refuse(409, 'REQUEST_REPLAYED', 'This request was already used. Sign a new one.');
      }
    } catch (err) {
      return unavailable(res, err);
    }
    next();
  };
}

/** Runs before `verifyOwner`, so a malformed request is not used up. */
function requireField(ok: (body: Record<string, unknown>) => boolean, message: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (ok(req.body ?? {})) next();
    else res.status(400).json({ error: 'INVALID_FIELD', message });
  };
}

/** POST /v1/inbox/list: one page of messages, oldest first. */
inboxRouter.post(
  '/list',
  requireField(
    ({ unread_only = false, after = '' }) => typeof unread_only === 'boolean' && typeof after === 'string',
    'unread_only must be a boolean and after must be a message_id.'
  ),
  verifyOwner('inbox.list'),
  async (req: Request, res: Response) => {
    const { recipient_did, unread_only = false, after = '' } = req.body;
    try {
      const page = await listInbox(recipient_did, unread_only, after);
      return page ? res.status(200).json(page) : notFound(res, after);
    } catch (err) {
      return unavailable(res, err);
    }
  }
);

/** POST /v1/inbox/read: mark one message read. */
inboxRouter.post(
  '/read',
  requireField(
    ({ message_id }) => typeof message_id === 'string' && message_id !== '',
    'message_id is required and must be a string.'
  ),
  verifyOwner('inbox.read'),
  async (req: Request, res: Response) => {
    const { recipient_did, message_id } = req.body;
    try {
      const found = await markInboxRead(recipient_did, message_id);
      return found ? res.status(200).json({ message_id, read: true }) : notFound(res, message_id);
    } catch (err) {
      return unavailable(res, err);
    }
  }
);
