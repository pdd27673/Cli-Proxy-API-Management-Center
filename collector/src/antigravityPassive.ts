import type { CredentialSnap, Db } from './db';
import type { ProxyApi } from './proxyApi';
import { parseRetryAt } from './snapshots';

export const ANTIGRAVITY_PASSIVE_META_KEY = 'antigravity_passive_quota';
const ANTIGRAVITY_NOTE = 'Gemini via T3 · not routed';

const ANTIGRAVITY_QUOTA_URLS = [
  'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
  'https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:retrieveUserQuotaSummary',
  'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
];

const ANTIGRAVITY_REQUEST_HEADERS = {
  Authorization: 'Bearer $TOKEN$',
  'Content-Type': 'application/json',
  'User-Agent': 'antigravity/hub/2.23.0 darwin/arm64',
};

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

function normalizeWindow(raw: string): string {
  const w = raw.trim().toLowerCase();
  if (w === '5h' || w === 'five-hour' || w === 'five_hour') return '5h';
  if (w === 'weekly' || w === 'week') return 'weekly';
  return w || 'quota';
}

function windowOrder(window: string): number {
  if (window === '5h') return 0;
  if (window === 'weekly') return 1;
  return 2;
}

function parseJson(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** True only for forwarded management api-call requests targeting Antigravity's quota summary endpoint. */
export function isAntigravityQuotaApiCall(pathname: string, reqBodyText: string): boolean {
  if (pathname !== '/v8/management/requests/api-call' && pathname !== '/v0/management/api-call') {
    return false;
  }
  const parsed = parseJson(reqBodyText);
  if (!isRec(parsed)) return false;
  const url = str(parsed.url);
  return url.includes('retrieveUserQuotaSummary');
}

/**
 * Passively extracts group/window quota readings from a forwarded api-call response for
 * Antigravity's `retrieveUserQuotaSummary`. Keeps only non-secret group name, window, fraction,
 * reset epoch seconds, and observation time.
 */
export function parseAntigravityQuotaSummary(
  apiCallResponse: unknown,
  observedAt: number
): CredentialSnap['quota'] {
  if (!isRec(apiCallResponse)) return [];
  const status = Number(apiCallResponse.status_code ?? apiCallResponse.statusCode ?? 0);
  if (status < 200 || status >= 300) return [];
  const payload = parseJson(apiCallResponse.body ?? apiCallResponse.bodyText);
  if (!isRec(payload)) return [];
  const rawGroups = Array.isArray(payload.groups)
    ? payload.groups
    : isRec(payload.quotaSummary) && Array.isArray(payload.quotaSummary.groups)
      ? payload.quotaSummary.groups
      : isRec(payload.quota_summary) && Array.isArray(payload.quota_summary.groups)
        ? payload.quota_summary.groups
        : null;
  if (!rawGroups) return [];

  const out: CredentialSnap['quota'] = [];
  for (const g of rawGroups) {
    if (!isRec(g) || !Array.isArray(g.buckets)) continue;
    const group = str(g.displayName ?? g.display_name).slice(0, 80);
    for (const b of g.buckets) {
      if (!isRec(b)) continue;
      const rawFrac = b.remainingFraction ?? b.remaining_fraction;
      if (rawFrac === null || rawFrac === undefined || rawFrac === '') continue;
      const frac = Number(rawFrac);
      if (!Number.isFinite(frac)) continue;
      const window = normalizeWindow(str(b.window) || str(b.displayName ?? b.display_name));
      const resetMs = parseRetryAt(b.resetTime ?? b.reset_time);
      out.push({
        window,
        left: clamp01(frac),
        resets_at: resetMs === null ? null : Math.floor(resetMs / 1000),
        observed_at: observedAt,
        ...(group ? { group } : {}),
      });
    }
  }
  return out;
}

export function readAntigravityPassiveQuota(db: Db): CredentialSnap['quota'] {
  const raw = db.getMeta(ANTIGRAVITY_PASSIVE_META_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is CredentialSnap['quota'][number] =>
        isRec(x) &&
        typeof x.window === 'string' &&
        (typeof x.left === 'number' || x.left === null) &&
        (typeof x.resets_at === 'number' || x.resets_at === null) &&
        typeof x.observed_at === 'number'
    );
  } catch {
    return [];
  }
}

