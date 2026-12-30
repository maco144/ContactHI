/**
 * @contacthi/sdk
 *
 * TypeScript SDK for the CHI/1.0 agent-to-human communication protocol.
 *
 * Quick start:
 *
 *   import { ChiClient, didFromPrivateKey } from '@contacthi/sdk'
 *
 *   const private_key = process.env.CHI_PRIVATE_KEY!
 *   const client = new ChiClient({
 *     router_url: 'https://chi.delivery',
 *     sender_did: await didFromPrivateKey(private_key),
 *     sender_type: 'AA',
 *     private_key,
 *   })
 *
 *   const { message_id } = await client.send({
 *     to: 'did:chi:<public key of the recipient>',
 *     intent: 'inform.shipping_update',
 *     content: 'Your order has shipped.',
 *   })
 */

// Main client
export { ChiClient } from './client'

// Preferences manager (also accessible as client.preferences)
export { PreferencesManager, signPreferences } from './preferences'

// Agent inbox (also accessible as client.inbox)
export { InboxManager } from './inbox'

// Envelope utilities
export {
  createEnvelope,
  didFromPrivateKey,
  signEnvelope,
  verifyEnvelope,
  validateEnvelope,
  isExpired,
} from './envelope'

// Delivery receipts
export { verifyReceipt } from './receipt'

// Receiving a webhook delivery
export { verifyWebhook } from './webhook'

// DID utilities
export {
  createDID,
  parseDID,
  isValidDID,
  addressFromDID,
  canonicalRecipient,
} from './did'

// Error classes
export {
  ChiError,
  InvalidEnvelopeError,
  SignatureError,
  RouterError,
  TimeoutError,
  ConfigError,
} from './errors'

// All types
export type {
  // Domain types
  EntityType,
  Intent,
  IntentClass,
  Channel,
  Priority,
  PayloadType,
  MessageStatus,
  // Core message
  ChiEnvelope,
  // Preferences
  Preferences,
  PreferenceRecord,
  // Agent inbox
  InboxMessage,
  InboxPage,
  PreferenceRule,
  RateLimitPolicy,
  TimeWindow,
  // Results
  PermissionResult,
  DeliveryAck,
  DeliveryReceipt,
  // Config
  ChiClientConfig,
} from './types'

export { intentClass } from './types'

export type { ChiErrorCode, ChiErrorCode as ErrorCode } from './errors'

// ---------------------------------------------------------------------------
// Deprecated aliases
//
// The project was renamed Reach → CHI before 1.0 and the SDK identifiers were
// never carried across. These keep existing imports compiling; they will be
// removed in CHI/1.1.
// ---------------------------------------------------------------------------

export { ChiClient as ReachClient } from './client'
export { ChiError as ReachError } from './errors'
export type { ChiErrorCode as ReachErrorCode } from './errors'
export type {
  ChiEnvelope as ReachMessage,
  ChiClientConfig as ReachClientConfig,
} from './types'
