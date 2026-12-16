import type { CredentialSnap } from './db';
import type { ProxyApi } from './proxyApi';

export const SNAPSHOT_INTERVAL_MS = 60_000;
export const QUOTA_POLL_INTERVAL_MS = 300_000;
export const QUOTA_REPOLL_MIN_GAP_MS = 60_000;
export const QUOTA_LOW_REPOLL_GAP_MS = 90_000;
export const QUOTA_LOW_WATCH_THRESHOLD = 0.15;
export const QUOTA_RETRY_AFTER_FAILURE_MS = 300_000;
export const QUOTA_STALE_MS = 10 * 60_000;

export type QuotaCache = Map<string /* auth_index */, CredentialSnap['quota']>;

// Mirrors the panel's upstream requests (src/utils/quota/constants.ts); not imported.
const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const CLAUDE_HEADERS = {
  'User-Agent': 'claude-cli/2.1.280 (external, cli)',
  Authorization: 'Bearer $TOKEN$',
  'Content-Type': 'application/json',
  'anthropic-beta': 'oauth-2025-04-20',
  Accept: 'application/json',
};
const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const CODEX_HEADERS = {
  Authorization: 'Bearer $TOKEN$',
  'Content-Type': 'application/json',
  'User-Agent': 'codex-tui/0.149.1 (Mac OS 26.5.2; arm64) iTerm.app/3.6.11 (codex-tui; 0.149.1)',
};

const accountIdsByCache = new WeakMap<QuotaCache, Map<string, string>>();

/** auth_index -> non-secret ChatGPT account id, carried per QuotaCache instance (filled by takeSnapshot). */
export function accountIdsFor(cache: QuotaCache): Map<string, string> {
  let m = accountIdsByCache.get(cache);
  if (!m) accountIdsByCache.set(cache, (m = new Map()));
  return m;
}

const attemptsByCache = new WeakMap<QuotaCache, Map<string, number>>();

/** auth_index -> time of the last quota poll attempt (success or failure). */
export function attemptsFor(cache: QuotaCache): Map<string, number> {
  let m = attemptsByCache.get(cache);
  if (!m) attemptsByCache.set(cache, (m = new Map()));
  return m;
}

export type QuotaKind = 'claude' | 'codex' | null;

/**
 * Only OAuth Claude/Codex accounts are ever polled (or reset). Antigravity, unknown providers,
 * and API-key / runtime-only / config credentials never are.
 */
export function quotaKind(
  provider: string,
  c?: { account_type?: string; runtime_only?: boolean }
): QuotaKind {
  const type = (c?.account_type ?? '').toLowerCase();
  if (type === 'api_key' || c?.runtime_only === true) return null;
  const p = (provider ?? '').toLowerCase();
  if (p === 'claude' || p === 'anthropic') return 'claude';
  if (p === 'codex') return 'codex';
  if (p === 'openai' && type === 'oauth') return 'codex'; // only an explicit OAuth account
  return null;
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
};
const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
const leftFromUsed = (used: number | null) => (used === null ? null : clamp01(1 - used / 100));

/** Epoch seconds from ISO string / epoch s / epoch ms. */
function toEpochSeconds(v: unknown): number | null {
  if (typeof v === 'string' && Number.isNaN(Number(v))) {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : Math.floor(t / 1000);
  }
  const n = num(v);
  if (n === null) return null;
  return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
}

type Quota = CredentialSnap['quota'];

/** 'opus' for 'weekly:opus'; null for the shared windows ('5h', 'weekly'). */
export const modelWindowToken = (window: string): string | null =>
  window.startsWith('weekly:') ? window.slice('weekly:'.length) : null;

/** Whether a quota window constrains `model` (null = credential-level view: shared windows only). */
export const windowAppliesTo = (window: string, model: string | null): boolean => {
  const t = modelWindowToken(window);
  return t === null || (model !== null && model.toLowerCase().includes(t));
};

export function parseClaudeUsage(body: unknown, now: number): Quota {
  if (!isRec(body)) return [];
  const out: Quota = [];
  // Per-model weekly windows: keyed 'weekly:<token>' where token is matched against model ids.
  const windows = [
    ['five_hour', '5h'],
    ['seven_day', 'weekly'],
    ['seven_day_opus', 'weekly:opus'],
    ['seven_day_sonnet', 'weekly:sonnet'],
    ['seven_day_fable', 'weekly:fable'],
    ['iguana_necktie', 'weekly:fable'], // the proxy's/panel's key for the Fable window
  ] as const;
  const seen = new Set<string>();
  for (const [key, window] of windows) {
    const w = body[key];
    if (!isRec(w) || !('utilization' in w) || seen.has(window)) continue;
    seen.add(window);
    out.push({
      window,
      left: leftFromUsed(num(w.utilization)),
      resets_at: toEpochSeconds(w.resets_at),
      observed_at: now,
    });
  }
  return out;
}