/** Merges readings by (group, window), keeping the newest observation for each slot. */
export function mergeAntigravityQuota(
  existing: CredentialSnap['quota'],
  incoming: CredentialSnap['quota']
): CredentialSnap['quota'] {
  const bySlot = new Map<string, CredentialSnap['quota'][number]>();
  for (const item of [...existing, ...incoming]) {
    const key = `${item.group ?? ''}\0${item.window}`;
    const prev = bySlot.get(key);
    if (!prev || item.observed_at >= prev.observed_at) {
      bySlot.set(key, item);
    }
  }
  return [...bySlot.values()].sort(
    (a, b) =>
      (a.group ?? '').localeCompare(b.group ?? '') ||
      windowOrder(a.window) - windowOrder(b.window) ||
      a.window.localeCompare(b.window)
  );
}

export function recordAntigravityPassiveQuota(
  db: Db,
  incoming: CredentialSnap['quota']
): CredentialSnap['quota'] {
  if (incoming.length === 0) return readAntigravityPassiveQuota(db);
  const merged = mergeAntigravityQuota(readAntigravityPassiveQuota(db), incoming);
  db.setMeta(ANTIGRAVITY_PASSIVE_META_KEY, JSON.stringify(merged));
  return merged;
}

function resolveProjectId(f: Rec): string {
  const objs = [f, isRec(f.metadata) ? f.metadata : null, isRec(f.attributes) ? f.attributes : null];
  for (const o of objs) {
    if (!o) continue;
    const pid = str(o.project_id ?? o.projectId ?? o.gemini_virtual_project);
    if (pid) return pid;
  }
  return '';
}

/**
 * Manual-only Antigravity quota fetch, invoked exclusively on explicit user click
 * (`POST /collector/v1/antigravity/refresh`). Never called by background timers or on load.
 */
export async function refreshAntigravityQuota(
  api: ProxyApi,
  db: Db,
  now: () => number = Date.now
): Promise<{
  quota: { window: string; left: number | null; resetsAt: number | null; observedAt: number; group?: string }[];
  observedAt: number | null;
  note: typeof ANTIGRAVITY_NOTE;
}> {
  const list = await api.get<{ files?: unknown[] }>('/credentials');
  const agFile = (Array.isArray(list?.files) ? list.files : []).find(
    (f): f is Rec =>
      isRec(f) &&
      str(f.provider).toLowerCase() === 'antigravity' &&
      f.disabled !== true &&
      str(f.auth_index) !== ''
  );
  if (!agFile) throw new Error('no active antigravity credential');

  const authIndex = str(agFile.auth_index);
  const projectId = resolveProjectId(agFile);
  if (!projectId) throw new Error('antigravity project_id missing');

  const data = JSON.stringify({ project: projectId });
  let collected: CredentialSnap['quota'] = [];
  for (const url of ANTIGRAVITY_QUOTA_URLS) {
    try {
      const res = await api.post<unknown>('/requests/api-call', {
        authIndex,
        method: 'POST',
        url,
        header: ANTIGRAVITY_REQUEST_HEADERS,
        data,
      });
      const parsed = parseAntigravityQuotaSummary(res, now());
      if (parsed.length === 0) continue;
      collected = mergeAntigravityQuota(collected, parsed);
      const hasGemini = collected.some((q) => (q.group ?? '').toLowerCase().includes('gemini'));
      if (hasGemini) break;
    } catch {
      continue;
    }
  }
  if (collected.length === 0) throw new Error('antigravity quota unavailable');

  const merged = recordAntigravityPassiveQuota(db, collected);
  const quota = merged.map((q) => ({
    window: q.window,
    left: q.left,
    resetsAt: q.resets_at === null ? null : q.resets_at * 1000,
    observedAt: q.observed_at,
    ...(q.group ? { group: q.group } : {}),
  }));
  return {
    quota,
    observedAt: quota.length ? Math.max(...quota.map((q) => q.observedAt)) : null,
    note: ANTIGRAVITY_NOTE,
  };
}
