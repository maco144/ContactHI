/**
 * CHI/1.0 Protocol — ChiClient
 *
 * Main entry point for the SDK. Handles:
 *   - Composing, signing, and sending message envelopes to a router node
 *   - Permission checks before sending (optional but recommended)
 *   - Polling for delivery acknowledgements
 *   - Exposing a PreferencesManager for the caller's own preferences
 *   - Exposing an InboxManager for the caller's own agent inbox
 */

import type {
  ReachClientConfig,
  Intent,
  PayloadType,
  Priority,
  MessageStatus,
  DeliveryAck,
  DeliveryReceipt,
  ChiEnvelope,
  PermissionResult,
  RouterSendResponse,
  RouterStatusResponse,
} from './types'
import { createEnvelope, signEnvelope } from './envelope'
import { PreferencesManager } from './preferences'
import { InboxManager } from './inbox'
import { createDID } from './did'
import {
  ChiError,
  RouterError,
  ConfigError,
  TimeoutError,
} from './errors'

/** Default TTL for messages: 24 hours */
const DEFAULT_TTL_SECONDS = 86400

/** Default waitForAck timeout: 30 seconds */
const DEFAULT_ACK_TIMEOUT_MS = 30_000

/** Polling interval for waitForAck */
const ACK_POLL_INTERVAL_MS = 1_000

/** Terminal message statuses that stop polling */
const TERMINAL_STATUSES = new Set<MessageStatus>([
  'delivered',
  'read',
  'responded',
  'expired',
  'failed',
])

export class ChiClient {
  private readonly config: ReachClientConfig
  private readonly base_url: string

  /** Set who may contact you, and check who you may contact */
  public readonly preferences: PreferencesManager

  /** Read the messages in your own agent inbox */
  public readonly inbox: InboxManager

  constructor(config: ReachClientConfig) {
    if (!config.router_url) {
      throw new ConfigError('router_url')
    }

    this.config = config
    this.base_url = config.router_url.replace(/\/$/, '')

    const own = {
      router_url: config.router_url,
      sender_did: config.sender_did,
      private_key: config.private_key,
    }
    this.preferences = new PreferencesManager(own)
    this.inbox = new InboxManager(own)
  }

  // ---------------------------------------------------------------------------
  // send
  // ---------------------------------------------------------------------------

