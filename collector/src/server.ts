import { existsSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import {
  isAntigravityQuotaApiCall,
  parseAntigravityQuotaSummary,
  recordAntigravityPassiveQuota,
} from './antigravityPassive';
import { chains, type Chains } from './chains';
import { countBypassingThreads, listBypassingThreads, switchThreadsToProxy } from './codexThreads';
import type { Db, Price } from './db';
import type { IngestState } from './ingest';
import {
  buildSchedulerStatus,
  writeSchedulerConfig,
  type PartialSchedulerConfig,
} from './priorityScheduler';
import { breakdown, cooldownResets, requests, summary, timeseries, trace, type GroupBy, type RequestsQuery } from './queries';

/** Mutable runtime status shared with main.ts's background jobs. */
export interface Status {
  ingest: IngestState | null;
  rejectionsPolledAt: number | null;
  snapshotAt: number | null;
}

export interface ServerDeps {
  db: Db;
  /** Collector bearer key (the management key). Never logged or returned. */
  key: string | null;
  /** Proxy base URL, e.g. http://127.0.0.1:8317 */
  upstream: string;
  codexDbPath: string;
  distDir: string;
  status: Status;
  now?: () => number;
  /** Optional hook triggered after scheduler config updates so priorities are evaluated right away. */
  onSchedulerChange?: () => Promise<void> | void;
  /** Manual-only Antigravity quota refresh triggered exclusively by user click. */
  onRefreshAntigravity?: () => Promise<Chains['antigravity']>;
  /** Manual-only refresh for all accounts (Claude, Codex, and Antigravity) triggered by user click. */
  onRefreshQuotas?: () => Promise<Chains>;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const bad = (msg: string) => json({ error: msg }, 400);
const DAY = 86_400_000;

const HOP_BY_HOP = [
  'connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade',
  'proxy-authorization', 'proxy-authenticate',
];

function keyMatches(header: string | null, key: string): boolean {
  const m = /^Bearer (.*)$/.exec(header ?? '');
  const given = Buffer.from(m?.[1] ?? '');
  const want = Buffer.from(key);
  // Equal-length buffers only: hash-free compare, length mismatch is rejected up front.
  return given.length === want.length && want.length > 0 && timingSafeEqual(given, want);
}

function num(v: string | null): number | null {
  if (v === null || v === '') return null;
  const n = Number(v);
  if (Number.isFinite(n)) return n;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

const FALLBACK_PAGE = `<!doctype html><meta charset="utf-8"><title>CPAMC collector</title>
<p>The dashboard has not been built. Run <code>bun run build</code> in the repo, then reload.</p>`;

const GROUPS: GroupBy[] = ['family', 'account', 'model', 'client'];

function validPrices(v: unknown): Price[] | null {
  if (!Array.isArray(v) || v.length === 0) return null;
  const out: Price[] = [];
  for (const p of v) {
    if (!p || typeof p !== 'object') return null;
    const r = p as Record<string, unknown>;
    if (typeof r.model_pattern !== 'string' || !r.model_pattern) return null;
    for (const k of ['input', 'cached_input', 'cache_write', 'output', 'effective_from'] as const) {
      if (typeof r[k] !== 'number' || !Number.isFinite(r[k]) || (r[k] as number) < 0) return null;
    }
    out.push({
      model_pattern: r.model_pattern,
      input: r.input as number,
      cached_input: r.cached_input as number,
      cache_write: r.cache_write as number,
      output: r.output as number,
      effective_from: r.effective_from as number,
    });
  }
  return out;
}

function validSchedulerPatch(v: unknown): PartialSchedulerConfig | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  const patch: PartialSchedulerConfig = {};
  let hasAny = false;
  if ('enabled' in r && r.enabled !== undefined) {
    if (!r.enabled || typeof r.enabled !== 'object' || Array.isArray(r.enabled)) return null;
    const en = r.enabled as Record<string, unknown>;
    const nextEnabled: Partial<Record<'claude' | 'codex', boolean>> = {};
    for (const k of ['claude', 'codex'] as const) {
      if (k in en && en[k] !== undefined) {
        if (typeof en[k] !== 'boolean') return null;
        nextEnabled[k] = en[k] as boolean;
        hasAny = true;
      }
    }
    if (Object.keys(nextEnabled).length > 0) patch.enabled = nextEnabled;
  }
  const lowRaw = r.low_quota_threshold ?? r.lowQuotaThreshold;
  if (lowRaw !== undefined) {
    if (typeof lowRaw !== 'number' || !Number.isFinite(lowRaw) || lowRaw < 0 || lowRaw > 0.25) return null;
    patch.lowQuotaThreshold = lowRaw;
    hasAny = true;
  }
  const weeklyRaw = r.weekly_guard_threshold ?? r.weeklyGuardThreshold;
  if (weeklyRaw !== undefined) {
    if (typeof weeklyRaw !== 'number' || !Number.isFinite(weeklyRaw) || weeklyRaw < 0 || weeklyRaw > 0.5) return null;
    patch.weeklyGuardThreshold = weeklyRaw;
    hasAny = true;
  }
  return hasAny ? patch : null;
}

/** Proxy paths the panel needs besides /v8/management: models list, plugin pages, plugin routes. */
function isForwardedPath(method: string, pathname: string): boolean {
  if (pathname === '/v8/management' || pathname.startsWith('/v8/management/')) return true;
  if (pathname === '/v1/models') return method === 'GET' || method === 'HEAD';
  if (pathname.startsWith('/v0/resource/plugins/')) return true;
  if (pathname === '/v0/management' || pathname.startsWith('/v0/management/')) return true;
  return pathname === '/management.html';
}

async function forward(
  req: Request,
  upstream: string,
  onAntigravitySummary?: (payload: unknown) => void
): Promise<Response> {
  const url = new URL(req.url);
  const target = `${upstream.replace(/\/+$/, '')}${url.pathname}${url.search}`;
  const headers = new Headers(req.headers);
  headers.delete('host');
  headers.delete('content-length'); // body is re-buffered
  for (const h of HOP_BY_HOP) headers.delete(h);
  const reqBuf = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer();
  const snoopAntigravity =
    onAntigravitySummary !== undefined &&
    req.method === 'POST' &&
    reqBuf !== undefined &&
    isAntigravityQuotaApiCall(url.pathname, new TextDecoder().decode(reqBuf));
  if (snoopAntigravity) {
    // Request gzip/identity from upstream so we can passively decode without zstd surprises.
    headers.set('accept-encoding', 'gzip');
  }
  try {
    const res = await fetch(target, {
      method: req.method,
      headers,
      body: reqBuf,
      redirect: 'manual',
      decompress: false,
    } as RequestInit);
    const out = new Headers(res.headers);
    for (const h of HOP_BY_HOP) out.delete(h);
    if (snoopAntigravity && res.ok) {
      const respBuf = await res.arrayBuffer();
      try {
        const enc = (res.headers.get('content-encoding') ?? '').toLowerCase();
        const bytes = new Uint8Array(respBuf);
        const plain =
          enc === 'gzip'
            ? gunzipSync(bytes)
            : enc === 'br'
              ? brotliDecompressSync(bytes)
              : enc === 'deflate'
                ? inflateSync(bytes)
                : !enc || enc === 'identity'
                  ? bytes
                  : null;
        if (plain) onAntigravitySummary(JSON.parse(new TextDecoder().decode(plain)));
      } catch {
        // passive capture is best-effort and never alters the forwarded response
      }
      return new Response(respBuf, { status: res.status, statusText: res.statusText, headers: out });
    }
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
  } catch {
    return json({ error: 'proxy unreachable' }, 502);
  }
}

export function createHandler(d: ServerDeps): (req: Request) => Promise<Response> {
  const now = d.now ?? Date.now;

  const collector = async (req: Request, path: string): Promise<Response> => {
    const q = new URL(req.url).searchParams;
    const to = num(q.get('to')) ?? now();
    const from = num(q.get('from')) ?? to - DAY;
    const range = { from, to };
    const by = (q.get('by') ?? 'family') as GroupBy;
    if (!GROUPS.includes(by)) return bad('invalid by');
    const m = req.method;

    if (m === 'GET') {
      switch (path) {
        case 'health':
          return json({
            ingest: d.status.ingest,
            lastRecordTs: d.status.ingest?.lastRecordTs ?? null,
            rejectionsPolledAt: d.status.rejectionsPolledAt,
            snapshotAt: d.status.snapshotAt,
          });
        case 'summary':
          return json(summary(d.db, range));
        case 'timeseries': {
          const bucket = q.get('bucket') === 'day' ? 'day' : 'hour';
          return json(timeseries(d.db, { ...range, bucket, by }));
        }
        case 'breakdown':
          return json(breakdown(d.db, { ...range, by }));
        case 'requests':
        case 'failures': {
          const limit = Math.min(Math.max(num(q.get('limit')) ?? 50, 1), 500);
          const o: RequestsQuery = { ...range, limit };
          const status = path === 'failures' ? 'failed' : q.get('status');
          if (status) o.status = status as RequestsQuery['status'];
          for (const k of ['client', 'account', 'model', 'q', 'cursor'] as const) {
            const v = q.get(k);
            if (v) o[k] = v;
          }
          return json(requests(d.db, o));
        }
        case 'chains': {
          const t = now();
          const snap = d.db.latestSnapshotAt(t);
          return snap ? json(chains(snap, d.db, t)) : json({ error: 'no snapshot yet' }, 503);
        }
        case 'prices':
          return json({ prices: d.db.prices() });
        case 'cooldown-resets':
          return json({ resets: cooldownResets(d.db, now()) });
        case 'scheduler': {
          const t = now();
          return json(buildSchedulerStatus(d.db, d.db.latestSnapshotAt(t), t));
        }
        case 'codex-threads':
          try {
            return json(
              q.get('summary') === '1'
                ? countBypassingThreads(d.codexDbPath)
                : listBypassingThreads(d.codexDbPath)
            );
          } catch {
            return json({ error: 'codex database unavailable' }, 503);
          }
      }
      if (path.startsWith('requests/')) {
        const t = trace(d.db, decodeURIComponent(path.slice('requests/'.length)));
        return t ? json(t) : json({ error: 'not found' }, 404);
      }
    }

    if (m === 'PUT' && path === 'prices') {
      const body = (await req.json().catch(() => null)) as { prices?: unknown } | unknown[] | null;
      const rows = validPrices(Array.isArray(body) ? body : body?.prices);
      if (!rows) return bad('invalid prices');
      d.db.setPrices(rows);
      return json({ prices: d.db.prices() });
    }

    if (m === 'PUT' && path === 'scheduler') {
      const body = await req.json().catch(() => null);
      const patch = validSchedulerPatch(body);
      if (!patch) return bad('invalid scheduler config');
      writeSchedulerConfig(d.db, patch);
      if (d.onSchedulerChange) {
        try {
          await d.onSchedulerChange();
        } catch {
          // live sync error should not fail the config save
        }
      }
      const t = now();
      return json(buildSchedulerStatus(d.db, d.db.latestSnapshotAt(t), t));
    }

    if (m === 'POST' && path === 'quotas/refresh') {
      if (!d.onRefreshQuotas) return json({ error: 'quota refresh unavailable' }, 503);
      try {
        return json(await d.onRefreshQuotas());
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : 'refresh failed' }, 502);
      }
    }

    if (m === 'POST' && path === 'antigravity/refresh') {
      if (!d.onRefreshAntigravity) return json({ error: 'antigravity refresh unavailable' }, 503);
      try {
        return json(await d.onRefreshAntigravity());
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : 'refresh failed' }, 502);
      }
    }

    if (m === 'POST' && path === 'codex-threads/switch') {
      const body = (await req.json().catch(() => null)) as { ids?: unknown } | null;
      const ids = body?.ids;
      // "all" re-evaluates the qualifying set at confirm time (not at list time).
      if (ids !== 'all') {
        if (!Array.isArray(ids) || ids.length === 0 || !ids.every((i) => typeof i === 'string' && i)) {
          return bad('ids must be a non-empty array of strings, or "all"');
        }
      }
      try {
        const r = switchThreadsToProxy(d.codexDbPath, ids as string[] | 'all', new Date(now()));
        return json(r);
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : 'switch failed' }, 500);
      }
    }

    return json({ error: 'not found' }, 404);
  };

  return async (req) => {
    const url = new URL(req.url);
    if (isForwardedPath(req.method, url.pathname)) {
      return forward(req, d.upstream, (payload) => {
        const readings = parseAntigravityQuotaSummary(payload, now());
        if (readings.length > 0) recordAntigravityPassiveQuota(d.db, readings);
      });
    }
    if (url.pathname.startsWith('/collector/v1/')) {
      if (d.key === null) {
        return json({ error: 'collector unavailable: management key not configured', ingest: { state: 'auth_failed' } }, 503);
      }
      if (!keyMatches(req.headers.get('authorization'), d.key)) return json({ error: 'unauthorized' }, 401);
      try {
        return await collector(req, url.pathname.slice('/collector/v1/'.length));
      } catch (e) {
        console.warn(`collector: ${req.method} ${url.pathname} failed: ${e instanceof Error ? e.message : 'error'}`);
        return json({ error: 'internal error' }, 500);
      }
    }
    if (req.method === 'GET' && url.pathname === '/') {
      const f = join(d.distDir, 'index.html');
      if (existsSync(f)) return new Response(Bun.file(f), { headers: { 'content-type': 'text/html; charset=utf-8' } });
      return new Response(FALLBACK_PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    return json({ error: 'not found' }, 404);
  };
}

/**
 * Starts the HTTP listener. Forwarded management calls can be silent for minutes (credential
 * refresh-all, connectivity tests, plugin installs), so the idle timeout is disabled.
 */
export function startServer(
  fetch: (req: Request) => Promise<Response>,
  o: { hostname: string; port: number }
) {
  return Bun.serve({ hostname: o.hostname, port: o.port, idleTimeout: 0, fetch });
}
