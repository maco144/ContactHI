import { Router, Request, Response } from 'express';
import { hasControlChars, MAX_DID_LENGTH, MAX_INTENT_LENGTH } from '../middleware/validate';
import { isSenderDid } from '../middleware/verifySender';
import { checkPermissionWithRateLimit } from '../services/rateLimit';
import { checkAllowance } from '../services/allowance';

export const checkPermissionRouter = Router();

/**
 * POST /v1/check-permission
 *
 * Ask this router whether a sender may contact a recipient with a given intent,
 * without sending anything. Agents are expected to call this before `/v1/send`
 * so they never submit a message that will be refused.
 *
 * The decision is this router's own: it reads the record the recipient signed and
 * applies its rules and rate limit. The answer is only `allowed` and the channels,
 * with `reason: 'PERMISSION_DENIED'` for every refusal.
 */
checkPermissionRouter.post('/', async (req: Request, res: Response) => {
  const { sender_did, sender_type, recipient_did, intent } = (req.body ?? {}) as Record<
    string,
    string
  >;

  const missing = ['sender_did', 'sender_type', 'recipient_did', 'intent'].filter(
    (f) => typeof (req.body ?? {})[f] !== 'string' || !req.body[f]
  );
  if (missing.length) {
    return res.status(400).json({
      error: 'MISSING_FIELD',
      message: `Required string field(s) missing: ${missing.join(', ')}.`,
    });
  }

  // `/v1/send` refuses this sender, so do not answer that it may send.
  if (!isSenderDid(sender_did)) {
    return res.status(400).json({
      error: 'INVALID_DID',
      message: 'sender_did must be did:chi:<Ed25519 public key as 64 lowercase hex characters>.',
    });
  }
  if (recipient_did.length > MAX_DID_LENGTH || hasControlChars(recipient_did)) {
    return res.status(400).json({
      error: 'INVALID_DID',
      message: `recipient_did must be at most ${MAX_DID_LENGTH} characters, without control characters.`,
    });
  }

  if (intent.length > MAX_INTENT_LENGTH) {
    return res.status(400).json({
      error: 'INVALID_INTENT',
      message: `intent must be at most ${MAX_INTENT_LENGTH} characters, as /v1/send takes it.`,
    });
  }

  try {
    const { permission, rate } = await checkPermissionWithRateLimit(
      sender_did,
      sender_type,
      recipient_did,
      intent
    );

    // Undefined unless SENDER_ALLOWANCES=on. Asked for every request, refused or not,
    // so no refusal takes less work than another. This request is not signed, so it
    // says whether the message may be sent and nothing more: the sender's numbers
    // are at the signed POST /v1/allowance.
    const allowance = await checkAllowance(sender_did);
    const allowanceOk = allowance?.allowed ?? true;

    // A sender at its ceiling is not allowed to send right now, and saying
    // otherwise here only to refuse at /v1/send would be the worse answer.
    const allowed = permission.granted && rate.allowed && allowanceOk;

    // Anyone may ask this, unsigned and for any sender_did, so the answer must not
    // tell a refusal's cause or the recipient's rules: every refusal reads the same.
    return res.status(200).json(
      allowed
        ? { allowed, allowed_channels: permission.allowed_channels }
        : { allowed, allowed_channels: [], reason: 'PERMISSION_DENIED' }
    );
  } catch (err) {
    console.error('[check-permission] failed:', err);
    return res.status(503).json({
      error: 'REGISTRY_UNAVAILABLE',
      message: 'Could not evaluate permission. Try again shortly.',
    });
  }
});
