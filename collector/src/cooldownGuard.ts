import type { CooldownResetLog, CredentialSnap, Db, Snapshot } from './db';
import type { ProxyApi } from './proxyApi';
import { QUOTA_STALE_MS, quotaKind } from './quota';

/** Cooldown reasons (CLIProxyAPI sdk/cliproxy/auth) that a quota reset can lift. */
const QUOTA_REASONS = new Set(['quota', 'credential_quota']);

/** Max drift between auth-level credential_quota retry_at and its triggering model's quota retry_at. */
const CRED_QUOTA_SYNC_WINDOW_MS = 5_000;

type Cd = CredentialSnap['cooldowns'][number];
const credentialWide = (cd: Cd) => {
  const k = (cd.model_key ?? '').trim();
  const s = (cd.scope ?? '').toLowerCase();
  return k === '' || k === '*' || s === 'auth' || s === 'credential';
};

/**
 * P1: clears a cooldown on a Claude/Codex OAuth credential when fresh quota data shows capacity
 * left. ResetQuota clears every model on the credential, so it only runs when an active
 * credential-wide `credential_quota` hold exists and every model-scoped entry belongs to that
 * same credential-wide quota event (either propagated `credential_quota` or the triggering model's
 * `quota` sharing the same `retry_at`). Standalone or independent model-scoped cooldowns are never
 * auto-reset. Never touches antigravity, API-key credentials or unknown providers. The only write
 * is POST /routing/cooldown/reset.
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
    // Only quota cooldowns, and nothing else (credits, payment, auth, unknown).
    if (!active.every((cd) => QUOTA_REASONS.has((cd.reason ?? '').toLowerCase()))) continue;
    // Must have an active credential-wide credential_quota gate.
    const credWideQuota = active.filter(
      (cd) => credentialWide(cd) && (cd.reason ?? '').toLowerCase() === 'credential_quota'
    );
    if (credWideQuota.length === 0) continue;
    // Model-scoped entries are allowed only when they belong to the same credential-wide quota hit:
    // CLIProxyAPI stamps sibling models with reason "credential_quota" and the triggering model
    // with reason "quota" at the exact same retry_at. Independent model-scoped cooldowns (e.g.
    // "usage credits required" on a single model with its own deadline) still block auto-reset.
    const allFromCredQuota = active.every((cd) => {
      if (credentialWide(cd)) return true;
      const reason = (cd.reason ?? '').toLowerCase();
      if (reason === 'credential_quota') return true;
      return credWideQuota.some((cw) => Math.abs(cd.retry_at - cw.retry_at) <= CRED_QUOTA_SYNC_WINDOW_MS);
    });
    if (!allFromCredQuota) continue;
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
