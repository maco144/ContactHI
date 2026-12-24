import { CosmWasmClient } from '@cosmjs/cosmwasm-stargate';
import { fromBech32 } from '@cosmjs/encoding';
import { config } from '../config';
import { TtlCache } from './ttlCache';

/**
 * CosmWasm preference-registry client.
 *
 * ## Why this file was rewritten (2026-09-02)
 *
 * It previously declared its own `PreferenceRule` shape —
 * `{ sender_pattern, sender_types[], intents[], action }` — and re-implemented
 * rule matching in TypeScript against it. **The contract has never emitted any
 * of those fields.** `contracts/src/state.rs` defines a rule as
 * `{ sender_type, intent, allowed_channels, rate_limit, time_window, blocklist }`.
 *
 * With a real registry attached, every matcher read an undefined field and
 * returned `true`, so the first rule always "matched"; then
 * `rule.action === 'allow'` compared `undefined` and fell to the deny branch.
 * The router would have blocked 100% of traffic on the first rule of any real
 * profile. It was never noticed because REGISTRY_CONTRACT has never been set.
 *
 * The contract already evaluates rules on-chain and protocol-spec.md §5.4 says
 * so plainly — *"the registry exposes a single primary query endpoint:
 * check_permission"*. So we ask it, rather than guessing at its data model.
 */

// ---------------------------------------------------------------------------
// On-chain vocabulary — mirrors contracts/src/state.rs exactly.
// Verified against contracts/schema/raw/query.json; regenerate that with
// `cargo run --bin schema` if the enums ever change.
// ---------------------------------------------------------------------------

export type EntityTypeCode =
  | 'CA' | 'LM' | 'GN' | 'AA' | 'RB'
  | 'DR' | 'VH' | 'US' | 'CP' | 'HS'
  | 'any';

export type IntentCode =
  | 'inform' | 'collect' | 'authorize' | 'escalate' | 'result' | 'any';

/** Channel names as the contract serializes them (snake_case). */
export type ChainChannel =
  | 'push' | 'sms' | 'email' | 'webhook' | 'in_app' | 'agent_inbox';

/** A rule exactly as `contracts/src/state.rs::PreferenceRule` serializes it. */
export interface ChainPreferenceRule {
  sender_type: EntityTypeCode;
  intent: IntentCode;
  allowed_channels: ChainChannel[];
  rate_limit?: { count: number; period: string } | null;
  time_window?: { start: string; end: string } | null;
  blocklist: string[];
}

/** `PreferencesResponse` from the contract. */
export interface HumanPreferences {
  owner: string;
  rules: ChainPreferenceRule[];
  default_policy: 'block' | 'allow';
  webhook_url?: string | null;
  updated_at: number;
}

/** A rate-limit policy as the contract declares it. */
export interface RateLimitPolicy {
  count: number;
  period_seconds: number;
}

/** `PermissionResponse` from the contract. */
interface ChainPermissionResponse {
  allowed: boolean;
  allowed_channels: ChainChannel[];
  reason?: string | null;
  /** The matched rule's declared policy. The chain reports; the router enforces. */
  rate_limit?: RateLimitPolicy | null;
}

export interface PermissionResult {
  granted: boolean;
  reason: string;
  allowed_channels?: string[];
  /** Declared policy on the matched rule, for the caller to enforce. */
  rate_limit?: RateLimitPolicy;
}

// ---------------------------------------------------------------------------
// Vocabulary translation
// ---------------------------------------------------------------------------

const VALID_ENTITY_CODES = new Set<string>([
  'CA', 'LM', 'GN', 'AA', 'RB', 'DR', 'VH', 'US', 'CP', 'HS', 'any',
]);

/**
 * The router accepted `human|agent|service|device|dao` for its first six
 * months. Those names exist nowhere in the contract, the spec, or the SDK, and
 * the endpoint has no real callers — so they are simply gone rather than
 * carried forward as a compatibility shim nobody needs.
 */
