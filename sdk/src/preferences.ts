/**
 * CHI/1.0 Protocol — preferences
 *
 * A recipient's preferences are one record, signed with the key in the
 * recipient's DID. The router stores it, checks the signature and applies the
 * rules; without a record it refuses every sender (protocol-spec.md §5).
 */

import { postJSON, signRequest } from './request'
import type {
  EntityType,
  Intent,
  PermissionResult,
  PreferenceRecord,
  Preferences,
} from './types'
import { ConfigError } from './errors'

/**
 * Make the signed record for these preferences. A router accepts it within
 * 5 minutes, and only when it is newer than the one it has.
 *
 * @param private_key - hex Ed25519 private key; the record is for its DID
 */
export async function signPreferences(
  prefs: Preferences,
  private_key: string
): Promise<PreferenceRecord> {
  return signRequest({ ...prefs, action: 'preferences.put' as const }, private_key)
}

export class PreferencesManager {
  private readonly router_url: string
  private readonly sender_did?: string
  private readonly private_key?: string

  constructor(config: { router_url: string; sender_did?: string; private_key?: string }) {
    this.router_url = config.router_url.replace(/\/$/, '')
    this.sender_did = config.sender_did
    this.private_key = config.private_key
  }

  /**
   * Set your own preferences. This replaces the whole record, so pass every rule
   * you want to keep. `{ rules: [], default_policy: 'block' }` refuses everyone.
   *
   * @throws ConfigError if private_key is not configured
   * @throws SignatureError if private_key is not the key in the configured sender_did
   * @throws RouterError if the router refuses the record
   */
  async set(prefs: Preferences): Promise<void> {
    if (!this.private_key) throw new ConfigError('private_key')
    const record = await signRequest({ ...prefs, action: 'preferences.put' as const }, this.private_key, this.sender_did)
    await postJSON(this.router_url, '/v1/preferences', record)
  }

  /**
   * Ask the router whether a sender may contact a recipient.
   * The recipient defaults to the configured sender_did.
   */
  async checkPermission(
    sender_did: string,
    sender_type: EntityType,
    intent: Intent,
    recipient_did: string | undefined = this.sender_did
  ): Promise<PermissionResult> {
    if (!recipient_did) throw new ConfigError('sender_did (or pass recipient_did argument)')
    const body = { sender_did, sender_type, recipient_did, intent }
    return (await postJSON(this.router_url, '/v1/check-permission', body)) as PermissionResult
  }
}
