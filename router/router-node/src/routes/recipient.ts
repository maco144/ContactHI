import { Router, Request, Response } from 'express';
import { unavailable, verifySignedRequest } from '../middleware/signedRequest';
import { deleteRecipient } from '../services/spacetime';

/**
 * POST /v1/recipient/delete (spec §7.3): a recipient deletes everything of its
 * address, signed like an inbox request. Afterwards it refuses every sender as
 * one that never registered, and no record signed before the request is taken.
 */
export const recipientRouter = Router();

recipientRouter.post(
  '/delete',
  verifySignedRequest('recipient.delete', 'recipient_did'),
  async (req: Request, res: Response) => {
    const { recipient_did, created_at } = req.body;
    try {
      const messages_deleted = await deleteRecipient(recipient_did, created_at);
      return res.status(200).json({ recipient_did, deleted: true, messages_deleted });
    } catch (err) {
      return unavailable(res, err, 'recipient');
    }
  }
);
