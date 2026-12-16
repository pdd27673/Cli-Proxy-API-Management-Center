import type { CredentialSnap, Rejection, Snapshot, StoredExecution } from './db';
import { quotaOnlyBlock, resetPassed } from './chains';
import { modelFamily } from './derive';
import { windowAppliesTo } from './quota';

export type FailureClass = 'ok' | 'model_choice' | 'routing' | 'genuine' | 'unknown';

const QUOTA_FRESH_MS = 10 * 60_000;

type Avail = 'has' | 'out' | 'unknown';

const QUOTA_FAIL_RE =
  /usage_limit_reached|resource_exhausted|quota_exhausted|insufficient_\w*_credits|rate_limit|usage limit|cooling down/i;

type Cooldown = CredentialSnap['cooldowns'][number] & { scope?: string };

/** Cooldown with no model key (or an auth/credential scope) applies to every model. */
function credentialWide(cd: Cooldown): boolean {
  const key = (cd.model_key ?? '').trim();
  const scope = (cd.scope ?? '').toLowerCase();
  return key === '' || key === '*' || scope === 'auth' || scope === 'credential';
}

function cooling(c: CredentialSnap, model: string | null, at: number): boolean {
  return (c.cooldowns as Cooldown[]).some(
    (cd) => cd.retry_at > at && (credentialWide(cd) || (model !== null && cd.model_key === model))
  );
}

/** Quota state; windows must be fresh at the snapshot and the snapshot recent at failure time. */
function quotaState(c: CredentialSnap, snap: Snapshot, failTs: number, model: string | null = null): Avail {
  if (failTs - snap.ts > QUOTA_FRESH_MS) return 'unknown';
  // Per-model weekly windows only constrain their own model.
  const windows = c.quota.filter((q) => windowAppliesTo(q.window, model));
  let unknown = windows.length === 0;
  for (const q of windows) {
    const fresh = q.left !== null && snap.ts - q.observed_at <= QUOTA_FRESH_MS;
    // Exhausted, but the window reset before the failure: the reading says nothing now.
    const resetBeforeFailure = fresh && (q.left as number) <= 0 && q.resets_at !== null && q.resets_at * 1000 <= failTs;
    if (!fresh || resetBeforeFailure) unknown = true;
    else if ((q.left as number) <= 0) return 'out';
  }
  return unknown ? 'unknown' : 'has';
}

/**
 * A credential the proxy cannot use at all: disabled, held for a non-quota reason (sign-in,
 * payment, ...), or held only by quota (quota_blocked) while its window has not reset. The
 * proxy's `unavailable` flag lags a quota reset, so a quota-only hold is lifted once an
 * exhausted window's reset has passed by the failure time.
 */
function stateOut(c: CredentialSnap, failTs: number): boolean {
  if (c.disabled || (c.status ?? '').toLowerCase() === 'disabled') return true;
  if (!c.unavailable) return false;
  if (!quotaOnlyBlock(c)) return true;
  return !c.quota.some((q) => resetPassed(q, failTs));
}

/** Availability of a covering credential for the model at failure time. */
function availability(c: CredentialSnap, model: string, snap: Snapshot, failTs: number): Avail {
  if (stateOut(c, failTs) || cooling(c, model, failTs)) return 'out';
  return quotaState(c, snap, failTs, model);
}

/** Availability of a non-covering same-family credential: only its own state counts. */
function alternativeAvailability(c: CredentialSnap, snap: Snapshot, failTs: number): Avail {
  if (stateOut(c, failTs) || cooling(c, null, failTs)) return 'out';
  return quotaState(c, snap, failTs);
}

function quotaFailure(a: StoredExecution): boolean {
  if (a.fail_status === 429) return true;
  // Body text only counts for statuses that can carry quota errors.
  if (a.fail_status !== null && a.fail_status !== undefined && a.fail_status !== 403) return false;
  return QUOTA_FAIL_RE.test(`${a.fail_code ?? ''} ${a.fail_body ?? ''}`);
}

/** The proxy's own "every credential for this model is cooling down" rejection. */
const isModelCooldown = (r: Rejection | undefined): boolean =>
  !!r && (r.code === 'model_cooldown' || /credentials for model \S+ are cooling down/i.test(r.message ?? ''));

const covers = (c: CredentialSnap, model: string) => c.models.includes(model);

const inFamily = (c: CredentialSnap, family: string) =>
  c.models.some((m) => modelFamily(m, c.provider) === family);

/**
 * Classifies a whole inbound request (trace) against the nearest snapshot at or before it.
 * Pure: the caller selects the snapshot.
 */
export function classifyTrace(
  t: { model: string; attempts: StoredExecution[]; rejection?: Rejection },
  snap: Snapshot
): FailureClass {
  if (t.attempts.some((a) => !a.failed)) return 'ok';

  const failed = t.attempts.filter((a) => a.failed);
  const failTs = failed.length
    ? Math.min(...failed.map((a) => a.ts))
    : (t.rejection?.ts ?? t.attempts[0]?.ts ?? snap.ts);

  // Per-trace evidence: how each credential's attempt(s) in this trace ended.
  const evidence = new Map<string, 'quota' | 'other'>();
  for (const a of failed) {
    for (const k of [a.auth_index, a.auth_id]) {
      if (!k) continue;
      if (quotaFailure(a)) evidence.set(k, 'quota');
      else if (!evidence.has(k)) evidence.set(k, 'other');
    }
  }
  const evidenceFor = (c: CredentialSnap) => evidence.get(c.auth_index) ?? evidence.get(c.auth_id);
  const wasAttempted = (c: CredentialSnap) => evidenceFor(c) !== undefined;

  const covering = snap.credentials.filter((c) => covers(c, t.model));
  // With no attempts, the rejection itself proves every covering credential was cooling.
  const allCooling = failed.length === 0 && isModelCooldown(t.rejection);
  const status = (c: CredentialSnap): Avail => {
    if (allCooling) return 'out';
    const base = availability(c, t.model, snap, failTs);
    const ev = evidenceFor(c);
    if (ev === 'quota') return 'out';
    if (ev === 'other') return base === 'out' ? 'out' : 'unknown';
    return base;
  };
  const coveringStatus = covering.map((c) => ({ c, s: status(c) }));

  // Definite: a covering credential with quota that was never tried.
  if (coveringStatus.some(({ c, s }) => s === 'has' && !wasAttempted(c))) return 'routing';
  // A covering credential with unknown quota makes everything else undecidable.
  if (coveringStatus.some(({ s }) => s === 'unknown')) return 'unknown';

  // Every covering credential is out (or none exist): look for same-family alternatives.
  const family = modelFamily(t.model, covering[0]?.provider);
  const others = snap.credentials
    // Antigravity is never routed or polled, so it often has no reading at all: with none it is
    // no alternative (and must not turn the verdict into 'unknown'); with a passive reading it counts.
    .filter((c) => !(c.provider.toLowerCase() === 'antigravity' && c.quota.length === 0))
    .filter((c) => !covers(c, t.model) && inFamily(c, family))
    .map((c) => alternativeAvailability(c, snap, failTs));
  if (others.includes('has')) return 'model_choice';
  if (others.includes('unknown')) return 'unknown';
  return 'genuine';
}