export function toEntityCode(sender_type: string): EntityTypeCode | null {
  return VALID_ENTITY_CODES.has(sender_type) ? (sender_type as EntityTypeCode) : null;
}

const VALID_INTENT_CODES = new Set<string>([
  'inform', 'collect', 'authorize', 'escalate', 'result', 'any',
]);

/**
 * CHI envelopes carry a granular namespaced intent (`inform.shipping_update`);
 * the registry stores the coarse class (`inform`). The namespace IS the class,
 * so the chain query uses the segment before the first dot.
 */
export function toChainIntent(intent: string): IntentCode {
  const namespace = intent.split('.')[0]?.toLowerCase() ?? '';
  return (VALID_INTENT_CODES.has(namespace) ? namespace : 'any') as IntentCode;
}

/** Contract channel names → the router's internal channel names. */
const CHANNEL_FROM_CHAIN: Record<ChainChannel, string> = {
  push: 'push',
  sms: 'sms',
  email: 'email',
  webhook: 'webhook',
  in_app: 'in-app',
  agent_inbox: 'agent-inbox',
};

function mapChannels(channels: ChainChannel[] | undefined): string[] {
  if (!channels?.length) return ['agent-inbox'];
  return channels.map((c) => CHANNEL_FROM_CHAIN[c] ?? c);
}

// ---------------------------------------------------------------------------
// Client + cache
// ---------------------------------------------------------------------------

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

// Anyone can create sender DIDs without limit, so the caches need one.
export const MAX_CACHED_PERMISSIONS = 10_000;
export const MAX_CACHED_PREFERENCES = 1_000; // a profile can be much larger than a decision

const permCache = new TtlCache<PermissionResult>(CACHE_TTL_MS, MAX_CACHED_PERMISSIONS);
/** `null`: the recipient has no profile. */
const prefCache = new TtlCache<HumanPreferences | null>(CACHE_TTL_MS, MAX_CACHED_PREFERENCES);

let cosmClient: CosmWasmClient | null = null;

async function getCosmClient(): Promise<CosmWasmClient> {
  if (!cosmClient) {
    cosmClient = await CosmWasmClient.connect(config.cosmos_rpc);
  }
  return cosmClient;
}

const QUERY_TIMEOUT_MS = 8_000;

