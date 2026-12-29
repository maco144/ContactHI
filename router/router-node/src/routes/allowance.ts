import { Router, Request, Response } from 'express';
import { unavailable, verifySignedRequest } from '../middleware/signedRequest';
import { checkAllowance, secondsUntilMonthEnds } from '../services/allowance';

/**
 * POST /v1/allowance: a sender reads its own plan and what is left of its
 * monthly allowance. Signed by the key in `sender_did`, with `action`
 * "allowance.get", like an inbox request (spec §7.3). Mounted only with
 * SENDER_ALLOWANCES=on; other senders and /v1/check-permission never see it.
 */
export const allowanceRouter = Router();

allowanceRouter.post('/', verifySignedRequest('allowance.get', 'sender_did'), async (req: Request, res: Response) => {
  const { sender_did } = req.body;
  try {
    const verdict = (await checkAllowance(sender_did))!;
    return res.status(200).json({
      sender_did,
      plan: verdict.plan,
      allowance: verdict.allowance,
      allowance_remaining: verdict.remaining,
      resets_in: secondsUntilMonthEnds(),
    });
  } catch (err) {
    return unavailable(res, err, 'allowance');
  }
});
