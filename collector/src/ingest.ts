import type { Db } from './db';
import { RespConnection } from './resp';
import { scrubRecord, stripControlChars } from './scrub';

export interface IngestState {
  state: 'connecting' | 'subscribed' | 'auth_failed' | 'disconnected';
  lastRecordTs: number | null;
  backlogDrained: number;
  /** messages that were not valid usage records (parse/scrub failures) */
  badMessages: number;
  /** badMessages broken down by reason (error class/message, or top-level keys), never payload values */
  badReasons: Record<string, number>;
  /** well-formed proxy control messages (e.g. support_refresh) that are not usage records; ignored */
  ignoredMessages: number;
  /** insert failures that persisted after retries (records may need re-delivery) */
  dbErrors: number;
}

export interface IngestOpts {
  host: string;
  port: number;
  key: string;
  db: Db;
  onState: (s: IngestState) => void;
  backoff?: { minMs: number; maxMs: number };
  /** insert retry tuning for transient DB errors (default 3 attempts, 20 ms apart) */
  dbRetry?: { attempts: number; delayMs: number };
}

const CHANNEL = 'usage';
const MAX_REASONS = 20;
const cleanKey = (k: string) => stripControlChars(k).slice(0, 40);
const BATCH = 500;
/** Top-level keys of known non-usage control messages the proxy publishes on the usage channel. */
const CONTROL_KEYS = new Set(['support_refresh', 'refresh']);
const isControlMessage = (v: unknown): boolean => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const keys = Object.keys(v);
  return keys.length > 0 && keys.every((k) => CONTROL_KEYS.has(k));
};

class AuthError extends Error {}

