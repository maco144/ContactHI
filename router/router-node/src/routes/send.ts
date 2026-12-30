import { Router, Request, Response } from 'express';
import { validateEnvelope, ChiEnvelope } from '../middleware/validate';
import { verifySender } from '../middleware/verifySender';
import { checkSender } from '../services/nullcone';
import { getAck, isReducerErr, secondsUntilWindowEnds, submitMessage, SubmitResult, updateAck } from '../services/spacetime';
import { deliver, Channel } from '../services/delivery';
import { checkPermission } from '../services/preferences';
import { checkAllowance, secondsUntilMonthEnds } from '../services/allowance';
import { issueReceipt } from '../services/receipt';

export const sendRouter = Router();

/** 409 for a message_id that was used before; the first message keeps its status. */
function duplicate(res: Response, message_id: string): Response {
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
  //           by middleware. message_id and recipient_did hold no control
  //           characters, so they can be logged as they are.
  // ------------------------------------------------------------------

  // ------------------------------------------------------------------
  // Step 4: The recipient's signed preferences
  // ------------------------------------------------------------------
  let permission;
  try {
    permission = await checkPermission(sender_did, sender_type, recipient_did, intent);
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
      `[send] BLOCKLISTED message_id=${message_id} sender=${sender_did} reason=${JSON.stringify(threatResult.reason ?? null)}`
    );
    return res.status(403).json({
      error: 'SENDER_BLOCKLISTED',
      reason: threatResult.reason ?? 'Sender appears on Nullcone threat feed',
      threat_level: threatResult.threat_level,
      message_id,
    });
  }

  // ------------------------------------------------------------------
  // Step 7b: The sender's monthly allowance, only when SENDER_ALLOWANCES=on
  // ------------------------------------------------------------------
  let allowance;
  try {
    allowance = await checkAllowance(sender_did);
  } catch (err) {
    console.error('[send] No allowance count:', err);
    return res.status(503).json({
      error: 'SPACETIMEDB_UNAVAILABLE',
      message: 'Could not read this sender\'s monthly allowance. Try again shortly.',
      message_id,
    });
  }
  if (allowance && !allowance.allowed) {
    // A repeat of a message sent before is answered as a repeat, as it would be
    // below the limit. Only looked up here: submit_message finds repeats anyway.
    let used;
    try {
      used = await getAck(message_id);
    } catch (err) {
      console.error('[send] No duplicate check:', err);
      return res.status(503).json({
        error: 'SPACETIMEDB_UNAVAILABLE',
        message: 'Could not check this message_id. Try again shortly.',
        message_id,
      });
    }
    if (used) return duplicate(res, message_id);
    const retryAfter = secondsUntilMonthEnds();
    console.log(`[send] ALLOWANCE_EXCEEDED message_id=${message_id} sender=${sender_did} plan=${allowance.plan}`);
    res.setHeader('Retry-After', retryAfter.toString());
    return res.status(429).json({
      error: 'ALLOWANCE_EXCEEDED',
      message: `Your plan covers ${allowance.allowance} delivered message(s) per month.`,
      allowance: allowance.allowance,
      allowance_remaining: 0,
      retry_after: retryAfter,
      message_id,
    });
  }

  // ------------------------------------------------------------------
  // Step 8: Write message to SpacetimeDB, unless it exceeds the rate limit of
  //         the matched rule. The module decides that in the same transaction.
  // ------------------------------------------------------------------
  // From here on the recipient has one name, however the sender wrote it. The
  // signature is checked already; it covers the DID as the sender wrote it.
  const message: ChiEnvelope = { ...envelope, recipient_did: permission.recipient_did };
  let result: SubmitResult;
  try {
    result = await submitMessage(message, permission.rate_limit);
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

  if (result === 'duplicate') return duplicate(res, message_id);

  if (result === 'rate_limited') {
    // Only a submit with a limit can answer rate_limited.
    const { count: limit, period_seconds } = permission.rate_limit!;
    const retryAfter = secondsUntilWindowEnds(period_seconds);
    console.log(`[send] RATE_LIMITED message_id=${message_id} sender=${sender_did} limit=${limit}`);
    res.setHeader('Retry-After', retryAfter.toString());
    return res.status(429).json({
      error: 'RATE_LIMIT_EXCEEDED',
      message: `Recipient permits ${limit} message(s) from you in this window.`,
      rate_limit: limit,
      rate_limit_remaining: 0,
      retry_after: retryAfter,
      message_id,
    });
  }

  // ------------------------------------------------------------------
  // Step 9: Route to delivery channels
  // ------------------------------------------------------------------
  const deliveryResult = await deliver(
    permission.allowed_channels as Channel[],
    { webhook_url: permission.webhook_url },
    message,
    envelope,
    // Over the envelope as the sender signed it, so the sender and a webhook receiver can check the hash.
    (channel) => issueReceipt(envelope, permission, channel)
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
    // Non-fatal for the sender, but nothing fixes the ack later: it stays
    // `pending` until expire_messages, and a delivery is counted toward the
    // sender's allowance only by this call. Logged with a fixed tag to find it.
    // `counted=no` only for a reducer's Err, which rolled back; after a timeout or
    // a lost answer it may have committed, so `counted=unknown`. message_id is
    // the sender's own string, so it is JSON-quoted as well.
    if (deliveryResult.success) {
      console.error(
        `[send] UNCOUNTED_DELIVERY message_id=${JSON.stringify(message_id.slice(0, 200))} ` +
          `sender=${sender_did} channel=${deliveryResult.channel} ` +
          `counted=${isReducerErr(err) ? 'no' : 'unknown'}: update_ack failed:`,
        err
      );
    } else {
      console.warn(`[send] update_ack failed for message_id=${message_id}:`, err);
    }
  }

  // ------------------------------------------------------------------
  // Step 11: Return result
  // ------------------------------------------------------------------
  if (deliveryResult.success) {
    // A webhook delivery already carried its receipt; the sender gets the same one.
    const receipt = deliveryResult.receipt ?? issueReceipt(envelope, permission, deliveryResult.channel);
    return res.status(202).json({
      message_id,
      status: 'delivered',
      channel: deliveryResult.channel,
      ...(receipt && { receipt }),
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
