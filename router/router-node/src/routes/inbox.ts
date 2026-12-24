import { Router, Request, Response, NextFunction } from 'express';
import { isSenderDid, isSignedBy } from '../middleware/verifySender';
import { listInbox, markInboxRead, useRequest } from '../services/spacetime';

/**
 * A recipient reads its own agent inbox (spec §7.3). Every request is a flat
 * JSON object signed like an envelope, by the key in `recipient_did`.
 */
export const inboxRouter = Router();

/** How far `created_at` may be from this router's clock, in either direction. */
const MAX_AGE_MS = 5 * 60_000;

function unavailable(res: Response, err: unknown): void {
  console.error('[inbox] SpacetimeDB failed:', err);
  res.status(503).json({
    error: 'SPACETIMEDB_UNAVAILABLE',
    message: 'Could not reach the inbox. Sign a new request and try again shortly.',
  });
}

/**
 * Lets a request through once, when the owner of the inbox signed it for this
 * `action` in the last 5 minutes. The action is part of what is signed, so a
 * signed envelope, or a request for the other route, is of no use here.
 */
function verifyOwner(action: string) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const refuse = (status: number, error: string, message: string) =>
      void res.status(status).json({ error, message });

    if (body.action !== action) {
      return refuse(400, 'INVALID_ACTION', `action must be "${action}".`);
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

/** POST /v1/inbox/list: one page of messages, oldest first. */
inboxRouter.post('/list', verifyOwner('inbox.list'), async (req: Request, res: Response) => {
  const { recipient_did, unread_only = false, after = '' } = req.body;
  if (typeof unread_only !== 'boolean' || typeof after !== 'string') {
    return res.status(400).json({
      error: 'INVALID_FIELD',
      message: 'unread_only must be a boolean and after must be a message_id.',
    });
  }

  try {
    return res.status(200).json(await listInbox(recipient_did, unread_only, after));
  } catch (err) {
    return unavailable(res, err);
  }
});

/** POST /v1/inbox/read: mark one message read. */
inboxRouter.post('/read', verifyOwner('inbox.read'), async (req: Request, res: Response) => {
  const { recipient_did, message_id } = req.body;
  if (typeof message_id !== 'string' || !message_id) {
    return res.status(400).json({
      error: 'MISSING_FIELD',
      message: 'Required field "message_id" is missing, empty or not a string.',
    });
  }

  try {
    if (!(await markInboxRead(recipient_did, message_id))) {
      // The same answer for a message in another inbox: do not tell that it exists.
      return res.status(404).json({
        error: 'MESSAGE_NOT_FOUND',
        message: 'No such message in this inbox.',
        message_id,
      });
    }
    return res.status(200).json({ message_id, read: true });
  } catch (err) {
    return unavailable(res, err);
  }
});
