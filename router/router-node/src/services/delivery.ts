import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { config } from '../config';
import { ChiEnvelope } from '../middleware/validate';
import type { Receipt } from './receipt';
import { writeToAgentInbox } from './spacetime';

export type Channel = 'push' | 'sms' | 'email' | 'webhook' | 'agent-inbox';

export interface DeliveryResult {
  success: boolean;
  channel: Channel;
  error?: string;
  /** The receipt this channel delivered with, when it carried one (webhook). */
  receipt?: Receipt;
}

// ---------------------------------------------------------------------------
// FCM Push Notification
// ---------------------------------------------------------------------------

/**
 * Deliver via Firebase Cloud Messaging.
 * Requires recipient's FCM registration token to be stored in their preferences.
 */
export async function deliverPush(
  recipient_did: string,
  message: ChiEnvelope,
  fcm_token: string
): Promise<DeliveryResult> {
  if (!config.fcm_key) {
    return { success: false, channel: 'push', error: 'FCM_NOT_CONFIGURED' };
  }

  try {
    const { default: fetch } = await import('node-fetch');

    const body = {
      to: fcm_token,
      notification: {
        title: `CHI message (${message.intent})`,
        body: typeof message.payload === 'string'
          ? message.payload.slice(0, 200)
          : 'You have a new CHI message',
      },
      data: {
        chi_message_id: message.message_id,
        sender_did: message.sender_did,
        intent: message.intent,
      },
      priority: message.priority !== undefined && message.priority > 200 ? 'high' : 'normal',
    };

    const response = await fetch('https://fcm.googleapis.com/fcm/send', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `key=${config.fcm_key}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      const text = await response.text();
      return { success: false, channel: 'push', error: `FCM_HTTP_${response.status}: ${text}` };
    }

    const result = (await response.json()) as { success?: number; failure?: number };
    if (result.failure && result.failure > 0) {
      return { success: false, channel: 'push', error: 'FCM_SEND_FAILURE' };
    }

    return { success: true, channel: 'push' };
  } catch (err) {
    return { success: false, channel: 'push', error: String(err) };
  }
}

// ---------------------------------------------------------------------------
// SMS via Twilio
// ---------------------------------------------------------------------------

export async function deliverSms(
  phone: string,
  message: ChiEnvelope
): Promise<DeliveryResult> {
  if (!config.twilio_sid || !config.twilio_token || !config.twilio_from) {
    return { success: false, channel: 'sms', error: 'TWILIO_NOT_CONFIGURED' };
  }

  const body = typeof message.payload === 'string'
    ? `[CHI] ${message.payload.slice(0, 140)}`
    : `[CHI] New message from ${message.sender_did} (${message.intent})`;

  try {
    const { default: fetch } = await import('node-fetch');

    const params = new URLSearchParams({
      From: config.twilio_from,
      To: phone,
      Body: body,
    });

    const url = `https://api.twilio.com/2010-04-01/Accounts/${config.twilio_sid}/Messages.json`;
    const credentials = Buffer.from(`${config.twilio_sid}:${config.twilio_token}`).toString('base64');

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Authorization': `Basic ${credentials}`,
      },
      body: params.toString(),
      signal: AbortSignal.timeout(15_000),
    });

    if (!response.ok) {
      const text = await response.text();
      return { success: false, channel: 'sms', error: `TWILIO_HTTP_${response.status}: ${text}` };
    }

    return { success: true, channel: 'sms' };
  } catch (err) {
    return { success: false, channel: 'sms', error: String(err) };
  }
}

// ---------------------------------------------------------------------------
// Email via SMTP (nodemailer)
// ---------------------------------------------------------------------------

/**
 * Send email using SMTP.  Uses nodemailer if available; falls back to a raw
 * SMTP implementation note if the package is not installed.
 *
 * Note: nodemailer is intentionally left as an optional peer dependency to
 * keep the core package slim. Add it to package.json if you need email delivery.
 */
