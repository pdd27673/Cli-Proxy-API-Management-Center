import { quotaOnlyBlock, resetPassed } from './chains';
import type { CredentialSnap, Db, PriorityChangeLog, Snapshot } from './db';
import type { ProxyApi } from './proxyApi';
import { accountIndex } from './queries';
import { QUOTA_STALE_MS, quotaKind } from './quota';

export type ScheduledProvider = 'claude' | 'codex';
export const SCHEDULED_PROVIDERS: ScheduledProvider[] = ['claude', 'codex'];

export const SCHEDULER_META_KEY = 'scheduler_config';
export const DEFAULT_LOW_QUOTA_THRESHOLD = 0.03;
export const DEFAULT_WEEKLY_GUARD_THRESHOLD = 0.10;
const ACTIVE_RESET_HYSTERESIS_MS = 120_000;
const FRESH_WEEKLY_PACE_RATIO = 1.25;
const WEEKLY_RESET_SOON_MS = 5 * 3_600_000;
const HOUR_MS = 3_600_000;
const WEEK_MS = 7 * 86_400_000;

export interface SchedulerConfig {
  enabled: Record<ScheduledProvider, boolean>;
  lowQuotaThreshold: number;
  weeklyGuardThreshold: number;
}

export interface PartialSchedulerConfig {
  enabled?: Partial<Record<ScheduledProvider, boolean>>;
  lowQuotaThreshold?: number;
  weeklyGuardThreshold?: number;
}

export type SchedulerReason =
  | 'earliest_reset'
  | 'finish_active_window'
  | 'low_quota_preswitch'
  | 'weekly_guard'
  | 'weekly_balance'
  | 'failover_out'
  | 'weekly_guarded_fallback'
  | 'low_quota_fallback'
  | 'ready'
  | 'all_out'
  | 'stale_quota'
  | 'single_account'
  | 'disabled';

type Tier = 0 | 1 | 2 | 3 | 4 | 5;
// 0: active_ticking (healthy, 5h in (low, 1) and resets_at > now) -> earliest 5h reset first
// 1: fresh_ready    (healthy, 5h fresh/untapped)                  -> weekly pace / keep current
// 2: weekly_guarded (healthy 5h, weekly <= guard & not resetting soon)
// 3: low_5h         (0 < 5h <= lowQuotaThreshold)                 -> pre-switch away before 429
// 4: out            (5h/weekly exhausted or credential cooldown/unavailable)
// 5: blocked        (non-quota error: invalid_grant, unauthorized, payment_required, ...)

interface EvaluatedCred {
  c: CredentialSnap;
  tier: Tier;
  fiveKnown: boolean;
  fiveLeft: number | null;
  fiveResetsAt: number | null;
  weeklyLeft: number | null;
  weeklyResetsAt: number | null;
  weeklyPace: number | null;
  recoveryAt: number | null;
  out: boolean;
  nonQuotaBlocked: boolean;
}

export interface PriorityPlanItem {
  auth_id: string;
  auth_index: string;
  old_priority: number;
  new_priority: number;
}

export interface FamilyEvaluation {
  provider: ScheduledProvider;
  skipped: boolean;
  reason: SchedulerReason;
  primary: CredentialSnap | null;
  ordered: CredentialSnap[];
  changes: PriorityPlanItem[];
}

export const DEFAULT_SCHEDULER_CONFIG: SchedulerConfig = {
  enabled: { claude: true, codex: true },
  lowQuotaThreshold: DEFAULT_LOW_QUOTA_THRESHOLD,
  weeklyGuardThreshold: DEFAULT_WEEKLY_GUARD_THRESHOLD,
};

type Cd = CredentialSnap['cooldowns'][number] & { scope?: string };
const credentialWide = (cd: Cd) => {
  const k = (cd.model_key ?? '').trim();
  const s = (cd.scope ?? '').toLowerCase();
  return k === '' || k === '*' || s === 'auth' || s === 'credential';
};

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

