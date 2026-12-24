import { checkPermission, PermissionResult } from './preferences';
import { countMessagesInWindow } from './spacetime';

export interface RateLimitVerdict {
  /** False when the sender has reached the declared ceiling. */
  allowed: boolean;
  /** Sends still available in the current window; undefined when unlimited. */
  remaining?: number;
  /** The declared ceiling, when one applies. */
  limit?: number;
}

/**
 * The whole consent decision: the recipient's rules, then the rate limit of the
 * matched rule, counted per sender and canonical recipient DID in the
 * SpacetimeDB `messages` table.
 *
 * `/v1/send` and `/v1/check-permission` both use this, so they cannot disagree.
 *
 * Throws when the record or the count cannot be read. Without them nobody knows
 * whether the recipient allows the message, so callers refuse with 503.
 */
export async function checkPermissionWithRateLimit(
  sender_did: string,
  sender_type: string,
  recipient: string,
  intent: string
): Promise<{ permission: PermissionResult; rate: RateLimitVerdict }> {
  const permission = await checkPermission(sender_did, sender_type, recipient, intent);
  if (!permission.granted || !permission.rate_limit) return { permission, rate: { allowed: true } };

  const { count, period_seconds } = permission.rate_limit;
  const used = await countMessagesInWindow(sender_did, permission.recipient_did, period_seconds);
  // An answer that is not a number must not read as "none used".
  if (!Number.isInteger(used)) throw new Error('the message count is not a number');
  return { permission, rate: { allowed: used < count, remaining: Math.max(0, count - used), limit: count } };
}
