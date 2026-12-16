import { mergeAntigravityQuota, readAntigravityPassiveQuota } from './antigravityPassive';
import type { CredentialSnap, Db, Snapshot } from './db';
import { accountLabel, modelFamily } from './derive';
import { windowAppliesTo } from './quota';

export type LaneFamily = 'claude' | 'gpt';
const FAMILIES: LaneFamily[] = ['claude', 'gpt'];
const DEFAULT_MODEL: Record<LaneFamily, string> = { claude: 'claude-opus-5-5', gpt: 'gpt-6.3-astra' };
const DAY_MS = 86_400_000;
const FORECAST_WINDOW_MS = 30 * 60_000;
const FORECAST_STEP_MS = 5 * 60_000;
const ANTIGRAVITY_NOTE = 'Gemini via T3 · not routed';

export interface QuotaOut {
  window: string;
  left: number | null;
  /** epoch ms */
  resetsAt: number | null;
  observedAt: number;
  group?: string;
}

export interface Node {
  label: string;
  priority: number;
  state: 'serving' | 'next' | 'out' | 'standby';
  outUntil: number | null;
  quota: QuotaOut[];
}

export interface Lane {
  family: LaneFamily;
  model: string;
  nodes: Node[];
  endsWith: 429;
  narrower: { model: string; accounts: string[] }[];
  allOut: boolean;
  earliestReset: { at: number; account: string } | null;
  warning: { accountsLeft: number; minutesAtPace: number | null } | null;
}

export interface Chains {
  families: Lane[];
  antigravity: { quota: QuotaOut[]; observedAt: number | null; note: typeof ANTIGRAVITY_NOTE };
}

/** An exhausted window whose reset time has passed: its reading is out of date, not "0 left". */
export const resetPassed = (q: CredentialSnap['quota'][number], now: number) =>
  q.left !== null && q.left <= 0 && q.resets_at !== null && q.resets_at * 1000 <= now;

/** Backend StatusMessage codes that are not quota-related (CLIProxyAPI sdk/cliproxy/auth). */
const NON_QUOTA_CODES = new Set([
  'account_on_hold', 'invalid_grant', 'not_found', 'payment_required', 'tos_violation',
  'unauthorized', 'disabled', 'mutated', 'requires_sign_in',
]);

/** True when the only reason the proxy holds this credential is quota (so a reset can lift it). */
export function quotaOnlyBlock(c: CredentialSnap): boolean {
  const status = (c.status ?? '').toLowerCase();
  if (c.disabled || status === 'disabled') return false;
  if (NON_QUOTA_CODES.has((c.status_message ?? '').toLowerCase())) return false;
  const quotaBlocked = c.quota_blocked === true || c.recovery_stage === 'quota_blocked';
  return status === 'active' || quotaBlocked;
}

const quotaOut = (c: CredentialSnap, now: number): QuotaOut[] =>
  c.quota.map((q) => ({
    window: q.window,
    left: resetPassed(q, now) ? null : q.left,
    // Snapshot resets_at is epoch seconds.
    resetsAt: q.resets_at === null ? null : q.resets_at * 1000,
    observedAt: q.observed_at,
    ...(q.group ? { group: q.group } : {}),
  }));

type Cd = CredentialSnap['cooldowns'][number] & { scope?: string };
const wide = (cd: Cd) => {
  const k = (cd.model_key ?? '').trim();
  const s = (cd.scope ?? '').toLowerCase();
  return k === '' || k === '*' || s === 'auth' || s === 'credential';
};

/** Why a credential cannot serve `model` now; outUntil is when it should come back (null if unknown). */
function outState(c: CredentialSnap, model: string, now: number): { out: boolean; until: number | null; resets: number[] } {
  const cds = (c.cooldowns as Cd[]).filter((cd) => cd.retry_at > now && (wide(cd) || cd.model_key === model));
  const exhausted = quotaOut(c, now).filter((q) => windowAppliesTo(q.window, model) && q.left !== null && q.left <= 0);
  const resets = exhausted.map((q) => q.resetsAt).filter((x): x is number => x !== null);
  // `unavailable` is the proxy's flag; it lags a quota reset. Override it only when quota is the
  // sole block (quotaOnlyBlock) and an exhausted window has since reset.
  const staleReset = quotaOnlyBlock(c) && c.quota.some((q) => resetPassed(q, now));
  const out = cds.length > 0 || exhausted.length > 0 || (c.unavailable && !staleReset);
  let until: number | null = null;
  const ends = [...cds.map((cd) => cd.retry_at), ...resets];
  if (ends.length) until = Math.max(...ends);
  return { out, until, resets };
}

function pickModel(
  modelCounts: { model: string; provider: string | null; n: number }[],
  family: LaneFamily
): string {
  const counts = new Map<string, number>();
  for (const row of modelCounts) {
    if (modelFamily(row.model, row.provider ?? undefined) !== family) continue;
    counts.set(row.model, (counts.get(row.model) ?? 0) + row.n);
  }
  let best = DEFAULT_MODEL[family];
  let n = 0;
  for (const [m, k] of counts) if (k > n || (k === n && m < best)) [best, n] = [m, k];
  return best;
}

