import { Router, Request, Response } from 'express';
import { validateEnvelope, ChiEnvelope } from '../middleware/validate';
import { verifySender } from '../middleware/verifySender';
import { checkSender } from '../services/nullcone';
import { getAck, submitMessage, updateAck } from '../services/spacetime';
import { deliver, Channel } from '../services/delivery';
import { checkPermissionWithRateLimit } from '../services/rateLimit';

export const sendRouter = Router();

function refuseDuplicate(res: Response, message_id: string) {
  console.log(`[send] DUPLICATE message_id=${message_id}`);
  return res.status(409).json({
    error: 'DUPLICATE_MESSAGE',
    message:
      'This message_id was already used, so this message was not delivered. ' +
      'GET /v1/status/:message_id has the status of the first one; a new message needs a new message_id.',
    message_id,
  });
}

sendRouter.post('/', validateEnvelope, verifySender, async (req: Request, res: Response) => {
  const envelope = req.body as ChiEnvelope;
  const {
    message_id,
    sender_did,
    sender_type,
    recipient_did,
    intent,
  } = envelope;

  console.log(
    `[send] message_id=${message_id} sender=${sender_did} recipient=${recipient_did} intent=${intent}`
  );

  // ------------------------------------------------------------------
  // Step 1-3: Envelope structure, TTL and sender signature were validated
  //           by middleware.
  // ------------------------------------------------------------------

  // ------------------------------------------------------------------
  // Step 4: The recipient's signed preferences and the rate limit they set
  // ------------------------------------------------------------------
  let decision;
  try {
    decision = await checkPermissionWithRateLimit(sender_did, sender_type, recipient_did, intent);
  } catch (err) {
    console.error('[send] No consent decision:', err);
    return res.status(503).json({
      error: 'REGISTRY_UNAVAILABLE',
      message: 'Could not read the recipient\'s preferences. Try again shortly.',
    });
  }

  // ------------------------------------------------------------------
  // Step 5: Permission denied
  // ------------------------------------------------------------------
  const { permission, rate } = decision;
  if (!permission.granted) {
    console.log(
      `[send] DENIED message_id=${message_id} reason=${permission.reason}`
    );
    return res.status(403).json({
      error: 'PERMISSION_DENIED',
      reason: permission.reason,
      message_id,
    });
  }

  // ------------------------------------------------------------------
  // Step 5b: Rate limit declared by the matched rule
  //
  // Checked before the message is written, so a refused send leaves no row —
  // otherwise the refusal would itself count against the sender's next window.
  // ------------------------------------------------------------------
  if (!rate.allowed) {
    // The message that used up the limit may be this one, sent again.
    if (await getAck(message_id).catch(() => null)) return refuseDuplicate(res, message_id);
    console.log(
      `[send] RATE_LIMITED message_id=${message_id} sender=${sender_did} limit=${rate.limit}`
    );
    return res.status(429).json({
      error: 'RATE_LIMIT_EXCEEDED',
      message: `Recipient permits ${rate.limit} message(s) from you in this window.`,
      rate_limit: rate.limit,
      rate_limit_remaining: 0,
      message_id,
    });
  }

  // ------------------------------------------------------------------
  // Step 6-7: Nullcone threat feed check
  // ------------------------------------------------------------------
  let threatResult;
  try {
    threatResult = await checkSender(sender_did);
  } catch (err) {
    // Fail open — log and continue
    console.warn('[send] Nullcone check threw unexpectedly:', err);
    threatResult = { blocked: false };
  }

  if (threatResult.blocked) {
    console.log(
      `[send] BLOCKLISTED message_id=${message_id} sender=${sender_did} reason=${threatResult.reason}`
    );
    return res.status(403).json({
      error: 'SENDER_BLOCKLISTED',
      reason: threatResult.reason ?? 'Sender appears on Nullcone threat feed',
      threat_level: threatResult.threat_level,
      message_id,
    });
  }

  // ------------------------------------------------------------------
  // Step 8: Write message to SpacetimeDB
  // ------------------------------------------------------------------
  // From here on the recipient has one name, however the sender wrote it. The
  // signature is checked already; it covers the DID as the sender wrote it.
  const message: ChiEnvelope = { ...envelope, recipient_did: permission.recipient_did };
  let isNew: boolean;
  try {
    isNew = await submitMessage(message);
  } catch (err) {
    console.error('[send] SpacetimeDB submitMessage failed:', err);
    // It may have been recorded all the same (a timeout), and then its
    // message_id is used up. Nothing was delivered, so a new one is safe.
    return res.status(503).json({
      error: 'SPACETIMEDB_UNAVAILABLE',
      message: 'Message could not be recorded and was not delivered. Please retry with a new message_id.',
      message_id,
    });
  }

  if (!isNew) return refuseDuplicate(res, message_id);

  // ------------------------------------------------------------------
  // Step 9: Route to delivery channels
  // ------------------------------------------------------------------
  const deliveryResult = await deliver(
    permission.allowed_channels as Channel[],
    { webhook_url: permission.webhook_url },
    message
  );

  // ------------------------------------------------------------------
  // Step 10: Update ack in SpacetimeDB
  // ------------------------------------------------------------------
  const newStatus = deliveryResult.success ? 'delivered' : 'failed';
  try {
    await updateAck(
      message_id,
      newStatus,
      deliveryResult.success ? deliveryResult.channel : undefined,
      deliveryResult.success ? undefined : deliveryResult.error
    );
  } catch (err) {
    console.warn('[send] Failed to update ack in SpacetimeDB:', err);
    // Non-fatal: message was delivered; ack will be reconciled by expire_messages
  }

  // ------------------------------------------------------------------
  // Step 11: Return result
  // ------------------------------------------------------------------
  if (deliveryResult.success) {
    return res.status(202).json({
      message_id,
      status: 'delivered',
      channel: deliveryResult.channel,
    });
  } else {
    // Message was accepted and recorded but delivery failed.
    // The client should poll /v1/status/:message_id for updates.
    return res.status(202).json({
      message_id,
      status: 'pending',
      note: 'Message recorded, but delivery failed. To try again, send it with a new message_id.',
      delivery_error: deliveryResult.error,
    });
  }
});