export async function deliverEmail(
  email: string,
  message: ChiEnvelope
): Promise<DeliveryResult> {
  if (!config.smtp_host || !config.smtp_user || !config.smtp_pass) {
    return { success: false, channel: 'email', error: 'SMTP_NOT_CONFIGURED' };
  }

  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const nodemailer = require('nodemailer');

    const transporter = nodemailer.createTransport({
      host: config.smtp_host,
      port: 587,
      secure: false,
      auth: {
        user: config.smtp_user,
        pass: config.smtp_pass,
      },
    });

    const textBody = typeof message.payload === 'string'
      ? message.payload
      : JSON.stringify(message.payload, null, 2);

    await transporter.sendMail({
      from: config.smtp_user,
      to: email,
      subject: `[CHI] ${message.intent} from ${message.sender_did}`,
      text: [
        `You have received a CHI message.`,
        ``,
        `From: ${message.sender_did} (${message.sender_type})`,
        `Intent: ${message.intent}`,
        `Message ID: ${message.message_id}`,
        ``,
        textBody,
      ].join('\n'),
    });

    return { success: true, channel: 'email' };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("Cannot find module 'nodemailer'")) {
      return { success: false, channel: 'email', error: 'NODEMAILER_NOT_INSTALLED' };
    }
    return { success: false, channel: 'email', error: msg };
  }
}

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------

/**
 * Addresses a webhook may reach. Anyone who registers preferences chooses the URL, so
 * everything that is not plainly public internet is refused: IPv4 special-purpose ranges,
 * and every IPv6 address outside global unicast (2000::/3), which takes in loopback,
 * link-local, unique-local, multicast, IPv4-mapped and NAT64. Inside 2000::/3 the IETF
 * block (Teredo among it), documentation and 6to4 are refused as well.
 */
const PUBLIC_IPV6 = new BlockList();
PUBLIC_IPV6.addSubnet('2000::', 3, 'ipv6');
const NOT_PUBLIC = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['192.31.196.0', 24], ['192.52.193.0', 24], ['192.175.48.0', 24],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) NOT_PUBLIC.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  NOT_PUBLIC.addSubnet(net, bits, 'ipv6');
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !NOT_PUBLIC.check(address, 'ipv4');
  if (family === 6) return PUBLIC_IPV6.check(address, 'ipv6') && !NOT_PUBLIC.check(address, 'ipv6');
  return false;
}

export interface WebhookNet {
  /** Every address the name resolves to. */
  resolve(hostname: string): Promise<{ address: string; family: number }[]>;
  isPublic(address: string): boolean;
  /** For tests only: an extra trusted CA and a shorter time limit. */
  ca?: string;
  timeout_ms?: number;
}

const systemNet: WebhookNet = {
  resolve: (hostname) => lookup(hostname, { all: true, verbatim: true }),
  isPublic: isPublicAddress,
};

const WEBHOOK_TIMEOUT_MS = 10_000;

/** Rejects once `signal` aborts, so a slow DNS answer cannot outlast the time limit. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * POST to the recipient's webhook. The name is resolved once; if any address it has is not
 * public, nothing is sent. The connection goes to the address that was checked, while TLS
 * still verifies the certificate against the name. Redirects are not followed, the body of
 * the answer is never read, and the whole request, DNS included, has 10 seconds.
 *
 * Every failure before an answer reads `WEBHOOK_FAILED` for the sender, so the answer does not
 * show what the name resolved to or tell an internal host from an unreachable one. The reason
 * goes to the log.
 *
 * `signed` is the envelope exactly as the sender signed it, `recipient_did` as the sender wrote
 * it. The body carries it whole in `envelope`, so the receiver can check the sender's signature
 * and that the message is for it (spec §8.7, `verifyWebhook` in the SDK). The other fields are
 * the ones bodies had before, copied from it; they are not signed on their own.
 *
 * `receipt`, when this router has a receipt key, is the delivery receipt for this message on
 * this channel (spec §7.8). The body carries it, so the receiver can check that this router let
 * the message through: a sender's signature alone does not show that.
 */
