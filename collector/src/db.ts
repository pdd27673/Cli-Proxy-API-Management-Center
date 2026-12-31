import { Database } from 'bun:sqlite';
import { redactEmails, redactTokens, type StoredExecution } from './scrub';

export type { StoredExecution } from './scrub';

export interface Rejection {
  log_name: string;
  ts: number;
  endpoint: string | null;
  model: string | null;
  status: number | null;
  code: string | null;
  message: string | null;
  session_id: string | null;
  user_agent?: string | null;
  originator?: string | null;
}

export interface CredentialSnap {
  auth_index: string;
  auth_id: string;
  provider: string;
  label: string;
  priority: number;
  status: string;
  unavailable: boolean;
  /** Proxy `disabled` flag (non-secret); absent in older snapshots. */
  disabled?: boolean;
  /** 'oauth' | 'api_key' (code only; the account value is never copied). */
  account_type?: string;
  runtime_only?: boolean;
  /** Proxy quota_blocked flag, recovery_stage and status_message code (non-secret; codes only). */
  quota_blocked?: boolean;
  recovery_stage?: string;
  status_message?: string;
  /** Epoch ms when the OAuth access token expires (non-secret); null/absent if unknown. */
  access_token_expires_at?: number | null;
  /** True when the proxy requires interactive re-login rather than token refresh. */
  requires_sign_in?: boolean;
  /** Short non-secret codes only: reason (quota, credential_quota, ...), HTTP status, scope. */
  cooldowns: { model_key: string; retry_at: number; reason?: string; http_status?: number; scope?: string }[];
  models: string[];
  quota: {
    window: '5h' | 'weekly' | string;
    left: number | null;
    resets_at: number | null;
    group?: string;
    observed_at: number;
  }[];
}

export interface Snapshot {
  ts: number;
  credentials: CredentialSnap[];
}

export interface CooldownResetLog {
  ts: number;
  auth_id?: string | null;
  auth_index?: string | null;
  model_key?: string | null;
  note?: string | null;
  reason?: string | null;
  left?: number | null;
}

export interface PriorityChangeLog {
  ts: number;
  family: string;
  auth_id: string;
  old_priority: number;
  new_priority: number;
  reason: string;
}

/** USD per 1M tokens. `model_pattern` supports a trailing `*`. */
export interface Price {
  model_pattern: string;
  input: number;
  cached_input: number;
  cache_write: number;
  output: number;
  effective_from: number;
}

export interface RollupRow {
  day: string;
  auth_id: string;
  model: string;
  client: string;
  requests: number;
  failed: number;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cached_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  latency_ms_sum: number;
}

/** Labels an execution with a client name for rollups. Default placeholder is 'unknown'. */
export type ClientLabeler = (e: StoredExecution) => string;

export interface Db {
  insertExecution(e: StoredExecution): boolean;
  insertRejection(r: Rejection): boolean;
  hasRejection(logName: string): boolean;
  insertSnapshot(s: Snapshot): void;
  latestSnapshotAt(ts: number): Snapshot | null;
  logCooldownReset(r: CooldownResetLog): void;
  /** Raw executions with from <= ts < to, ascending by ts. */
  executionsBetween(from: number, to: number): StoredExecution[];
  /** Aggregated (model, provider, count) across executions with from <= ts < to. */
  modelCountsBetween(from: number, to: number): { model: string; provider: string | null; n: number }[];
  /** Raw rejections with from <= ts < to, ascending by ts. */
  rejectionsBetween(from: number, to: number): Rejection[];
  executionsByTrace(traceId: string): StoredExecution[];
  rejectionByLogName(logName: string): Rejection | null;
  prices(): Price[];
  setPrices(p: Price[]): void;
  /** Deletes raw rows (executions, rejections, snapshots, cooldown_resets) older than retention, with the cutoff aligned down to a London day start. Rollups and prices are kept forever. */
  prune(now: number, retentionDays: number): void;
  /**
   * Recomputes daily_rollups for a Europe/London local date (YYYY-MM-DD) from raw executions.
   * `clientOf` supplies the `client` column (default placeholder 'unknown'). If no raw rows
   * remain for the day (already pruned), existing rollups are left untouched.
   */
  rollupDay(day: string, clientOf?: ClientLabeler): void;
  rollups(day: string): RollupRow[];
  countExecutions(): number;
  countCooldownResets(): number;
  cooldownResets(): CooldownResetLog[];
  logPriorityChange(r: PriorityChangeLog): void;
  priorityChanges(limit?: number): PriorityChangeLog[];
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
  /** Cheap write (meta upsert); throws if the database is not currently writable. */
  probeWritable(): void;
  pragma(name: string): unknown;
  close(): void;
}