export function readSchedulerConfig(db: Db): SchedulerConfig {
  const raw = db.getMeta(SCHEDULER_META_KEY);
  if (!raw) {
    return {
      enabled: { ...DEFAULT_SCHEDULER_CONFIG.enabled },
      lowQuotaThreshold: DEFAULT_SCHEDULER_CONFIG.lowQuotaThreshold,
      weeklyGuardThreshold: DEFAULT_SCHEDULER_CONFIG.weeklyGuardThreshold,
    };
  }
  try {
    const parsed = JSON.parse(raw) as PartialSchedulerConfig | null;
    return {
      enabled: {
        claude: typeof parsed?.enabled?.claude === 'boolean' ? parsed.enabled.claude : DEFAULT_SCHEDULER_CONFIG.enabled.claude,
        codex: typeof parsed?.enabled?.codex === 'boolean' ? parsed.enabled.codex : DEFAULT_SCHEDULER_CONFIG.enabled.codex,
      },
      lowQuotaThreshold:
        typeof parsed?.lowQuotaThreshold === 'number' && Number.isFinite(parsed.lowQuotaThreshold)
          ? clamp(parsed.lowQuotaThreshold, 0, 0.25)
          : DEFAULT_SCHEDULER_CONFIG.lowQuotaThreshold,
      weeklyGuardThreshold:
        typeof parsed?.weeklyGuardThreshold === 'number' && Number.isFinite(parsed.weeklyGuardThreshold)
          ? clamp(parsed.weeklyGuardThreshold, 0, 0.5)
          : DEFAULT_SCHEDULER_CONFIG.weeklyGuardThreshold,
    };
  } catch {
    return {
      enabled: { ...DEFAULT_SCHEDULER_CONFIG.enabled },
      lowQuotaThreshold: DEFAULT_SCHEDULER_CONFIG.lowQuotaThreshold,
      weeklyGuardThreshold: DEFAULT_SCHEDULER_CONFIG.weeklyGuardThreshold,
    };
  }
}

export function writeSchedulerConfig(db: Db, patch: PartialSchedulerConfig): SchedulerConfig {
  const cur = readSchedulerConfig(db);
  const next: SchedulerConfig = {
    enabled: {
      claude: typeof patch.enabled?.claude === 'boolean' ? patch.enabled.claude : cur.enabled.claude,
      codex: typeof patch.enabled?.codex === 'boolean' ? patch.enabled.codex : cur.enabled.codex,
    },
    lowQuotaThreshold:
      typeof patch.lowQuotaThreshold === 'number' && Number.isFinite(patch.lowQuotaThreshold)
        ? clamp(patch.lowQuotaThreshold, 0, 0.25)
        : cur.lowQuotaThreshold,
    weeklyGuardThreshold:
      typeof patch.weeklyGuardThreshold === 'number' && Number.isFinite(patch.weeklyGuardThreshold)
        ? clamp(patch.weeklyGuardThreshold, 0, 0.5)
        : cur.weeklyGuardThreshold,
  };
  db.setMeta(SCHEDULER_META_KEY, JSON.stringify(next));
  return next;
}

function readEffectiveWindow(
  c: CredentialSnap,
  windowName: '5h' | 'weekly',
  now: number
): { known: boolean; left: number | null; resetsAt: number | null; wasReset: boolean } {
  const q = c.quota.find((x) => x.window === windowName);
  if (!q) return { known: false, left: null, resetsAt: null, wasReset: false };
  const resetMs = q.resets_at !== null ? q.resets_at * 1000 : null;
  if (resetMs !== null && resetMs <= now && q.observed_at < resetMs) {
    // Window reset since the last reading: old utilization no longer applies.
    return { known: true, left: 1, resetsAt: null, wasReset: true };
  }
  const fresh = q.observed_at <= now + 60_000 && now - q.observed_at <= QUOTA_STALE_MS;
  if (!fresh || q.left === null) return { known: false, left: null, resetsAt: null, wasReset: false };
  return { known: true, left: q.left, resetsAt: resetMs, wasReset: false };
}