/** Smart-query the registry. Rejects on any failure, including no answer in time. */
async function queryRegistry(msg: Record<string, unknown>): Promise<unknown> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`no answer within ${QUERY_TIMEOUT_MS} ms`)),
      QUERY_TIMEOUT_MS
    );
  });
  const query = getCosmClient().then((client) =>
    client.queryContractSmart(config.registry_contract, msg)
  );
  try {
    return await Promise.race([query, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** When the registry last answered a permission query; 0 once a query fails. */
let lastAnswerAt = 0;

/**
 * What /v1/health may claim. Configuring a contract address proves nothing, so
 * `on-chain` needs a permission query answered recently and none failed since.
 */
export function consentEnforcement(): 'on-chain' | 'unverified' | 'none' {
  if (!config.registry_contract) return 'none';
  return Date.now() - lastAnswerAt < CACHE_TTL_MS ? 'on-chain' : 'unverified';
}

/**
 * Fetch the full preference profile for a recipient. Used for channel endpoint
 * data during delivery, NOT for the permission decision — that is `checkPermission`.
 * Returns null if the recipient has no profile.
 */
export async function getPreferences(recipient_did: string): Promise<HumanPreferences | null> {
  if (!config.registry_contract) return null;
  const address = recipientToAddress(recipient_did);
  if (!address) return null;

  const cached = prefCache.get(address);
  if (cached !== undefined) return cached;

  try {
    const result = (await queryRegistry({
      get_preferences: { address },
    })) as HumanPreferences | null;

    prefCache.set(address, result);
    return result;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('not found') || msg.includes('unknown address')) {
      prefCache.set(address, null);
      return null;
    }
    console.error('[registry] CosmWasm query failed:', msg);
    throw new Error(`Registry query failed: ${msg}`);
  }
}

/**
 * Ask the registry whether a sender may contact a recipient with a given intent.
 *
 * Rule evaluation happens on-chain (contracts/src/contract.rs::check_permission),
 * which is the only place that can see the recipient's rules, blocklists, rate
 * limits and time windows. This function translates vocabularies and caches.
 *
 * Throws when the registry gives no usable answer: without a decision there is
 * nothing to route on (protocol-spec.md §11.3), and callers answer
 * 503 REGISTRY_UNAVAILABLE.
 */
export async function checkPermission(
  sender_did: string,
  sender_type: string,
  recipient_did: string,
  intent: string
): Promise<PermissionResult> {
  // No registry contract → nothing to enforce against. Say so in the result
  // rather than letting it read as a genuine "this recipient has no rules".
  if (!config.registry_contract) {
    console.warn(
      `[registry] UNENFORCED: granting ${sender_did} → ${recipient_did} (${intent}) ` +
        'because REGISTRY_CONTRACT is not set. No consent was checked.'
    );
    return {
      granted: true,
      reason: 'NO_REGISTRY_CONFIGURED',
      // Without a registry we will not reach a human on an external channel.
      allowed_channels: ['agent-inbox'],
    };
  }

  const entityCode = toEntityCode(sender_type);
  const chainIntent = toChainIntent(intent);

  if (!entityCode) {
    return {
      granted: false,
      reason: `UNKNOWN_SENDER_TYPE:${sender_type}`,
    };
  }

  const recipientAddress = recipientToAddress(recipient_did);
  if (!recipientAddress) {
    return { granted: false, reason: 'INVALID_RECIPIENT' };
  }

  const cacheKey = `${sender_did}|${entityCode}|${recipientAddress}|${chainIntent}`;
  const cached = permCache.get(cacheKey);
  if (cached) return cached;

  let response: ChainPermissionResponse;
  try {
    response = (await queryRegistry({
      check_permission: {
        sender_did,
        sender_type: entityCode,
        recipient: recipientAddress,
        intent: chainIntent,
      },
    })) as ChainPermissionResponse;
    if (typeof response?.allowed !== 'boolean') {
      throw new Error('answer is not a PermissionResponse');
    }
    lastAnswerAt = Date.now();
  } catch (err) {
    lastAnswerAt = 0;
    throw new Error(
      `Registry query failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const result: PermissionResult = response.allowed
    ? {
        granted: true,
        reason: response.reason ?? 'RULE_MATCH',
        allowed_channels: mapChannels(response.allowed_channels),
        ...(response.rate_limit ? { rate_limit: response.rate_limit } : {}),
      }
    : {
        granted: false,
        reason: response.reason ?? 'DEFAULT_BLOCK',
      };

  permCache.set(cacheKey, result);
  return result;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * did:chi:<address> / did:cosmos:<chain>:<address> → <address>, or null when it
 * is not an account address on the registry's chain. An entity-type fragment
 * (`#AA`, spec §4.2) is dropped, and a bare address is accepted: the SDK passes
 * one through when it asks for a permission check. The contract cannot hold
 * preferences for such a recipient, so the sender is denied, not told to retry.
 */
function recipientToAddress(did: string): string | null {
  // Outside the try: a malformed REGISTRY_CONTRACT is our fault, not the recipient's.
  const { prefix } = fromBech32(config.registry_contract);
  try {
    const [id, type, ...rest] = did.split('#');
    if (rest.length || (type !== undefined && !toEntityCode(type))) return null;
    const address = id.slice(id.lastIndexOf(':') + 1);
    const decoded = fromBech32(address);
    const valid =
      decoded.prefix === prefix &&
      [20, 32].includes(decoded.data.length) &&
      address === address.toLowerCase(); // the contract accepts only the normalized form
    return valid ? address : null;
  } catch {
    return null;
  }
}
