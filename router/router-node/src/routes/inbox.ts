import { Router, Request, Response, NextFunction } from 'express';
import { unavailable, verifySignedRequest } from '../middleware/signedRequest';
import { deleteMessage, listInbox, markInboxRead } from '../services/spacetime';

/**
 * A recipient reads its own agent inbox (spec §7.3). Every request is a flat
 * JSON object signed like an envelope, by the key in `recipient_did`.
 */
export const inboxRouter = Router();

/** The same answer for a message in another inbox: do not tell that it exists. */
function notFound(res: Response, message_id: string): void {
  res.status(404).json({ error: 'MESSAGE_NOT_FOUND', message: 'No such message in this inbox.', message_id });
}

/** Runs before `verifySignedRequest`, so a malformed request is not used up. */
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
  verifySignedRequest('inbox.list', 'recipient_did'),
  async (req: Request, res: Response) => {
    const { recipient_did, unread_only = false, after = '' } = req.body;
    try {
      const page = await listInbox(recipient_did, unread_only, after);
      return page ? res.status(200).json(page) : notFound(res, after);
    } catch (err) {
      return unavailable(res, err, 'inbox');
    }
  }
);

const messageIdField = requireField(
  ({ message_id }) => typeof message_id === 'string' && message_id !== '',
  'message_id is required and must be a string.'
);

/** POST /v1/inbox/read: mark one message read. */
inboxRouter.post(
  '/read',
  messageIdField,
  verifySignedRequest('inbox.read', 'recipient_did'),
  async (req: Request, res: Response) => {
    const { recipient_did, message_id } = req.body;
    try {
      const found = await markInboxRead(recipient_did, message_id);
      return found ? res.status(200).json({ message_id, read: true }) : notFound(res, message_id);
    } catch (err) {
      return unavailable(res, err, 'inbox');
    }
  }
);

/** POST /v1/inbox/delete: delete one message to this recipient, also one not in the inbox. */
inboxRouter.post(
  '/delete',
  messageIdField,
  verifySignedRequest('inbox.delete', 'recipient_did'),
  async (req: Request, res: Response) => {
    const { recipient_did, message_id } = req.body;
    try {
      const found = await deleteMessage(recipient_did, message_id);
      return found ? res.status(200).json({ message_id, deleted: true }) : notFound(res, message_id);
    } catch (err) {
      return unavailable(res, err, 'inbox');
    }
  }
);