function evaluateCredential(c: CredentialSnap, now: number, config: SchedulerConfig): EvaluatedCred {
  const nonQuotaBlocked = !quotaOnlyBlock(c);
  const five = readEffectiveWindow(c, '5h', now);
  const weekly = readEffectiveWindow(c, 'weekly', now);

  const wideCds = (c.cooldowns as Cd[]).filter((cd) => cd.retry_at > now && credentialWide(cd));
  const fiveExhausted = five.left !== null && five.left <= 0;
  const weeklyExhausted = weekly.left !== null && weekly.left <= 0;
  const staleReset = quotaOnlyBlock(c) && c.quota.some((q) => resetPassed(q, now));
  const out = wideCds.length > 0 || fiveExhausted || weeklyExhausted || (c.unavailable && !staleReset);

  const recoveryEnds: number[] = wideCds.map((cd) => cd.retry_at);
  if (fiveExhausted && five.resetsAt !== null) recoveryEnds.push(five.resetsAt);
  if (weeklyExhausted && weekly.resetsAt !== null) recoveryEnds.push(weekly.resetsAt);
  const recoveryAt = recoveryEnds.length > 0 ? Math.max(...recoveryEnds) : null;

  const weeklyPace =
    weekly.left !== null
      ? weekly.resetsAt !== null && weekly.resetsAt > now
        ? weekly.left / Math.max(HOUR_MS, weekly.resetsAt - now)
        : weekly.left / WEEK_MS
      : null;

  let tier: Tier;
  if (nonQuotaBlocked) {
    tier = 5;
  } else if (out) {
    tier = 4;
  } else if (five.left !== null && five.left <= config.lowQuotaThreshold) {
    tier = 3;
  } else {
    const weeklyResetSoon = weekly.resetsAt !== null && weekly.resetsAt - now <= WEEKLY_RESET_SOON_MS;
    const weeklyGuarded =
      weekly.left !== null && weekly.left <= config.weeklyGuardThreshold && !weeklyResetSoon;
    if (weeklyGuarded) {
      tier = 2;
    } else if (five.left !== null && five.left < 0.999 && five.resetsAt !== null && five.resetsAt > now) {
      tier = 0;
    } else {
      tier = 1;
    }
  }

  return {
    c,
    tier,
    fiveKnown: five.known,
    fiveLeft: five.left,
    fiveResetsAt: five.resetsAt,
    weeklyLeft: weekly.left,
    weeklyResetsAt: weekly.resetsAt,
    weeklyPace,
    recoveryAt,
    out,
    nonQuotaBlocked,
  };
}

function cmpNumAsc(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

function cmpNumDesc(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}

function compareEvaluated(a: EvaluatedCred, b: EvaluatedCred): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  switch (a.tier) {
    case 0: // active_ticking: earliest 5h reset first
      return (
        cmpNumAsc(a.fiveResetsAt, b.fiveResetsAt) ||
        b.c.priority - a.c.priority ||
        a.c.auth_id.localeCompare(b.c.auth_id)
      );
    case 1: // fresh_ready: highest weekly quota per remaining time
      return (
        cmpNumDesc(a.weeklyPace, b.weeklyPace) ||
        b.c.priority - a.c.priority ||
        a.c.auth_id.localeCompare(b.c.auth_id)
      );
    case 2: {
      // weekly_guarded: finish ticking 5h first, else more weekly left
      const aTick = a.fiveLeft !== null && a.fiveLeft < 0.999 && a.fiveResetsAt !== null;
      const bTick = b.fiveLeft !== null && b.fiveLeft < 0.999 && b.fiveResetsAt !== null;
      if (aTick !== bTick) return aTick ? -1 : 1;
      return (
        (aTick ? cmpNumAsc(a.fiveResetsAt, b.fiveResetsAt) : 0) ||
        cmpNumDesc(a.weeklyLeft, b.weeklyLeft) ||
        b.c.priority - a.c.priority ||
        a.c.auth_id.localeCompare(b.c.auth_id)
      );
    }
    case 3: // low_5h: higher 5h left, else earliest reset
      return (
        cmpNumDesc(a.fiveLeft, b.fiveLeft) ||
        cmpNumAsc(a.fiveResetsAt, b.fiveResetsAt) ||
        b.c.priority - a.c.priority ||
        a.c.auth_id.localeCompare(b.c.auth_id)
      );
    case 4: // out: earliest expected recovery
      return (
        cmpNumAsc(a.recoveryAt, b.recoveryAt) ||
        b.c.priority - a.c.priority ||
        a.c.auth_id.localeCompare(b.c.auth_id)
      );
    case 5: // blocked
    default:
      return b.c.priority - a.c.priority || a.c.auth_id.localeCompare(b.c.auth_id);
  }
}

