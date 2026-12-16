import { createHash } from 'node:crypto';
import { classifyTrace, type FailureClass } from './classify';
import { londonDayOf, londonDayRange, type Db, type Rejection, type Snapshot, type StoredExecution } from './db';
import { accountLabel, clientLabel, modelFamily } from './derive';
import { redactEmails, redactTokens } from './scrub';
import { cacheReadsOf, cacheSavingsOf, costOf } from './pricing';

export interface Range { from: number; to: number }
export type GroupBy = 'family' | 'account' | 'model' | 'client';

const HOUR = 3_600_000;

interface Trace {
  id: string;
  model: string;
  attempts: StoredExecution[];
  rejection?: Rejection;
  ts: number;
}

const traceKey = (e: StoredExecution) => e.trace_id ?? e.execution_id;
export const rejectionTraceId = (r: Rejection) => `rej:${r.log_name}`;

function groupTraces(execs: StoredExecution[]): Trace[] {
  const m = new Map<string, Trace>();
  for (const e of execs) {
    const k = traceKey(e);
    let t = m.get(k);
    if (!t) m.set(k, (t = { id: k, model: e.model ?? '', attempts: [], ts: e.ts }));
    t.attempts.push(e);
    t.ts = Math.min(t.ts, e.ts);
  }
  return [...m.values()];
}

const traceFailed = (t: Trace) => !t.attempts.some((a) => !a.failed);
const isFailover = (t: Trace) => new Set(t.attempts.map((a) => a.auth_id ?? '')).size >= 2 && t.attempts.length >= 2;

function classify(db: Db, t: Trace): FailureClass {
  if (t.attempts.some((a) => !a.failed)) return 'ok';
  const failTs = t.attempts.length ? Math.min(...t.attempts.filter((a) => a.failed).map((a) => a.ts)) : t.rejection?.ts ?? t.ts;
  const snap = db.latestSnapshotAt(failTs);
  if (!snap) return 'unknown';
  return classifyTrace({ model: t.model, attempts: t.attempts, rejection: t.rejection }, snap);
}

function rejectionTrace(r: Rejection): Trace {
  return { id: rejectionTraceId(r), model: r.model ?? '', attempts: [], rejection: r, ts: r.ts };
}

function allTraces(db: Db, { from, to }: Range): Trace[] {
  return [...groupTraces(db.executionsBetween(from, to)), ...db.rejectionsBetween(from, to).map(rejectionTrace)];
}

export function summary(db: Db, range: Range) {
  const prices = db.prices();
  const execs = db.executionsBetween(range.from, range.to);
  let cost = 0;
  let cacheSavings = 0;
  const unpriced = new Set<string>();
  const tokens = { input: 0, output: 0, cached: 0, reasoning: 0 };
  for (const e of execs) {
    const c = costOf(e, prices);
    if (c === null) {
      if (e.model) unpriced.add(e.model);
    } else {
      cost += c;
      cacheSavings += cacheSavingsOf(e, prices);
    }
    tokens.input += e.input_tokens;
    tokens.output += e.output_tokens;
    tokens.cached += cacheReadsOf(e);
    tokens.reasoning += e.reasoning_tokens;
  }
  const traces = allTraces(db, range);
  const avoidable = { model_choice: 0, routing: 0 };
  let failed = 0;
  let failovers = 0;
  for (const t of traces) {
    if (isFailover(t)) failovers += 1;
    if (!traceFailed(t)) continue;
    failed += 1;
    const cls = classify(db, t);
    if (cls === 'model_choice' || cls === 'routing') avoidable[cls] += 1;
  }
  return {
    cost, costUnpriced: [...unpriced].sort(), requests: traces.length, failed, avoidable, failovers, tokens, cacheSavings,
  };
}

/**
 * Resolves executions to an opaque account key and a display label. Two accounts sharing a label
 * stay distinct: the key is what groups and filters, and later duplicates of a label get a
 * " (2)", " (3)" suffix (snapshot accounts are registered first, in key order, so suffixes are stable).
 */
