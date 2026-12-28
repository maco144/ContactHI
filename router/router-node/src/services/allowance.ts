import { config } from '../config';
import { getSenderMonth } from './spacetime';

/**
 * Delivered messages per calendar month (UTC) that each plan includes. A sender
 * with no plan in the `sender_plans` table is on `free`. Placeholders until the
 * numbers are set; the only place they are kept.
 */
export const PLANS: Readonly<Record<string, { monthly_delivered: number }>> = {
  free: { monthly_delivered: 1_000 },
  pro: { monthly_delivered: 100_000 },
};

export interface AllowanceVerdict {
  allowed: boolean;
  plan: string;
  allowance: number;
  remaining: number;
}

/**
 * Whether this sender's plan still covers a message this month. Undefined while
 * `SENDER_ALLOWANCES` is not `on`: then nothing is looked up and nobody is
 * refused. Only senders are counted, and only delivered messages; recipients
 * never pay.
 *
 * Delivered messages count, so messages on their way at the same moment can
 * each pass and go a few over. Throws when the count cannot be read; callers
 * answer 503.
 */
export async function checkAllowance(sender_did: string): Promise<AllowanceVerdict | undefined> {
  if (!config.sender_allowances) return undefined;
  const { plan: stored, delivered } = await getSenderMonth(sender_did);
  let plan = stored ?? 'free';
  if (!Object.prototype.hasOwnProperty.call(PLANS, plan)) {
    console.warn(`[allowance] sender ${sender_did} has unknown plan '${plan}'; using free`);
    plan = 'free';
  }
  const allowance = PLANS[plan].monthly_delivered;
  return { allowed: delivered < allowance, plan, allowance, remaining: Math.max(0, allowance - delivered) };
}

/** Whole seconds until the next UTC month begins, when the allowance starts again. */
export function secondsUntilMonthEnds(now = Date.now()): number {
  const d = new Date(now);
  return Math.ceil((Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - now) / 1_000);
}