function classifyReason(
  winner: EvaluatedCred,
  currentPrimary: EvaluatedCred | null,
  ordered: EvaluatedCred[]
): SchedulerReason {
  const displaced = currentPrimary !== null && currentPrimary.c.auth_id !== winner.c.auth_id;
  if (winner.tier >= 4) return 'all_out';
  if (displaced && currentPrimary) {
    if (currentPrimary.tier === 3) return 'low_quota_preswitch';
    if (currentPrimary.tier === 2) return 'weekly_guard';
    if (currentPrimary.tier >= 4) return 'failover_out';
  }
  if (winner.tier === 0) {
    const othersTicking = ordered.some((x) => x !== winner && x.tier === 0);
    return othersTicking ? 'earliest_reset' : 'finish_active_window';
  }
  if (winner.tier === 1) return displaced ? 'weekly_balance' : 'ready';
  if (winner.tier === 2) return 'weekly_guarded_fallback';
  return 'low_quota_fallback';
}

/**
 * Pure priority evaluation for a single provider family ('claude' or 'codex').
 * Never considers antigravity, API-key, runtime-only or disabled credentials.
 */
export function evaluateFamily(
  provider: ScheduledProvider,
  creds: CredentialSnap[],
  now: number,
  config: SchedulerConfig
): FamilyEvaluation {
  const eligible = creds.filter(
    (c) =>
      quotaKind(c.provider, c) === provider &&
      !c.disabled &&
      c.status.toLowerCase() !== 'disabled' &&
      Boolean(c.auth_id)
  );
  const byCurrentPriority = [...eligible].sort(
    (a, b) => b.priority - a.priority || a.auth_id.localeCompare(b.auth_id)
  );

  if (!config.enabled[provider]) {
    return {
      provider,
      skipped: true,
      reason: 'disabled',
      primary: byCurrentPriority[0] ?? null,
      ordered: byCurrentPriority,
      changes: [],
    };
  }
  if (eligible.length < 2) {
    return {
      provider,
      skipped: true,
      reason: 'single_account',
      primary: byCurrentPriority[0] ?? null,
      ordered: byCurrentPriority,
      changes: [],
    };
  }

  const evaluated = eligible.map((c) => evaluateCredential(c, now, config));
  // Safety: never reorder when a live candidate has missing/stale 5h quota (e.g. startup or usage API outage).
  if (evaluated.some((e) => !e.nonQuotaBlocked && !e.out && !e.fiveKnown)) {
    return {
      provider,
      skipped: true,
      reason: 'stale_quota',
      primary: byCurrentPriority[0] ?? null,
      ordered: byCurrentPriority,
      changes: [],
    };
  }

  // Identify the current clear primary (strictly highest priority, if unique).
  const hasUniquePrimary =
    byCurrentPriority.length >= 2 && byCurrentPriority[0]!.priority > byCurrentPriority[1]!.priority;
  const currentPrimary = hasUniquePrimary
    ? evaluated.find((e) => e.c.auth_id === byCurrentPriority[0]!.auth_id) ?? null
    : null;

  const sorted = [...evaluated].sort(compareEvaluated);

  // Hysteresis: keep current primary when it is in the same winning tier and nearly tied,
  // avoiding clock-jitter or minor-pace flip-flops that would bust prompt caches.
  if (currentPrimary && sorted[0] && currentPrimary.c.auth_id !== sorted[0].c.auth_id) {
    const winner = sorted[0];
    let keepCurrent = false;
    if (winner.tier === 0 && currentPrimary.tier === 0) {
      if (
        winner.fiveResetsAt !== null &&
        currentPrimary.fiveResetsAt !== null &&
        Math.abs(currentPrimary.fiveResetsAt - winner.fiveResetsAt) <= ACTIVE_RESET_HYSTERESIS_MS
      ) {
        keepCurrent = true;
      }
    } else if (winner.tier === 1 && currentPrimary.tier === 1) {
      if (
        winner.weeklyPace === null ||
        (currentPrimary.weeklyPace !== null && winner.weeklyPace <= currentPrimary.weeklyPace * FRESH_WEEKLY_PACE_RATIO)
      ) {
        keepCurrent = true;
      }
    }
    if (keepCurrent) {
      const idx = sorted.indexOf(currentPrimary);
      if (idx > 0) {
        sorted.splice(idx, 1);
        sorted.unshift(currentPrimary);
      }
    }
  }

  const winner = sorted[0]!;
  const reason = classifyReason(winner, currentPrimary, sorted);
  const ordered = sorted.map((e) => e.c);

  // If the existing priorities are already strictly decreasing in the exact target order,
  // make zero PATCH calls.
  const alreadyOrdered = ordered.every((c, i) => i === 0 || ordered[i - 1]!.priority > c.priority);
  const changes: PriorityPlanItem[] = [];
  if (!alreadyOrdered) {
    const n = ordered.length;
    for (let i = 0; i < n; i++) {
      const c = ordered[i]!;
      const target = (n - 1 - i) * 10;
      if (c.priority !== target) {
        changes.push({
          auth_id: c.auth_id,
          auth_index: c.auth_index,
          old_priority: c.priority,
          new_priority: target,
        });
      }
    }
    // Apply promotions first so the winning credential is lifted before the previous primary drops.
    changes.sort((a, b) => b.new_priority - a.new_priority);
  }

  return { provider, skipped: false, reason, primary: winner.c, ordered, changes };
}