function requestedModels(
  modelCounts: { model: string; provider: string | null; n: number }[],
  rejections: { model: string | null }[],
  family: LaneFamily
): string[] {
  const s = new Set<string>();
  for (const row of modelCounts) {
    if (modelFamily(row.model, row.provider ?? undefined) === family) s.add(row.model);
  }
  for (const r of rejections) {
    if (r.model && modelFamily(r.model) === family) s.add(r.model);
  }
  return [...s].sort();
}

/** Minutes until the account's 5h window hits 0 at its recent burn rate; null with <3 points or no burn. */
function minutesAtPace(snap: Snapshot, db: Db, now: number, authIndex: string): number | null {
  const pts = new Map<number, number>();
  const read = (s: Snapshot | null) => {
    const left = s?.credentials.find((c) => c.auth_index === authIndex)?.quota.find((q) => q.window === '5h')?.left;
    if (s && typeof left === 'number' && s.ts >= now - FORECAST_WINDOW_MS && s.ts <= now) pts.set(s.ts, left);
  };
  for (let t = now - FORECAST_WINDOW_MS; t <= now; t += FORECAST_STEP_MS) read(db.latestSnapshotAt(t));
  read(snap);
  if (pts.size < 3) return null;
  const sorted = [...pts.entries()].sort((a, b) => a[0] - b[0]);
  const [t0, l0] = sorted[0]!;
  const [t1, l1] = sorted[sorted.length - 1]!;
  const rate = (l0 - l1) / ((t1 - t0) / 60_000);
  if (!(rate > 0)) return null;
  return l1 / rate;
}

export function chains(snap: Snapshot, db: Db, now: number): Chains {
  const routed = snap.credentials.filter((c) => c.provider.toLowerCase() !== 'antigravity');
  const modelCounts = db.modelCountsBetween(now - DAY_MS, now + 1);
  const recentRejections = db.rejectionsBetween(now - DAY_MS, now + 1);
  const families = FAMILIES.map((family): Lane => {
    const model = pickModel(modelCounts, family);
    const covering = routed
      .filter((c) => c.models.includes(model))
      .sort((a, b) => b.priority - a.priority || a.label.localeCompare(b.label));
    const states = covering.map((c) => ({ c, ...outState(c, model, now) }));
    let live = 0;
    const nodes: Node[] = states.map(({ c, out, until }) => {
      let state: Node['state'];
      if (out) state = 'out';
      else state = live === 0 ? 'serving' : live === 1 ? 'next' : 'standby';
      if (!out) live += 1;
      return { label: accountLabel({ provider: c.provider, label: c.label }), priority: c.priority, state, outUntil: out ? until : null, quota: quotaOut(c, now) };
    });
    const allOut = nodes.length > 0 && live === 0;

    let earliestReset: Lane['earliestReset'] = null;
    if (allOut) {
      for (const [i, s] of states.entries()) {
        // The account's actual back-time, not its individual windows: a 5h reset does not bring an
        // account back while its weekly window is still out.
        const at = s.until;
        if (at !== null && (!earliestReset || at < earliestReset.at)) earliestReset = { at, account: nodes[i]!.label };
      }
    }

    const narrower = requestedModels(modelCounts, recentRejections, family)
      .filter((m) => m !== model)
      .map((m) => ({ model: m, accounts: snap.credentials.filter((c) => c.models.includes(m)).map((c) => accountLabel({ provider: c.provider, label: c.label })) }))
      .filter((n) => n.accounts.length < covering.length);

    let warning: Lane['warning'] = null;
    if (nodes.length > 0 && live <= 1) {
      const serving = states.find((s) => !s.out);
      warning = { accountsLeft: live, minutesAtPace: serving ? minutesAtPace(snap, db, now, serving.c.auth_index) : null };
    }
    return { family, model, nodes, endsWith: 429, narrower, allOut, earliestReset, warning };
  });

  const ag = snap.credentials.filter((c) => c.provider.toLowerCase() === 'antigravity');
  const fromSnap = ag.flatMap((c) => c.quota);
  const fromPassive = readAntigravityPassiveQuota(db);
  const mergedAg = mergeAntigravityQuota(fromPassive, fromSnap);
  const quota: QuotaOut[] = mergedAg.map((q) => ({
    window: q.window,
    left: resetPassed(q, now) ? null : q.left,
    resetsAt: q.resets_at === null ? null : q.resets_at * 1000,
    observedAt: q.observed_at,
    ...(q.group ? { group: q.group } : {}),
  }));
  return {
    families,
    antigravity: { quota, observedAt: quota.length ? Math.max(...quota.map((q) => q.observedAt)) : null, note: ANTIGRAVITY_NOTE },
  };
}
