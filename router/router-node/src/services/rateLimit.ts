import { canonicalRecipient, checkPermission, PermissionResult } from './preferences';
import { countMessagesInWindow } from './spacetime';

/** The window counted when no limit applies; the answer is not used. */
const UNLIMITED_PERIOD = 3_600;

export interface RateLimitVerdict {
  /** False when the sender has reached the declared ceiling. */
  allowed: boolean;
}

/**
 * What `/v1/send` would decide now, for `/v1/check-permission`: the recipient's
 * rules, then the rate limit of the matched rule, counted per sender and canonical
 * recipient DID in the SpacetimeDB `messages` table.
 *
 * `/v1/send` must not use this: between this count and storing the message, others
 * can be stored. The module counts for it, in the step that stores (`submitMessage`).
 *
 * The count is made for every recipient that has a key, also when the rules have
 * already refused or set no limit: the caller is unsigned, and a refusal that takes
 * one database call more than the others would tell it which one it got.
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
  // Without a key the DID is refused by its form alone, which the caller can see too.
  const recipient_did = canonicalRecipient(recipient);
  if (!recipient_did) return { permission, rate: { allowed: true } };

  const limit = (permission.granted && permission.rate_limit) || undefined;
  const used = await countMessagesInWindow(sender_did, recipient_did, limit?.period_seconds ?? UNLIMITED_PERIOD);
  return { permission, rate: { allowed: !limit || used < limit.count } };
}