const DAY_MS = 86_400_000;
const DEFAULT_CLIENT = 'unknown';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS executions (
  execution_id TEXT PRIMARY KEY,
  trace_id TEXT, ts INTEGER NOT NULL,
  provider TEXT, auth_id TEXT, auth_index TEXT, model TEXT, alias TEXT, response_model TEXT,
  endpoint TEXT, session_id TEXT, parent_session_id TEXT, user_agent TEXT,
  latency_ms INTEGER, ttft_ms INTEGER, failed INTEGER NOT NULL DEFAULT 0,
  fail_status INTEGER, fail_code TEXT, fail_body TEXT, retry_after_ms INTEGER,
  input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0, cached_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_effort TEXT, service_tier TEXT, cost_details_json TEXT, raw_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_executions_ts ON executions(ts);
CREATE INDEX IF NOT EXISTS idx_executions_trace ON executions(trace_id);
CREATE INDEX IF NOT EXISTS idx_executions_auth ON executions(auth_id);
CREATE INDEX IF NOT EXISTS idx_executions_model ON executions(model);
CREATE TABLE IF NOT EXISTS rejections (
  log_name TEXT PRIMARY KEY, ts INTEGER NOT NULL, endpoint TEXT, model TEXT,
  status INTEGER, code TEXT, message TEXT, session_id TEXT, user_agent TEXT, originator TEXT
);
CREATE INDEX IF NOT EXISTS idx_rejections_ts ON rejections(ts);
CREATE TABLE IF NOT EXISTS snapshots (ts INTEGER PRIMARY KEY, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS prices (
  model_pattern TEXT NOT NULL, effective_from INTEGER NOT NULL,
  input REAL NOT NULL, cached_input REAL NOT NULL, cache_write REAL NOT NULL, output REAL NOT NULL,
  PRIMARY KEY (model_pattern, effective_from)
);
CREATE TABLE IF NOT EXISTS cooldown_resets (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL,
  auth_id TEXT, auth_index TEXT, model_key TEXT, note TEXT, reason TEXT, left REAL
);
CREATE INDEX IF NOT EXISTS idx_cooldown_resets_ts ON cooldown_resets(ts);
CREATE TABLE IF NOT EXISTS priority_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL,
  family TEXT NOT NULL, auth_id TEXT NOT NULL,
  old_priority INTEGER NOT NULL, new_priority INTEGER NOT NULL, reason TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_priority_changes_ts ON priority_changes(ts);
CREATE TABLE IF NOT EXISTS daily_rollups (
  day TEXT NOT NULL, auth_id TEXT NOT NULL, model TEXT NOT NULL, client TEXT NOT NULL,
  requests INTEGER NOT NULL, failed INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, reasoning_tokens INTEGER NOT NULL,
  cached_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL,
  cache_creation_tokens INTEGER NOT NULL, latency_ms_sum INTEGER NOT NULL,
  PRIMARY KEY (day, auth_id, model, client)
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`;

const SCHEMA_VERSION = '1';

const londonFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

/** Offset (ms) of Europe/London from UTC at the given instant. */
function londonOffsetMs(instant: number): number {
  const p: Record<string, number> = {};
  for (const part of londonFmt.formatToParts(new Date(instant))) {
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  }
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) - instant;
}

/** Europe/London local date (YYYY-MM-DD) containing the instant. */
export function londonDayOf(instant: number): string {
  const d = new Date(instant + londonOffsetMs(instant));
  return d.toISOString().slice(0, 10);
}

/** [start, end) epoch ms of a Europe/London local date. DST switches happen at 01:00Z, so the offset at 00:00Z equals the offset at local midnight. */
export function londonDayRange(day: string): [number, number] {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) throw new Error(`invalid day: ${day}`);
  const utcMidnight = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const start = utcMidnight - londonOffsetMs(utcMidnight);
  const next = utcMidnight + DAY_MS;
  return [start, next - londonOffsetMs(next)];
}

const EXEC_COLS: (keyof StoredExecution)[] = [
  'execution_id', 'trace_id', 'ts', 'provider', 'auth_id', 'auth_index', 'model', 'alias',
  'response_model', 'endpoint', 'session_id', 'parent_session_id', 'user_agent', 'latency_ms',
  'ttft_ms', 'failed', 'fail_status', 'fail_code', 'fail_body', 'retry_after_ms', 'input_tokens',
  'output_tokens', 'reasoning_tokens', 'cached_tokens', 'cache_read_tokens',
  'cache_creation_tokens', 'reasoning_effort', 'service_tier', 'cost_details_json', 'raw_json',
];
/** Query projection omitting the bulky `raw_json` blob (no analytics query reads it). */
const EXEC_SELECT_SQL = `${EXEC_COLS.filter((c) => c !== 'raw_json').join(',')}, '' AS raw_json`;
const SNAP_CACHE_MAX = 24;

export function openDb(path: string): Db {
  const sqlite = new Database(path, { create: true });
  sqlite.exec('PRAGMA journal_mode = WAL');
  sqlite.exec('PRAGMA synchronous = NORMAL');
  sqlite.exec('PRAGMA busy_timeout = 5000');
  sqlite.exec(SCHEMA);
  // Additive migration for databases created before reason/left existed.
  const crCols = (sqlite.query('PRAGMA table_info(cooldown_resets)').all() as { name: string }[]).map(
    (c) => c.name
  );
  if (!crCols.includes('reason')) sqlite.exec('ALTER TABLE cooldown_resets ADD COLUMN reason TEXT');
  if (!crCols.includes('left')) sqlite.exec('ALTER TABLE cooldown_resets ADD COLUMN left REAL');
  const rjCols = (sqlite.query('PRAGMA table_info(rejections)').all() as { name: string }[]).map((c) => c.name);
  if (!rjCols.includes('user_agent')) sqlite.exec('ALTER TABLE rejections ADD COLUMN user_agent TEXT');
  if (!rjCols.includes('originator')) sqlite.exec('ALTER TABLE rejections ADD COLUMN originator TEXT');
  sqlite
    .query('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)')
    .run('schema_version', SCHEMA_VERSION);

  const insExec = sqlite.query(
    `INSERT OR IGNORE INTO executions (${EXEC_COLS.join(',')}) VALUES (${EXEC_COLS.map((c) => '$' + c).join(',')})`
  );
  const insRej = sqlite.query(
    `INSERT OR IGNORE INTO rejections (log_name, ts, endpoint, model, status, code, message, session_id, user_agent, originator)
     VALUES ($log_name, $ts, $endpoint, $model, $status, $code, $message, $session_id, $user_agent, $originator)`
  );
  const qLatestSnapTs = sqlite.query('SELECT ts FROM snapshots WHERE ts <= ? ORDER BY ts DESC LIMIT 1');
  const qSnapByTs = sqlite.query('SELECT json FROM snapshots WHERE ts = ?');
  const qExecBetween = sqlite.query(
    `SELECT ${EXEC_SELECT_SQL} FROM executions WHERE ts >= ? AND ts < ? ORDER BY ts, execution_id`
  );
  const qModelCounts = sqlite.query(
    `SELECT model, provider, COUNT(*) AS n FROM executions WHERE ts >= ? AND ts < ? AND model IS NOT NULL AND model != '' GROUP BY model, provider`
  );
  const qRejBetween = sqlite.query('SELECT * FROM rejections WHERE ts >= ? AND ts < ? ORDER BY ts, log_name');
  const qExecByTrace = sqlite.query(
    `SELECT ${EXEC_SELECT_SQL} FROM executions WHERE trace_id = ? OR (trace_id IS NULL AND execution_id = ?) ORDER BY ts, execution_id`
  );
  const qRejByLog = sqlite.query('SELECT * FROM rejections WHERE log_name = ?');
  const qHasRej = sqlite.query('SELECT 1 FROM rejections WHERE log_name = ?');
  const qPrices = sqlite.query(
    `SELECT model_pattern, input, cached_input, cache_write, output, effective_from
     FROM prices ORDER BY model_pattern, effective_from`
  );

  // Bounded LRU cache of parsed snapshots keyed by exact snapshot `ts` to avoid repeated JSON.parse.
  const snapCache = new Map<number, Snapshot>();
  let pricesCache: Price[] | null = null;
  const cacheSnap = (s: Snapshot) => {
    if (snapCache.has(s.ts)) snapCache.delete(s.ts);
    snapCache.set(s.ts, s);
    while (snapCache.size > SNAP_CACHE_MAX) {
      const oldest = snapCache.keys().next().value;
      if (oldest === undefined) break;
      snapCache.delete(oldest);
    }
  };

  const db: Db = {
    insertExecution(e) {
      const params: Record<string, string | number | null> = {};
      for (const c of EXEC_COLS) params['$' + c] = e[c];
      return insExec.run(params).changes > 0;
    },
    insertRejection(r) {
      const params: Record<string, string | number | null> = {};
      for (const [k, v] of Object.entries(r)) params['$' + k] = v ?? null;
      if (typeof r.message === 'string') params.$message = redactEmails(redactTokens(r.message));
      params.$user_agent ??= null;
      params.$originator ??= null;
      return insRej.run(params).changes > 0;
    },
    hasRejection(logName) {
      return qHasRej.get(logName) !== null;
    },
    insertSnapshot(s) {
      sqlite
        .query('INSERT OR REPLACE INTO snapshots(ts, json) VALUES (?, ?)')
        .run(s.ts, JSON.stringify(s));
      cacheSnap(s);
    },
    latestSnapshotAt(ts) {
      const meta = qLatestSnapTs.get(ts) as { ts: number } | null;
      if (!meta) return null;
      const hit = snapCache.get(meta.ts);
      if (hit) {
        snapCache.delete(meta.ts);
        snapCache.set(meta.ts, hit);
        return hit;
      }
      const row = qSnapByTs.get(meta.ts) as { json: string } | null;
      if (!row) return null;
      const parsed = JSON.parse(row.json) as Snapshot;
      cacheSnap(parsed);
      return parsed;
    },
    logCooldownReset(r) {
      sqlite
        .query(
          'INSERT INTO cooldown_resets(ts, auth_id, auth_index, model_key, note, reason, left) VALUES (?,?,?,?,?,?,?)'
        )
        .run(
          r.ts,
          r.auth_id ?? null,
          r.auth_index ?? null,
          r.model_key ?? null,
          r.note ?? null,
          r.reason ?? null,
          r.left ?? null
        );
    },
    executionsBetween(from, to) {
      return qExecBetween.all(from, to) as StoredExecution[];
    },
    modelCountsBetween(from, to) {
      return qModelCounts.all(from, to) as { model: string; provider: string | null; n: number }[];
    },
    rejectionsBetween(from, to) {
      return qRejBetween.all(from, to) as Rejection[];
    },
    executionsByTrace(traceId) {
      return qExecByTrace.all(traceId, traceId) as StoredExecution[];
    },
    rejectionByLogName(logName) {
      return (qRejByLog.get(logName) as Rejection | null) ?? null;
    },
    prices() {
      if (pricesCache === null) pricesCache = qPrices.all() as Price[];
      return pricesCache;
    },
    setPrices(p) {
      sqlite.transaction(() => {
        sqlite.exec('DELETE FROM prices');
        const ins = sqlite.query(
          `INSERT OR REPLACE INTO prices(model_pattern, effective_from, input, cached_input, cache_write, output)
           VALUES (?,?,?,?,?,?)`
        );
        for (const x of p) {
          ins.run(x.model_pattern, x.effective_from, x.input, x.cached_input, x.cache_write, x.output);
        }
      })();
      pricesCache = null;
    },
    prune(now, retentionDays) {
      // Align down to a London local-day start so a day is either fully kept or fully pruned;
      // otherwise a later rollupDay on the boundary day would undercount.
      const cutoff = londonDayRange(londonDayOf(now - retentionDays * DAY_MS))[0];
      sqlite.transaction(() => {
        for (const t of ['executions', 'rejections', 'snapshots', 'cooldown_resets', 'priority_changes']) {
          sqlite.query(`DELETE FROM ${t} WHERE ts < ?`).run(cutoff);
        }
      })();
      snapCache.clear();
    },
    rollupDay(day, clientOf = () => DEFAULT_CLIENT) {
      const [start, end] = londonDayRange(day);
      const rows = qExecBetween.all(start, end) as StoredExecution[];
      if (rows.length === 0) return;
      const groups = new Map<string, RollupRow>();
      for (const e of rows) {
        const auth = e.auth_id ?? '';
        const model = e.model ?? '';
        const client = clientOf(e) || DEFAULT_CLIENT;
        const key = JSON.stringify([auth, model, client]);
        let g = groups.get(key);
        if (!g) {
          g = {
            day, auth_id: auth, model, client, requests: 0, failed: 0, input_tokens: 0,
            output_tokens: 0, reasoning_tokens: 0, cached_tokens: 0, cache_read_tokens: 0,
            cache_creation_tokens: 0, latency_ms_sum: 0,
          };
          groups.set(key, g);
        }
        g.requests += 1;
        g.failed += e.failed ? 1 : 0;
        g.input_tokens += e.input_tokens;
        g.output_tokens += e.output_tokens;
        g.reasoning_tokens += e.reasoning_tokens;
        g.cached_tokens += e.cached_tokens;
        g.cache_read_tokens += e.cache_read_tokens;
        g.cache_creation_tokens += e.cache_creation_tokens;
        g.latency_ms_sum += e.latency_ms ?? 0;
      }
      sqlite.transaction(() => {
        sqlite.query('DELETE FROM daily_rollups WHERE day = ?').run(day);
        const ins = sqlite.query(
          `INSERT INTO daily_rollups VALUES ($day,$auth_id,$model,$client,$requests,$failed,$input_tokens,
           $output_tokens,$reasoning_tokens,$cached_tokens,$cache_read_tokens,$cache_creation_tokens,$latency_ms_sum)`
        );
        for (const g of groups.values()) {
          const params: Record<string, string | number> = {};
          for (const [k, v] of Object.entries(g)) params['$' + k] = v;
          ins.run(params);
        }
      })();
    },
    rollups(day) {
      return sqlite
        .query('SELECT * FROM daily_rollups WHERE day = ? ORDER BY auth_id, model, client')
        .all(day) as RollupRow[];
    },
    countExecutions() {
      return (sqlite.query('SELECT COUNT(*) AS n FROM executions').get() as { n: number }).n;
    },
    countCooldownResets() {
      return (sqlite.query('SELECT COUNT(*) AS n FROM cooldown_resets').get() as { n: number }).n;
    },
    cooldownResets() {
      return sqlite
        .query('SELECT ts, auth_id, auth_index, model_key, note, reason, left FROM cooldown_resets ORDER BY id')
        .all() as CooldownResetLog[];
    },
    logPriorityChange(r) {
      sqlite
        .query(
          'INSERT INTO priority_changes(ts, family, auth_id, old_priority, new_priority, reason) VALUES (?,?,?,?,?,?)'
        )
        .run(r.ts, r.family, r.auth_id, r.old_priority, r.new_priority, r.reason);
    },
    priorityChanges(limit = 50) {
      return sqlite
        .query(
          'SELECT ts, family, auth_id, old_priority, new_priority, reason FROM priority_changes ORDER BY id DESC LIMIT ?'
        )
        .all(limit) as PriorityChangeLog[];
    },
    getMeta(key) {
      const row = sqlite.query('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | null;
      return row ? row.value : null;
    },
    setMeta(key, value) {
      sqlite.query('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(key, value);
    },
    probeWritable() {
      sqlite
        .query('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)')
        .run('write_probe', String(Date.now()));
    },
    pragma(name) {
      const row = sqlite.query(`PRAGMA ${name}`).get() as Record<string, unknown> | null;
      return row ? Object.values(row)[0] : undefined;
    },
    close() {
      sqlite.close();
    },
  };
  return db;
}