export interface AccountIndex {
  of(e: { auth_id?: string | null; auth_index?: string | null; provider?: string | null }): { key: string | null; label: string };
}

export function accountIndex(snap: Snapshot | null): AccountIndex {
  const byRaw = new Map<string, string>(); // auth id/index -> account key
  const labelOfKey = new Map<string, string>();
  const used = new Map<string, number>(); // base label -> accounts using it
  const register = (key: string, base: string) => {
    if (labelOfKey.has(key)) return;
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    labelOfKey.set(key, n === 1 ? base : `${base} (${n})`);
  };
  const creds = [...(snap?.credentials ?? [])]
    .map((c) => ({ c, key: accountKey(c.auth_index, c.auth_id)! }))
    .sort((x, y) => x.key.localeCompare(y.key));
  for (const { c, key } of creds) {
    byRaw.set(c.auth_id, key);
    byRaw.set(c.auth_index, key);
    register(key, accountLabel({ provider: c.provider, label: c.label }));
  }
  return {
    of(e) {
      const key = byRaw.get(e.auth_id ?? '') ?? byRaw.get(e.auth_index ?? '') ?? accountKey(e.auth_index, e.auth_id);
      if (key === null) return { key: null, label: e.provider ? accountLabel({ provider: e.provider }) : 'unknown' };
      register(key, e.provider ? accountLabel({ provider: e.provider }) : 'unknown');
      return { key, label: labelOfKey.get(key)! };
    },
  };
}

const redactOpt = (s: string | null): string | null => (s === null ? null : redactEmails(redactTokens(s)));

/** Opaque, stable key for matching an account across responses without exposing its id. */
export function accountKey(authIndex?: string | null, authId?: string | null): string | null {
  const raw = authIndex || authId;
  return raw ? createHash('sha256').update(`cpamc-account:${raw}`).digest('hex').slice(0, 12) : null;
}

/** Group identity (`id`) and display name (`label`); only accounts have an opaque `accountKey`. */
function keyer(db: Db, range: Range, by: GroupBy): (e: StoredExecution) => { id: string; label: string; accountKey?: string } {
  const accounts = by === 'account' ? accountIndex(db.latestSnapshotAt(range.to)) : null;
  const plain = (f: (e: StoredExecution) => string) => (e: StoredExecution) => {
    const v = f(e);
    return { id: v, label: v };
  };
  switch (by) {
    case 'family': return plain((e) => modelFamily(e.model ?? '', e.provider ?? undefined));
    case 'model': return plain((e) => e.model ?? 'unknown');
    case 'client': return plain((e) => clientLabel(e));
    case 'account': return (e) => {
      const a = accounts!.of(e);
      // Account labels are resolved lazily (suffixes), so identity is the key, label is read at output.
      return { id: a.key ?? `label:${a.label}`, label: a.label, ...(a.key ? { accountKey: a.key } : {}) };
    };
  }
}

function bucketStarts({ from, to }: Range, bucket: 'hour' | 'day'): number[] {
  const out: number[] = [];
  if (bucket === 'hour') {
    for (let t = Math.floor(from / HOUR) * HOUR; t < to; t += HOUR) out.push(t);
    return out;
  }
  let [start, end] = londonDayRange(londonDayOf(from));
  while (start < to) {
    out.push(start);
    start = end;
    end = londonDayRange(londonDayOf(start))[1];
  }
  return out;
}

export function timeseries(db: Db, o: Range & { bucket: 'hour' | 'day'; by: GroupBy }) {
  const prices = db.prices();
  const buckets = bucketStarts(o, o.bucket);
  const key = keyer(db, o, o.by);
  const series = new Map<string, { key: string; account_key?: string; cost: (number | null)[]; requests: number[] }>();
  const unpriced = new Set<string>();
  for (const e of db.executionsBetween(o.from, o.to)) {
    let i = buckets.length - 1;
    while (i > 0 && buckets[i]! > e.ts) i -= 1;
    const g = key(e);
    let s = series.get(g.id);
    if (!s) series.set(g.id, (s = { key: g.label, ...(g.accountKey ? { account_key: g.accountKey } : {}), cost: buckets.map(() => null), requests: buckets.map(() => 0) }));
    s.requests[i]! += 1;
    const c = costOf(e, prices);
    if (c !== null) s.cost[i] = (s.cost[i] ?? 0) + c;
    else if (e.model) unpriced.add(e.model);
  }
  return { buckets, costUnpriced: [...unpriced].sort(), series: [...series.values()].sort((a, b) => a.key.localeCompare(b.key)) };
}