export function parseCodexUsage(body: unknown, now: number): Quota {
  if (!isRec(body)) return [];
  const rl = (body.rate_limit ?? body.rateLimit) as unknown;
  if (!isRec(rl)) return [];
  const prim = rl.primary_window ?? rl.primaryWindow;
  const sec = rl.secondary_window ?? rl.secondaryWindow;
  const secs = (w: unknown) => (isRec(w) ? num(w.limit_window_seconds ?? w.limitWindowSeconds) : null);
  let five: unknown = null;
  let weekly: unknown = null;
  for (const w of [prim, sec]) {
    if (!isRec(w)) continue;
    const s = secs(w);
    if (s === 18000 && !five) five = w;
    else if (s !== null && s >= 604800 && !weekly) weekly = w;
  }
  if (!five && isRec(prim) && prim !== weekly) five = prim;
  if (!weekly && isRec(sec) && sec !== five) weekly = sec;
  const limitHit = rl.limit_reached === true || rl.limitReached === true || rl.allowed === false;
  const build = (window: string, w: unknown): Quota[number] | null => {
    if (!isRec(w)) return null;
    let used = num(w.used_percent ?? w.usedPercent);
    if (used === null && limitHit) used = 100;
    const resetAt = toEpochSeconds(w.reset_at ?? w.resetAt);
    const after = num(w.reset_after_seconds ?? w.resetAfterSeconds);
    return {
      window,
      left: leftFromUsed(used),
      resets_at: resetAt ?? (after !== null ? Math.floor(now / 1000 + after) : null),
      observed_at: now,
    };
  };
  return [build('5h', five), build('weekly', weekly)].filter((x): x is Quota[number] => x !== null);
}

interface ApiCallResponse {
  status_code?: number;
  body?: unknown;
}

function parseBody(body: unknown): unknown {
  if (typeof body !== 'string') return body;
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/**
 * Polls Claude/Codex usage through the proxy's api-call. Never touches antigravity.
 * On failure the previous cache entry is kept (staleness handles expiry).
 */
export async function pollQuota(
  api: ProxyApi,
  creds: CredentialSnap[],
  cache: QuotaCache,
  now: () => number = Date.now
): Promise<void> {
  for (const c of creds) {
    const kind = quotaKind(c.provider, c);
    if (!kind) continue;
    attemptsFor(cache).set(c.auth_index, now());
    try {
      let req: Record<string, unknown>;
      if (kind === 'claude') {
        req = { authIndex: c.auth_index, method: 'GET', url: CLAUDE_USAGE_URL, header: CLAUDE_HEADERS };
      } else {
        const header: Record<string, string> = { ...CODEX_HEADERS };
        const acct = accountIdsFor(cache).get(c.auth_index);
        if (acct) header['Chatgpt-Account-Id'] = acct;
        req = { authIndex: c.auth_index, method: 'GET', url: CODEX_USAGE_URL, header };
      }
      const res = await api.post<ApiCallResponse>('/requests/api-call', req);
      const status = Number(res?.status_code ?? 0);
      if (status < 200 || status >= 300) continue;
      const body = parseBody(res.body);
      const t = now();
      const q = kind === 'claude' ? parseClaudeUsage(body, t) : parseCodexUsage(body, t);
      if (q.length > 0) {
        cache.set(c.auth_index, q);
        c.quota = q;
      }
    } catch {
      // keep previous cache entry
    }
  }
}

/** Drops cache state for credentials that are no longer Claude/Codex credentials in the snapshot. */
export function pruneQuotaCache(cache: QuotaCache, creds: CredentialSnap[]): void {
  const keep = new Set(creds.filter((c) => quotaKind(c.provider, c)).map((c) => c.auth_index));
  const attempts = attemptsFor(cache);
  for (const k of [...cache.keys()]) if (!keep.has(k)) cache.delete(k);
  for (const k of [...attempts.keys()]) if (!keep.has(k)) attempts.delete(k);
}

/**
 * True when a cached Claude/Codex window has passed its resets_at since it was read, so the
 * reading is out of date. Globally rate limited to once a minute. An entry whose reset passed
 * before its last attempt (that attempt failed or parsed empty) is retried at most every 300s.
 * The cache only ever holds polled (never antigravity) credentials.
 */
export function quotaRepollDue(cache: QuotaCache, now: number, lastPollAt: number): boolean {
  if (now - lastPollAt < QUOTA_REPOLL_MIN_GAP_MS) return false;
  const attempts = attemptsFor(cache);
  for (const [idx, quota] of cache) {
    const lastAttempt = attempts.get(idx) ?? 0;
    for (const q of quota) {
      if (q.resets_at === null) continue;
      const at = q.resets_at * 1000;
      if (at > now || q.observed_at >= at) continue;
      if (lastAttempt < at || now - lastAttempt >= QUOTA_RETRY_AFTER_FAILURE_MS) return true;
    }
  }
  return false;
}

/**
 * True when any polled Claude/Codex credential is approaching its 5h limit (0 < left <= 15%),
 * so we poll slightly faster (every 90s instead of 5 min) to catch the low-quota pre-switch
 * threshold before a 429 hits. Respects failure backoff (300s).
 */
export function quotaLowRepollDue(cache: QuotaCache, now: number, lastPollAt: number): boolean {
  if (now - lastPollAt < QUOTA_LOW_REPOLL_GAP_MS) return false;
  const attempts = attemptsFor(cache);
  for (const [idx, quota] of cache) {
    const five = quota.find((q) => q.window === '5h');
    if (!five || five.left === null || five.left <= 0 || five.left > QUOTA_LOW_WATCH_THRESHOLD) continue;
    if (five.resets_at !== null && five.resets_at * 1000 <= now) continue;
    const lastAttempt = attempts.get(idx) ?? 0;
    // If the previous attempt failed (attempt newer than observation), back off for 300s.
    if (lastAttempt > five.observed_at && now - lastAttempt < QUOTA_RETRY_AFTER_FAILURE_MS) continue;
    if (now - five.observed_at >= QUOTA_LOW_REPOLL_GAP_MS) return true;
  }
  return false;
}