export interface SchedulerRunResult {
  evaluations: Record<ScheduledProvider, FamilyEvaluation>;
  applied: PriorityChangeLog[];
}

/**
 * Evaluates Claude and Codex OAuth credential priorities and patches the proxy live via
 * PATCH /v8/management/credentials/fields when the optimal order changes.
 * Mutates `snap.credentials[*].priority` for applied changes so the stored snapshot matches immediately.
 */
export async function maybeSchedulePriorities(
  api: ProxyApi,
  db: Db,
  snap: Snapshot,
  config: SchedulerConfig = readSchedulerConfig(db)
): Promise<SchedulerRunResult> {
  const evaluations = {} as Record<ScheduledProvider, FamilyEvaluation>;
  const applied: PriorityChangeLog[] = [];

  for (const provider of SCHEDULED_PROVIDERS) {
    const ev = evaluateFamily(provider, snap.credentials, snap.ts, config);
    evaluations[provider] = ev;
    if (ev.skipped || ev.changes.length === 0) continue;

    for (const ch of ev.changes) {
      try {
        await api.patch('/credentials/fields', { name: ch.auth_id, priority: ch.new_priority });
      } catch {
        continue;
      }
      const cred = snap.credentials.find((c) => c.auth_id === ch.auth_id);
      if (cred) cred.priority = ch.new_priority;
      const log: PriorityChangeLog = {
        ts: snap.ts,
        family: provider,
        auth_id: ch.auth_id,
        old_priority: ch.old_priority,
        new_priority: ch.new_priority,
        reason: ev.reason,
      };
      db.logPriorityChange(log);
      applied.push(log);
    }
  }

  return { evaluations, applied };
}

/** Privacy-safe status payload for GET/PUT /collector/v1/scheduler (never exposes raw ids/emails). */
export function buildSchedulerStatus(db: Db, snap: Snapshot | null, now: number) {
  const config = readSchedulerConfig(db);
  const accounts = accountIndex(snap);
  const decisions: Record<
    ScheduledProvider,
    { enabled: boolean; primary: string | null; reason: SchedulerReason; evaluated_at: number | null }
  > = {
    claude: { enabled: config.enabled.claude, primary: null, reason: config.enabled.claude ? 'stale_quota' : 'disabled', evaluated_at: null },
    codex: { enabled: config.enabled.codex, primary: null, reason: config.enabled.codex ? 'stale_quota' : 'disabled', evaluated_at: null },
  };

  if (snap) {
    for (const provider of SCHEDULED_PROVIDERS) {
      const ev = evaluateFamily(provider, snap.credentials, now, config);
      decisions[provider] = {
        enabled: config.enabled[provider],
        primary: ev.primary
          ? accounts.of({ auth_id: ev.primary.auth_id, auth_index: ev.primary.auth_index, provider: ev.primary.provider }).label
          : null,
        reason: ev.reason,
        evaluated_at: snap.ts,
      };
    }
  }

  const recent_changes = db.priorityChanges(30).map((r) => {
    const acct = accounts.of({ auth_id: r.auth_id, provider: r.family });
    return {
      ts: r.ts,
      family: r.family,
      account: acct.label,
      account_key: acct.key,
      old_priority: r.old_priority,
      new_priority: r.new_priority,
      reason: r.reason,
    };
  });

  return {
    config: {
      enabled: config.enabled,
      low_quota_threshold: config.lowQuotaThreshold,
      weekly_guard_threshold: config.weeklyGuardThreshold,
    },
    decisions,
    recent_changes,
  };
}