export function breakdown(db: Db, o: Range & { by: GroupBy }) {
  const prices = db.prices();
  const key = keyer(db, o, o.by);
  const rows = new Map<string, { key: string; account_key?: string; cost: number | null; requests: number; failed: number; tokens: { input: number; output: number; cached: number } }>();
  for (const e of db.executionsBetween(o.from, o.to)) {
    const g = key(e);
    let r = rows.get(g.id);
    if (!r) rows.set(g.id, (r = { key: g.label, ...(g.accountKey ? { account_key: g.accountKey } : {}), cost: null, requests: 0, failed: 0, tokens: { input: 0, output: 0, cached: 0 } }));
    r.requests += 1;
    r.failed += e.failed ? 1 : 0;
    r.tokens.input += e.input_tokens;
    r.tokens.output += e.output_tokens;
    r.tokens.cached += cacheReadsOf(e);
    const c = costOf(e, prices);
    if (c !== null) r.cost = (r.cost ?? 0) + c;
  }
  return { rows: [...rows.values()].sort((a, b) => (b.cost ?? -1) - (a.cost ?? -1) || a.key.localeCompare(b.key)) };
}

export interface RequestRow {
  id: string;
  ts: number;
  model: string;
  client: string;
  account: string;
  /** Opaque stable key (see accountKey); the filter and breakdown identity. */
  account_key: string | null;
  attempts: number;
  status: 'ok' | 'failed';
  class: FailureClass;
  cost: number | null;
  tokens: { input: number; output: number };
  latencyMs: number | null;
  error: string | null;
}

export interface RequestsQuery extends Range {
  status?: 'ok' | 'failed' | FailureClass;
  client?: string;
  account?: string;
  model?: string;
  q?: string;
  cursor?: string;
  limit: number;
}

export function requests(db: Db, o: RequestsQuery) {
  const prices = db.prices();
  const accounts = accountIndex(db.latestSnapshotAt(o.to));
  const rows: RequestRow[] = [];
  for (const t of allTraces(db, o)) {
    const last = t.attempts[t.attempts.length - 1];
    const winner = t.attempts.find((a) => !a.failed) ?? last;
    const failed = traceFailed(t);
    const costs = t.attempts.map((a) => costOf(a, prices));
    const priced = costs.filter((x): x is number => x !== null);
    rows.push({
      id: t.id,
      ts: t.ts,
      model: t.model,
      client: winner ? clientLabel(winner) : t.rejection ? clientLabel({ user_agent: t.rejection.user_agent ?? null, originator: t.rejection.originator ?? null, session_id: t.rejection.session_id, parent_session_id: null }) : 'other',
      account: winner ? accounts.of(winner).label : '—',
      account_key: winner ? accounts.of(winner).key : null,
      attempts: t.attempts.length,
      status: failed ? 'failed' : 'ok',
      class: failed ? classify(db, t) : 'ok',
      cost: priced.length ? priced.reduce((a, b) => a + b, 0) : null,
      tokens: { input: t.attempts.reduce((s, a) => s + a.input_tokens, 0), output: t.attempts.reduce((s, a) => s + a.output_tokens, 0) },
      latencyMs: winner?.latency_ms ?? null,
      error: failed ? redactOpt(last?.fail_body ?? t.rejection?.message ?? null) : null,
    });
  }
  const q = o.q?.toLowerCase();
  const filtered = rows
    .filter((r) => !o.status || r.status === o.status || r.class === o.status)
    .filter((r) => !o.client || r.client === o.client)
    .filter((r) => !o.account || r.account_key === o.account)
    .filter((r) => !o.model || r.model === o.model)
    .filter((r) => !q || [r.id, r.model, r.account, r.client, r.error ?? ''].some((s) => s.toLowerCase().includes(q)))
    .sort((a, b) => b.ts - a.ts || (a.id < b.id ? 1 : -1));
  let start = 0;
  if (o.cursor) {
    const [cts, ...rest] = o.cursor.split('|');
    const cid = rest.join('|');
    start = filtered.findIndex((r) => r.ts < Number(cts) || (r.ts === Number(cts) && r.id < cid));
    if (start < 0) start = filtered.length;
  }
  const page = filtered.slice(start, start + o.limit);
  const more = start + o.limit < filtered.length;
  const lastRow = page[page.length - 1];
  return { rows: page, nextCursor: more && lastRow ? `${lastRow.ts}|${lastRow.id}` : null };
}

