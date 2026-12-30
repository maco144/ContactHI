/**
 * CHI/1.0 Protocol — the agent inbox
 *
 * Messages delivered on the `agent-inbox` channel wait at the router. Only the
 * owner of the recipient DID can read or delete them: every request is signed with its
 * key, names this router, and works once (protocol-spec.md §7.3).
 */

import type { InboxPage } from './types'
import { ChiError, ConfigError } from './errors'
import { postJSON, signRequest } from './request'

export class InboxManager {
  private readonly router_url: string
  private readonly sender_did?: string
  private readonly private_key?: string

  constructor(config: { router_url: string; sender_did?: string; private_key?: string }) {
    this.router_url = config.router_url.replace(/\/$/, '')
    this.sender_did = config.sender_did
    this.private_key = config.private_key
  }

  /**
   * One page of the messages to the DID of your key, oldest first. To find new
   * messages, pass `unread_only`; for the next page, `after` the last message_id.
   *
   * @throws ConfigError if private_key is not configured
   * @throws SignatureError if private_key is not the key in the configured sender_did
   * @throws RouterError if the router refuses the request (404 for an unknown `after`)
   */
  async list(params: { unread_only?: boolean; after?: string } = {}): Promise<InboxPage> {
    const { unread_only, after } = params
    return (await this._post('inbox.list', { unread_only, after })) as InboxPage
  }

  /**
   * Mark one of your messages read.
   *
   * @throws RouterError 404 if your inbox has no such message
   */
  async markRead(message_id: string): Promise<void> {
    if (!message_id) throw new ChiError('INVALID_ENVELOPE', 'message_id is required')
    await this._post('inbox.read', { message_id })
  }

  /**
   * Delete one message to your DID: its text in the inbox and the router's
   * record of it. The sender can still see that it was delivered.
   *
   * @throws RouterError 404 if there is no such message to your DID
   */
  async delete(message_id: string): Promise<void> {
    if (!message_id) throw new ChiError('INVALID_ENVELOPE', 'message_id is required')
    await this._post('inbox.delete', { message_id })
  }

  /**
   * Delete everything of your DID at the router: your preference record, so
   * every sender is refused as if you never registered, and every message to
   * you. A record signed before this cannot bring it back; sign a new one to
   * register again. Answers how many messages were deleted.
   */
  async deleteEverything(): Promise<{ messages_deleted: number }> {
    const { messages_deleted } = (await this._post('recipient.delete', {})) as { messages_deleted: number }
    return { messages_deleted }
  }

  private async _post(
    action: 'inbox.list' | 'inbox.read' | 'inbox.delete' | 'recipient.delete',
    fields: object
  ): Promise<unknown> {
    if (!this.private_key) throw new ConfigError('private_key')
    // The router compares `router` with its own URL, so it is the one we post to.
    const request = await signRequest(
      { ...fields, action, router: this.router_url },
      this.private_key,
      this.sender_did
    )
    return postJSON(this.router_url, `/v1/${action.replace('.', '/')}`, request)
  }
}