  /**
   * Send a REACH message to a recipient.
   *
   * - Builds a CHI/1.0 envelope
   * - Signs it with the configured private key
   * - POSTs it to the router's /v1/send endpoint
   *
   * @returns message_id and initial status from the router, the signed envelope
   *          and, when the router gave one, its delivery receipt
   * @throws ConfigError if sender_did or private_key is not configured
   * @throws SignatureError if private_key is not the key in sender_did
   * @throws RouterError if the router returns a non-2xx response
   */
  async send(params: {
    /** Recipient DID, did:chi:<public key>, or the public key alone */
    to: string
    intent: Intent
    content: string
    payload_type?: PayloadType
    priority?: Priority
    ttl?: number
    reply_to?: string
  }): Promise<{
    message_id: string
    status: MessageStatus
    /** What was sent, to check `receipt` against with `verifyReceipt` */
    envelope: ChiEnvelope
    /** Signed by the router when it delivered the message and has a receipt key */
    receipt?: DeliveryReceipt
  }> {
    const sender_did = this._requireSenderDID()
    const sender_type = this.config.sender_type ?? 'US'
    if (!this.config.private_key) throw new ConfigError('private_key')

    const recipient_did = params.to.startsWith('did:')
      ? params.to
      : createDID(params.to)

    const unsigned = createEnvelope({
      sender_did,
      sender_type,
      recipient_did,
      intent: params.intent,
      content: params.content,
      payload_type: params.payload_type,
      priority: params.priority,
      ttl: params.ttl ?? DEFAULT_TTL_SECONDS,
      reply_to: params.reply_to,
    })

    const envelope = await signEnvelope(unsigned, this.config.private_key)

    // protocol-spec.md §11: POST /v1/send, body IS the envelope — not wrapped.
    const res = await fetch(`${this.base_url}/v1/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(envelope),
    })

    if (!res.ok) {
      const body = await res.text()
      this._mapRouterError(res.status, body)
    }

    const data = (await res.json()) as RouterSendResponse
    return {
      message_id: data.message_id,
      status: data.status,
      envelope,
      ...(data.receipt && { receipt: data.receipt }),
    }
  }

  // ---------------------------------------------------------------------------
  // checkPermission
  // ---------------------------------------------------------------------------

  /**
   * Ask the router whether you are allowed to contact
   * a recipient with a given intent. Call this before `send` to avoid
   * sending messages that will be rejected.
   *
   * @throws ConfigError if sender_did is not configured
   */
  async checkPermission(params: {
    recipient: string
    intent: Intent
  }): Promise<PermissionResult> {
    const sender_did = this._requireSenderDID()
    const sender_type = this.config.sender_type ?? 'US'

    return this.preferences.checkPermission(
      sender_did,
      sender_type,
      params.intent,
      params.recipient
    )
  }

  // ---------------------------------------------------------------------------
  // waitForAck
  // ---------------------------------------------------------------------------

  /**
   * Poll for a delivery acknowledgement until the message reaches a terminal
   * status (delivered, read, responded, expired, or failed), or the timeout elapses.
   *
   * @param message_id  - ID returned by `send`
   * @param timeout_ms  - Maximum time to wait in milliseconds (default 30 000)
   * @throws TimeoutError if no terminal status is received within the timeout
   */
  async waitForAck(
    message_id: string,
    timeout_ms: number = DEFAULT_ACK_TIMEOUT_MS
  ): Promise<DeliveryAck> {
    const deadline = Date.now() + timeout_ms

    while (Date.now() < deadline) {
      const ack = await this.getStatus(message_id)

      if (TERMINAL_STATUSES.has(ack.status)) {
        return ack
      }

      const remaining = deadline - Date.now()
      if (remaining <= 0) break

      await sleep(Math.min(ACK_POLL_INTERVAL_MS, remaining))
    }

    throw new TimeoutError(message_id, timeout_ms)
  }

  // ---------------------------------------------------------------------------
  // getStatus
  // ---------------------------------------------------------------------------

  /**
   * Fetch the current delivery status for a sent message.
   *
   * @throws RouterError if the router returns a non-2xx response
   */
  async getStatus(message_id: string): Promise<DeliveryAck> {
    if (!message_id) {
      throw new ChiError('INVALID_ENVELOPE', 'message_id is required')
    }

    // protocol-spec.md §11: GET /v1/status/{message_id}
    const res = await fetch(
      `${this.base_url}/v1/status/${encodeURIComponent(message_id)}`,
      { headers: { Accept: 'application/json' } }
    )

    if (!res.ok) {
      const body = await res.text()
      this._mapRouterError(res.status, body)
    }

    const data = (await res.json()) as RouterStatusResponse
    return {
      message_id: data.message_id,
      status: data.status,
      channel_used: data.channel_used ?? null,
      delivered_at: data.delivered_at ?? null,
      read_at: data.read_at ?? null,
      responded_at: data.responded_at ?? null,
      error: data.error ?? null,
    }
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private _requireSenderDID(): string {
    if (!this.config.sender_did) {
      throw new ConfigError('sender_did')
    }
    return this.config.sender_did
  }

  private _mapRouterError(status: number, body: string): never {
    // Map router HTTP error codes to typed ReachErrors where possible
    if (status === 403) {
      // SENDER_BLOCKLISTED is the threat feed; the others are the recipient's own lists.
      if (/blocklist|BLOCKLISTED|SENDER_GLOBALLY_BLOCKED|SENDER_RULE_BLOCKED/.test(body)) {
        throw new ChiError('SENDER_BLOCKLISTED', body)
      }
      if (body.includes('rate_limit') || body.includes('RATE_LIMIT')) {
        throw new ChiError('RATE_LIMIT_EXCEEDED', body)
      }
      throw new ChiError('PERMISSION_DENIED', body)
    }
    if (status === 429) {
      throw new ChiError('RATE_LIMIT_EXCEEDED', body)
    }
    if (status === 404) {
      throw new ChiError('RECIPIENT_NOT_FOUND', `Recipient not found: ${body}`)
    }
    if (status === 401 || body.includes('SIGNATURE_INVALID')) {
      throw new ChiError('SIGNATURE_INVALID', body)
    }
    if (status === 400) {
      throw new ChiError('INVALID_ENVELOPE', body)
    }
    throw new RouterError(status, body)
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
