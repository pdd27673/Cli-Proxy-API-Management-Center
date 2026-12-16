import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type Db, type Snapshot } from '../src/db';
import { scrubRecord } from '../src/scrub';

const DAY = 86_400_000;
const dirs: string[] = [];
const dbs: Db[] = [];

function fresh(): { db: Db; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'collector-db-'));
  dirs.push(dir);
  const path = join(dir, 'c.db');
  const db = openDb(path);
  dbs.push(db);
  return { db, path };
}

function exec(id: string, tsMs: number, extra: Record<string, unknown> = {}) {
  return scrubRecord({
    execution_id: id,
    timestamp: new Date(tsMs).toISOString(),
    provider: 'codex',
    auth_id: 'a1',
    auth_index: 'i1',
    model: 'gpt-5',
    endpoint: '/v1/responses',
    latency_ms: 100,
    failed: false,
    tokens: { input_tokens: 10, output_tokens: 5 },
    ...extra,
  })!;
}

afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('Db', () => {
  test('uses WAL and migrations are idempotent across reopen', () => {
    const { db, path } = fresh();
    expect(db.pragma('journal_mode')).toBe('wal');
    db.insertExecution(exec('e1', Date.now()));
    db.close();
    const again = openDb(path);
    dbs.push(again);
    expect(again.countExecutions()).toBe(1);
  });

  test('insertExecution returns false on duplicate execution_id', () => {
    const { db } = fresh();
    expect(db.insertExecution(exec('e1', Date.now()))).toBe(true);
    expect(db.insertExecution(exec('e1', Date.now()))).toBe(false);
    expect(db.countExecutions()).toBe(1);
  });

  test('insertRejection dedupes on log_name', () => {
    const { db } = fresh();
    const r = {
      log_name: 'error-1.log',
      ts: 1,
      endpoint: '/v1/x',
      model: 'm',
      status: 400,
      code: 'c',
      message: 'msg',
      session_id: null,
    };
    expect(db.insertRejection(r)).toBe(true);
    expect(db.insertRejection(r)).toBe(false);
  });

  test('prune deletes executions older than 90 days but keeps daily_rollups', () => {
    const { db } = fresh();
    const now = Date.parse('2026-12-15T12:00:00Z');
    db.insertExecution(exec('old', now - 100 * DAY));
    db.insertExecution(exec('new', now - 1 * DAY));
    db.rollupDay('2026-09-06');
    expect(db.rollups('2026-09-06').length).toBe(1);
    db.prune(now, 90);
    expect(db.countExecutions()).toBe(1);
    expect(db.rollups('2026-09-06').length).toBe(1);
    // rolling up a fully pruned day must not wipe its rollup
    db.rollupDay('2026-09-06');
    expect(db.rollups('2026-09-06').length).toBe(1);
  });

  test('prune boundary day is kept whole so a re-rollup never undercounts', () => {
    const { db } = fresh();
    const now = Date.parse('2026-12-15T12:00:00Z');
    // raw cutoff = 2026-09-16T12:00Z (BST day 2026-09-16); one row before it, one after, same local day
    db.insertExecution(exec('early', Date.parse('2026-09-16T05:00:00Z')));
    db.insertExecution(exec('late', Date.parse('2026-09-16T15:00:00Z')));
    db.insertExecution(exec('older', Date.parse('2026-09-15T12:00:00Z')));
    db.rollupDay('2026-09-16');
    expect(db.rollups('2026-09-16')[0]?.requests).toBe(2);
    db.prune(now, 90);
    expect(db.countExecutions()).toBe(2);
    db.rollupDay('2026-09-16');
    expect(db.rollups('2026-09-16')[0]?.requests).toBe(2);
  });

  test('latestSnapshotAt returns the newest snapshot at or before ts', () => {
    const { db } = fresh();
    const snap = (ts: number): Snapshot => ({ ts, credentials: [] });
    db.insertSnapshot(snap(100));
    db.insertSnapshot(snap(200));
    db.insertSnapshot(snap(300));
    expect(db.latestSnapshotAt(250)?.ts).toBe(200);
    expect(db.latestSnapshotAt(300)?.ts).toBe(300);
    expect(db.latestSnapshotAt(50)).toBeNull();
  });

  test('prices round-trip and setPrices replaces', () => {
    const { db } = fresh();
    const p = { model_pattern: 'gpt-5*', input: 1, cached_input: 0.1, cache_write: 0, output: 8, effective_from: 0 };
    db.setPrices([p]);
    expect(db.prices()).toEqual([p]);
    db.setPrices([]);
    expect(db.prices()).toEqual([]);
  });

  test('logCooldownReset stores a row', () => {
    const { db } = fresh();
    db.logCooldownReset({ ts: 5, auth_id: 'a1', auth_index: 'i1', model_key: 'm', note: 'x' });
    db.logCooldownReset({ ts: 6, auth_index: 'i2', reason: 'quota_back', left: 0.75 });
    expect(db.countCooldownResets()).toBe(2);
    const rows = db.cooldownResets();
    expect(rows[1]).toEqual({
      ts: 6,
      auth_id: null,
      auth_index: 'i2',
      model_key: null,
      note: null,
      reason: 'quota_back',
      left: 0.75,
    });
  });

  test('rollupDay aggregates by Europe/London local day and accepts a client labeler', () => {
    const { db } = fresh();
    // 2026-07-01 BST: local day starts 2026-06-30T23:00Z
    db.insertExecution(exec('in1', Date.parse('2026-06-30T23:30:00Z')));
    db.insertExecution(exec('in2', Date.parse('2026-07-01T10:00:00Z'), { failed: true }));
    db.insertExecution(exec('out', Date.parse('2026-07-01T23:30:00Z')));
    db.rollupDay('2026-07-01');
    const rows = db.rollups('2026-07-01');
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ client: 'unknown', requests: 2, failed: 1, input_tokens: 20 });
    db.rollupDay('2026-07-01', (e) => (e.failed ? 'bad' : 'good'));
    expect(
      db
        .rollups('2026-07-01')
        .map((r) => r.client)
        .sort()
    ).toEqual(['bad', 'good']);
  });
});

test('rejections user_agent/originator columns migrate idempotently and round-trip', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'collector-mig-')), 'old.db');
  const old = new Database(path, { create: true });
  old.exec('CREATE TABLE rejections (log_name TEXT PRIMARY KEY, ts INTEGER NOT NULL, endpoint TEXT, model TEXT, status INTEGER, code TEXT, message TEXT, session_id TEXT)');
  old.close();
  openDb(path);
  const db = openDb(path);
  const r = { log_name: 'm.log', ts: 1, endpoint: null, model: null, status: 400, code: null, message: null, session_id: null, user_agent: 'curl/8', originator: 'T3 Code' };
  expect(db.insertRejection(r)).toBe(true);
  expect(db.rejectionByLogName('m.log')).toMatchObject({ user_agent: 'curl/8', originator: 'T3 Code' });
});
