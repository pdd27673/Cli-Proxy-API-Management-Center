import type { CooldownResetLog, CredentialSnap, Db, Snapshot } from './db';
import type { ProxyApi } from './proxyApi';
import { QUOTA_STALE_MS, quotaKind } from './quota';

/** Cooldown reasons (CLIProxyAPI sdk/cliproxy/auth) that a quota reset can lift. */
const QUOTA_REASONS = new Set(['quota', 'credential_quota']);

type Cd = CredentialSnap['cooldowns'][number];
const credentialWide = (cd: Cd) => {
  const k = (cd.model_key ?? '').trim();
  const s = (cd.scope ?? '').toLowerCase();
  return k === '' || k === '*' || s === 'auth' || s === 'credential';
};

/**
 * P1: clears a cooldown on a Claude/Codex OAuth credential when fresh quota data shows capacity
 * left. ResetQuota clears every model on the credential, so it only runs for a credential-wide
 * credential_quota cooldown with no model-scoped cooldown at all.
 * Never touches antigravity, API-key credentials or unknown providers. The only write is
 * POST /routing/cooldown/reset.
 */
export async function maybeClearCooldowns(
  api: ProxyApi,
  db: Db,
  snap: Snapshot
): Promise<CooldownResetLog[]> {
  const logs: CooldownResetLog[] = [];
  for (const c of snap.credentials) {
    if (!quotaKind(c.provider, c)) continue; // excludes antigravity and API keys
    const active = c.cooldowns.filter((cd) => cd.retry_at > snap.ts);
    if (active.length === 0) continue;
    // Model-scoped cooldowns are never auto-reset: the proxy records model-level 429s (including
    // "usage credits required" entitlement errors) as reason "quota", and ResetQuota clears every model.
    if (!active.every(credentialWide)) continue;
    // Only a credential-wide credential_quota hold, and nothing else (credits, payment, auth, unknown).
    if (!active.every((cd) => QUOTA_REASONS.has((cd.reason ?? '').toLowerCase()))) continue;
    if (!active.some((cd) => (cd.reason ?? '').toLowerCase() === 'credential_quota')) continue;
    const fresh = c.quota.filter(
      (q) => q.left !== null && snap.ts - q.observed_at <= QUOTA_STALE_MS && q.observed_at <= snap.ts + 60_000
    );
    const five = fresh.find((q) => q.window === '5h');
    if (!five || (five.left as number) <= 0) continue; // also covers an exhausted window past its reset: unknown
    // Weekly is "known" only when fresh with a value; unknown never blocks on its own.
    const weekly = fresh.find((q) => q.window === 'weekly');
    // A weekly window already past its reset no longer blocks.
    const weeklyReset = weekly?.resets_at != null && weekly.resets_at * 1000 <= snap.ts;
    if (weekly && (weekly.left as number) <= 0 && !weeklyReset) continue;
    try {
      await api.post('/routing/cooldown/reset', { auth_index: c.auth_index });
    } catch {
      continue;
    }
    for (const cd of active) {
      const log: CooldownResetLog = {
        ts: snap.ts,
        auth_index: c.auth_index,
        auth_id: c.auth_id,
        model_key: cd.model_key,
        reason: 'quota_back',
        left: five.left,
      };
      db.logCooldownReset(log);
      logs.push(log);
    }
  }
  return logs;
}