export async function deliverWebhook(
  webhookUrl: string,
  signed: ChiEnvelope,
  net: WebhookNet = systemNet,
  receipt?: Receipt
): Promise<DeliveryResult> {
  const failed = (reason: string): DeliveryResult => {
    console.warn(`[delivery] message_id=${signed.message_id} webhook refused or failed: ${reason}`);
    return { success: false, channel: 'webhook', error: 'WEBHOOK_FAILED' };
  };
  const signal = AbortSignal.timeout(net.timeout_ms ?? WEBHOOK_TIMEOUT_MS);
  try {
    const url = new URL(webhookUrl);
    if (url.protocol !== 'https:') return failed('NOT_HTTPS');
    const hostname = url.hostname.replace(/^\[(.*)\]$/, '$1');
    const literal = isIP(hostname);
    const addresses = literal
      ? [{ address: hostname, family: literal }]
      : await untilAborted(net.resolve(hostname), signal);
    if (addresses.length === 0) return failed('NO_ADDRESS');
    if (!addresses.every((a) => net.isPublic(a.address))) return failed('NOT_PUBLIC_ADDRESS');
    const { address, family } = addresses[0];

    const body = JSON.stringify({
      chi_version: '1.0',
      message_id: signed.message_id,
      sender_did: signed.sender_did,
      sender_type: signed.sender_type,
      intent: signed.intent,
      payload_type: signed.payload_type,
      payload: signed.payload,
      created_at: signed.created_at,
      envelope: signed,
      ...(receipt && { receipt }),
    });
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({
        hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'X-Chi-Message-ID': signed.message_id,
          'X-Chi-Version': '1.0',
        },
        // Connect to the checked addresses and nowhere else; the name stays for TLS and Host.
        lookup: ((_name: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) =>
          options.all ? callback(null, addresses) : callback(null, address, family)) as never,
        agent: false,
        ca: net.ca,
        signal,
      }, (res) => {
        resolve(res.statusCode ?? 0);
        req.destroy(); // the answer's body is not read
      });
      req.on('error', reject);
      req.end(body);
    });

    if (status < 200 || status > 299) {
      return { success: false, channel: 'webhook', error: `WEBHOOK_HTTP_${status}` };
    }
    return { success: true, channel: 'webhook', ...(receipt && { receipt }) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return failed(typeof code === 'string' ? code : (err as Error)?.name ?? 'ERROR');
  }
}

// ---------------------------------------------------------------------------
// Agent Inbox (SpacetimeDB)
// ---------------------------------------------------------------------------

/**
 * Writes the message directly to the recipient's agent inbox table in
 * SpacetimeDB. This is the preferred channel for agent-to-agent communication.
 */
export async function deliverAgentInbox(
  recipient_did: string,
  message: ChiEnvelope
): Promise<DeliveryResult> {
  try {
    await writeToAgentInbox(recipient_did, message);
    return { success: true, channel: 'agent-inbox' };
  } catch (err) {
    return { success: false, channel: 'agent-inbox', error: String(err) };
  }
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

/** A preference record holds only `webhook_url` so far (spec §5.2). */
export interface ChannelEndpoints {
  fcm_token?: string;
  phone?: string;
  email?: string;
  webhook_url?: string;
}

/**
 * Attempt delivery over the given channels in priority order.
 * Returns the first successful result, or the last failure if all channels fail.
 *
 * @param channels   Ordered list of channels to try
 * @param endpoints  Where to reach the recipient on those channels
 * @param message    The CHI envelope to deliver, `recipient_did` canonical
 * @param signed     The same envelope as the sender signed it, for the webhook
 * @param receiptFor Makes the delivery receipt for a channel, for the webhook to carry
 */
export async function deliver(
  channels: Channel[],
  endpoints: ChannelEndpoints,
  message: ChiEnvelope,
  signed: ChiEnvelope,
  receiptFor: (channel: Channel) => Receipt | undefined = () => undefined
): Promise<DeliveryResult> {
  let lastResult: DeliveryResult = {
    success: false,
    channel: 'agent-inbox',
    error: 'NO_CHANNELS',
  };

  for (const channel of channels) {
    let result: DeliveryResult;

    switch (channel) {
      case 'push': {
        const token = endpoints.fcm_token;
        if (!token) {
          result = { success: false, channel: 'push', error: 'NO_FCM_TOKEN' };
          break;
        }
        result = await deliverPush(message.recipient_did, message, token);
        break;
      }

      case 'sms': {
        const phone = endpoints.phone;
        if (!phone) {
          result = { success: false, channel: 'sms', error: 'NO_PHONE_NUMBER' };
          break;
        }
        result = await deliverSms(phone, message);
        break;
      }

      case 'email': {
        const email = endpoints.email;
        if (!email) {
          result = { success: false, channel: 'email', error: 'NO_EMAIL_ADDRESS' };
          break;
        }
        result = await deliverEmail(email, message);
        break;
      }

      case 'webhook': {
        const webhookUrl = endpoints.webhook_url;
        if (!webhookUrl) {
          result = { success: false, channel: 'webhook', error: 'NO_WEBHOOK_URL' };
          break;
        }
        result = await deliverWebhook(webhookUrl, signed, undefined, receiptFor('webhook'));
        break;
      }

      case 'agent-inbox':
        result = await deliverAgentInbox(message.recipient_did, message);
        break;

      default:
        result = { success: false, channel, error: 'UNKNOWN_CHANNEL' };
    }

    lastResult = result;

    if (result.success) {
      console.log(
        `[delivery] message_id=${message.message_id} delivered via channel=${channel}`
      );
      return result;
    }

    console.warn(
      `[delivery] message_id=${message.message_id} channel=${channel} failed: ${result.error}`
    );
  }

  return lastResult;
}