export function startIngest(opts: IngestOpts): { stop(): void } {
  const { minMs, maxMs } = opts.backoff ?? { minMs: 1000, maxMs: 30000 };
  const { attempts, delayMs } = opts.dbRetry ?? { attempts: 3, delayMs: 20 };
  let stopped = false;
  const conns = new Set<RespConnection>();
  let wake: (() => void) | null = null;
  let lastRecordTs: number | null = null;
  let backlogDrained = 0;
  let badMessages = 0;
  let ignoredMessages = 0;
  const badReasons: Record<string, number> = {};
  const lastWarn = new Map<string, number>();
  let dbErrors = 0;
  let sessionOk = false;
  let dbFailed = false;
  let state: IngestState['state'] = 'connecting';

  const emit = (s: IngestState['state']) => {
    state = s;
    if (stopped) return;
    try {
      opts.onState({ state, lastRecordTs, backlogDrained, badMessages, badReasons: { ...badReasons }, ignoredMessages, dbErrors });
    } catch {
      // a failing observer must not break ingest
    }
  };

  /** Open a connection and track it immediately so stop() can close it at any point. */
  async function connect(): Promise<RespConnection> {
    if (stopped) throw new Error('stopped');
    const c = await RespConnection.open(opts.host, opts.port);
    conns.add(c);
    c.onClose(() => conns.delete(c));
    if (stopped) {
      c.close();
      throw new Error('stopped');
    }
    return c;
  }

  type Outcome = 'inserted' | 'duplicate' | 'bad' | 'ignored' | 'db_error';

  // Never throws: a throw inside the RESP onMessage callback would drop the rest of the frame batch.
  async function ingestPayload(payload: string): Promise<Outcome> {
    let rec;
    let reason = '';
    try {
      const parsed: unknown = JSON.parse(payload);
      if (isControlMessage(parsed)) {
        ignoredMessages++;
        return 'ignored';
      }
      rec = scrubRecord(parsed);
      if (!rec) {
        const keys =
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? Object.keys(parsed).slice(0, 20).map(cleanKey).join(',')
            : Array.isArray(parsed) ? 'array' : typeof parsed;
        reason = `rejected by scrub (keys: ${keys})`;
      }
    } catch (e) {
      rec = null;
      reason = `parse failure: ${e instanceof Error ? e.name : 'error'}`;
    }
    if (!rec) {
      badMessages++;
      if (!(reason in badReasons) && Object.keys(badReasons).length >= MAX_REASONS) reason = 'other';
      badReasons[reason] = (badReasons[reason] ?? 0) + 1;
      const now = Date.now();
      if (now - (lastWarn.get(reason) ?? -Infinity) >= 60_000) {
        lastWarn.set(reason, now);
        console.warn(`ingest: bad usage message: ${reason}`);
      }
      return 'bad';
    }
    for (let i = 1; ; i++) {
      try {
        const inserted = opts.db.insertExecution(rec);
        if (lastRecordTs === null || rec.ts > lastRecordTs) lastRecordTs = rec.ts;
        return inserted ? 'inserted' : 'duplicate';
      } catch {
        if (i >= attempts) {
          dbErrors++;
          return 'db_error';
        }
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const t = setTimeout(done, ms);
      function done() {
        wake = null;
        resolve();
      }
      wake = () => {
        clearTimeout(t);
        done();
      };
    });

  async function session(): Promise<void> {
    // 1. Subscribe first so nothing published during the drain is missed.
    const sub = await connect();
    const closed = new Promise<void>((resolve) => sub.onClose(resolve));
    try {
      try {
        await sub.auth(opts.key);
      } catch (err) {
        if (stopped) throw err;
        throw new AuthError(err instanceof Error ? err.message : String(err));
      }
      await sub.subscribe(CHANNEL, (p) => {
        const before = badMessages + ignoredMessages + dbErrors;
        void ingestPayload(p).then(() => {
          if (badMessages + ignoredMessages + dbErrors !== before) emit(state);
        });
      });
      if (stopped) return;
      emit('subscribed');
      sessionOk = true;

      // 2. Drain the backlog on a second connection. LPOP is destructive, so never pop after stop
      // or after a DB failure (leave the remainder queued in the proxy).
      const p = await connect();
      try {
        await p.auth(opts.key);
        let size = BATCH;
        while (!stopped) {
          // Probe before every pop: if the DB is not writable, popped records would be lost, so
          // leave them queued in the proxy.
          try {
            opts.db.probeWritable();
          } catch {
            dbErrors++;
            emit('subscribed');
            dbFailed = true;
            throw new Error('database not writable; skipping backlog drain');
          }
          const batch = await p.lpop(CHANNEL, size);
          if (batch.length === 0) break;
          let failed = false;
          for (const payload of batch) {
            const r = await ingestPayload(payload);
            if (r === 'inserted') backlogDrained++;
            else if (r === 'db_error') failed = true;
          }
          emit('subscribed');
          if (failed) {
            // After a DB error pop one record at a time so at most one in-flight record is at risk.
            if (size === 1) {
              dbFailed = true;
              throw new Error('database error while draining backlog');
            }
            size = 1;
          }
        }
      } finally {
        p.close();
      }
      if (stopped) return;
      emit('subscribed');
      // 3. Stay until the subscription connection drops.
      await closed;
    } finally {
      sub.close();
    }
  }

  (async () => {
    let delay = minMs;
    while (!stopped) {
      sessionOk = false;
      dbFailed = false;
      emit('connecting');
      let wait: number;
      try {
        await session();
        wait = sessionOk ? minMs : delay;
      } catch (err) {
        if (stopped) break;
        if (err instanceof AuthError) {
          emit('auth_failed');
          wait = maxMs;
        } else {
          emit('disconnected');
          wait = sessionOk && !dbFailed ? minMs : delay;
        }
      }
      if (stopped) break;
      if ((state as IngestState['state']) === 'subscribed') emit('disconnected');
      delay = sessionOk && !dbFailed ? minMs : Math.min(maxMs, delay * 2);
      await sleep(wait);
    }
  })();

  return {
    stop() {
      stopped = true;
      for (const c of [...conns]) c.close();
      wake?.();
    },
  };
}
