import type { Snapshot } from './db';
import type { ProxyApi } from './proxyApi';
import { quotaKind } from './quota';

/** Refresh proactively once an OAuth access token is within 15 minutes of expiring (or already expired). */
export const REFRESH_LEAD_MS = 15 * 60_000;
/** Minimum spacing between refresh attempts for the same credential. */
export const REFRESH_MIN_INTERVAL_MS = 5 * 60_000;
/** Cap for exponential backoff after consecutive refresh failures. */
export const REFRESH_MAX_BACKOFF_MS = 30 * 60_000;

export interface RefreshAttemptState {
  lastAttemptAt: number;
  consecutiveFailures: number;
}

export type RefreshGuardState = Map<string, RefreshAttemptState>;

export interface RefreshGuardResult {
  auth_index: string;
  label: string;
  ok: boolean;
}

interface RefreshResponse {
  ok?: boolean;
}

function backoffMs(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return REFRESH_MIN_INTERVAL_MS;
  return Math.min(REFRESH_MAX_BACKOFF_MS, REFRESH_MIN_INTERVAL_MS * 2 ** (consecutiveFailures - 1));
}

/**
 * Safety net for CLIProxyAPI's built-in OAuth refresh loop (e.g. after macOS sleep/DarkWake
 * leaves tokens expired while the proxy's retry timer is backed off).
 * Only touches enabled Claude/Codex OAuth credentials that do not require interactive sign-in,
 * never Antigravity or API-key credentials, and rate-limits attempts with exponential backoff.
 */
export async function maybeRefreshExpiredTokens(
  api: ProxyApi,
  snap: Snapshot,
  state: RefreshGuardState,
  log?: (msg: string) => void
): Promise<RefreshGuardResult[]> {
  const results: RefreshGuardResult[] = [];
  const activeKeys = new Set<string>();

  for (const c of snap.credentials) {
    if (!quotaKind(c.provider, c)) continue; // Claude/Codex OAuth only; never antigravity or API keys
    activeKeys.add(c.auth_index);

    if (c.disabled || c.requires_sign_in) continue;
    const expiresAt = c.access_token_expires_at;
    if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) continue;

    const due = expiresAt <= snap.ts + REFRESH_LEAD_MS;
    if (!due) {
      // Token is healthy and well outside the refresh window: clear any prior failure backoff.
      state.delete(c.auth_index);
      continue;
    }

    const prev = state.get(c.auth_index);
    if (prev && snap.ts - prev.lastAttemptAt < backoffMs(prev.consecutiveFailures)) {
      continue;
    }

    let ok: boolean;
    try {
      const res = await api.post<RefreshResponse>('/credentials/refresh', { name: c.auth_id });
      ok = res?.ok === true;
    } catch {
      ok = false;
    }

    state.set(c.auth_index, {
      lastAttemptAt: snap.ts,
      consecutiveFailures: ok ? 0 : (prev?.consecutiveFailures ?? 0) + 1,
    });

    if (log) {
      log(ok ? `refreshGuard: refreshed ${c.label}` : `refreshGuard: refresh failed for ${c.label}`);
    }
    results.push({ auth_index: c.auth_index, label: c.label, ok });
  }

  for (const key of [...state.keys()]) {
    if (!activeKeys.has(key)) state.delete(key);
  }
  return results;
}
