import { config } from '../config';
import { TtlCache } from './ttlCache';

export interface ThreatCheckResult {
  blocked: boolean;
  reason?: string;
  threat_level?: 'low' | 'medium' | 'high' | 'critical';
  reported_at?: string;
}

interface NullconeApiResponse {
  did: string;
  blocked: boolean;
  reason?: string;
  threat_level?: 'low' | 'medium' | 'high' | 'critical';
  reported_at?: string;
}

// Any key makes a valid DID, so the number of senders has no natural limit.
export const MAX_CACHED_SENDERS = 10_000;

const CLEAN_TTL_MS = 5 * 60 * 1000;
const BLOCKED_TTL_MS = 60 * 1000; // re-check more often

// Every entry in a TtlCache lives equally long, so the shorter lifetime is in the
// value. One cache, not two: a new answer must replace the old one.
const senders = new TtlCache<{ result: ThreatCheckResult; expires: number }>(CLEAN_TTL_MS, MAX_CACHED_SENDERS);

function remember(did: string, result: ThreatCheckResult): void {
  const ttl = result.blocked ? BLOCKED_TTL_MS : CLEAN_TTL_MS;
  senders.set(did, { result, expires: Date.now() + ttl });
}

/**
 * Checks whether a sender DID appears on the Nullcone threat feed.
 *
 * Nullcone is a federated threat-intelligence layer for the ContactHI network.
 * It aggregates spam reports, sybil clusters, and known-malicious agent DIDs.
 *
 * GET /v1/threat-check?did=<encoded_did>
 * Response: NullconeApiResponse
 *
 * Fails open: if Nullcone is unreachable, we allow the message through and log
 * the outage. This prevents a Nullcone outage from blocking all CHI traffic.
 */
export async function checkSender(did: string): Promise<ThreatCheckResult> {
  // Check cache first
  const cached = senders.get(did);
  if (cached && Date.now() < cached.expires) return cached.result;

  if (!config.nullcone_url || config.nullcone_url.includes('example.com')) {
    // Not configured — skip check
    return { blocked: false, reason: 'NULLCONE_NOT_CONFIGURED' };
  }

  const url = `${config.nullcone_url}/v1/threat-check?did=${encodeURIComponent(did)}`;

  try {
    // Dynamic import to support ESM node-fetch while compiling to CJS
    const { default: fetch } = await import('node-fetch');

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
        'User-Agent': `contacthi-router-node/${config.node_id}`,
      },
      // 3 second timeout
      signal: AbortSignal.timeout(3000),
    });

    if (!response.ok) {
      if (response.status === 404) {
        // DID not in the threat database — clean
        const result: ThreatCheckResult = { blocked: false };
        remember(did, result);
        return result;
      }
      console.warn(`[nullcone] Non-OK response ${response.status} for did=${did}`);
      return { blocked: false, reason: 'NULLCONE_ERROR' };
    }

    const data = (await response.json()) as NullconeApiResponse | null;

    if (typeof data?.blocked !== 'boolean') {
      // An answer we cannot read is a failed lookup, not a clean sender.
      console.warn(`[nullcone] Malformed answer for did=${did}: 'blocked' is not true or false`);
      return { blocked: false, reason: 'NULLCONE_ERROR' };
    }

    const result: ThreatCheckResult = {
      blocked: data.blocked,
      reason: data.reason,
      threat_level: data.threat_level,
      reported_at: data.reported_at,
    };

    remember(did, result);

    if (data.blocked) {
      console.warn(
        `[nullcone] Sender ${did} is blocklisted: ${JSON.stringify(data.reason ?? null)} (level=${JSON.stringify(data.threat_level ?? null)})`
      );
    }

    return result;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[nullcone] Threat check failed for ${did}: ${msg}`);
    // Fail open: do not block traffic when Nullcone is unavailable
    return { blocked: false, reason: 'NULLCONE_UNAVAILABLE' };
  }
}