export function trace(db: Db, traceId: string) {
  let t: Trace;
  if (traceId.startsWith('rej:')) {
    const r = db.rejectionByLogName(traceId.slice(4));
    if (!r) return null;
    t = rejectionTrace(r);
  } else {
    const attempts = db.executionsByTrace(traceId);
    if (!attempts.length) return null;
    t = { id: traceId, model: attempts[0]!.model ?? '', attempts, ts: attempts[0]!.ts };
  }
  const first = t.attempts[0]?.ts ?? t.ts;
  const snap = db.latestSnapshotAt(first);
  const tried = new Set(t.attempts.flatMap((a) => [a.auth_id, a.auth_index].filter(Boolean) as string[]));
  const fam = modelFamily(t.model, t.attempts[0]?.provider ?? undefined);
  const skippedForCoverage = (snap?.credentials ?? [])
    .filter((c) => !c.models.includes(t.model) && !tried.has(c.auth_id) && !tried.has(c.auth_index))
    .filter((c) => c.models.some((m) => modelFamily(m, c.provider) === fam) || modelFamily('', c.provider) === fam)
    .map((c) => accountLabel({ provider: c.provider, label: c.label }));
  const accounts = accountIndex(snap);
  const attempts = t.attempts.map((a) => ({
    execution_id: a.execution_id,
    trace_id: a.trace_id,
    ts: a.ts,
    provider: a.provider,
    account: accounts.of(a).label,
    account_key: accounts.of(a).key,
    model: a.model,
    alias: a.alias,
    endpoint: a.endpoint,
    latency_ms: a.latency_ms,
    ttft_ms: a.ttft_ms,
    failed: a.failed,
    fail_status: a.fail_status,
    fail_code: a.fail_code,
    fail_body: redactOpt(a.fail_body),
    retry_after_ms: a.retry_after_ms,
    input_tokens: a.input_tokens,
    output_tokens: a.output_tokens,
    reasoning_tokens: a.reasoning_tokens,
    cached_tokens: a.cached_tokens,
    cache_read_tokens: a.cache_read_tokens,
    cache_creation_tokens: a.cache_creation_tokens,
  }));
  return {
    attempts,
    rejection: t.rejection && {
      log_name: t.rejection.log_name,
      ts: t.rejection.ts,
      endpoint: t.rejection.endpoint,
      model: t.rejection.model,
      status: t.rejection.status,
      code: t.rejection.code,
      message: redactOpt(t.rejection.message),
    },
    class: classify(db, t),
    skippedForCoverage,
  };
}

/** Cooldown-reset log with accounts masked: no raw auth id/index leaves the collector. */
export function cooldownResets(db: Db, now: number) {
  const accounts = accountIndex(db.latestSnapshotAt(now));
  return db.cooldownResets().map((r) => ({
    ts: r.ts,
    account: accounts.of({ auth_id: r.auth_id, auth_index: r.auth_index }).label,
    account_key: accounts.of({ auth_id: r.auth_id, auth_index: r.auth_index }).key,
    model_key: r.model_key ?? null,
    note: r.note == null ? null : redactEmails(r.note),
    reason: r.reason ?? null,
    left: r.left ?? null,
  }));
}
