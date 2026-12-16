import { statSync } from 'node:fs';
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listBypassingThreads, switchThreadsToProxy } from '../src/codexThreads';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'codex-threads-'));
  dirs.push(dir);
  const path = join(dir, 'state_5.sqlite');
  const db = new Database(path);
  db.run(`CREATE TABLE threads(
    id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, source TEXT NOT NULL, model_provider TEXT NOT NULL,
    cwd TEXT NOT NULL, title TEXT NOT NULL, sandbox_policy TEXT NOT NULL,
    approval_mode TEXT NOT NULL, tokens_used INTEGER NOT NULL DEFAULT 0,
    has_user_event INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
    archived_at INTEGER)`);
  const rows: [string, string, number, number][] = [
    ['a', 'openai', 0, 10],
    ['b', 'openai', 0, 20],
    ['c', 'openai_token_sharing', 0, 30],
    ['d', 'openai', 1, 40],
    ['e', 'cliproxy', 0, 50],
  ];
  for (const [id, prov, arch, upd] of rows) {
    db.run(
      `INSERT INTO threads(id,rollout_path,created_at,updated_at,source,model_provider,cwd,title,sandbox_policy,approval_mode,archived)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      [id, '/r', 1, upd, 'cli', prov, '/w/' + id, 'T' + id, 'x', 'y', arch]
    );
  }
  db.close();
  return path;
}

function providers(path: string): Record<string, string> {
  const db = new Database(path, { readonly: true });
  const out: Record<string, string> = {};
  for (const r of db.query('SELECT id, model_provider p FROM threads').all() as { id: string; p: string }[]) out[r.id] = r.p;
  db.close();
  return out;
}

describe('codexThreads', () => {
  test('lists non-archived bypassing threads with counts', () => {
    const r = listBypassingThreads(fixture());
    expect(r.total).toBe(3);
    expect(r.byProvider).toEqual({ openai: 2, openai_token_sharing: 1 });
    expect(r.threads.map((t) => t.id).sort()).toEqual(['a', 'b', 'c']);
    expect(r.threads[0]).toEqual({
      id: 'c', title: 'Tc', cwd: '/w/c', model_provider: 'openai_token_sharing', updated_at: 30,
    });
  });

  test('switch changes only selected ids, backs up first', () => {
    const path = fixture();
    const res = switchThreadsToProxy(path, ['a', 'c', 'd', 'e'], new Date(2026, 11, 15, 9, 8, 7));
    expect(res.backup).toBe(`${path}.bak.20261215090807`);
    expect(res.changed).toBe(2);
    expect(existsSync(res.backup)).toBe(true);
    expect(providers(res.backup).a).toBe('openai');
    expect(providers(path)).toEqual({
      a: 'cliproxy', b: 'openai', c: 'cliproxy', d: 'openai', e: 'cliproxy',
    });
  });

  test('backup is mode 0600', () => {
    const path = fixture();
    const res = switchThreadsToProxy(path, ['a'], new Date(2026, 5, 1, 1, 2, 3));
    expect(statSync(res.backup).mode & 0o777).toBe(0o600);
  });

  test('"all" switches every qualifying row, leaving archived', () => {
    const path = fixture();
    const res = switchThreadsToProxy(path, 'all', new Date(2026, 0, 2, 3, 4, 5));
    expect(res.changed).toBe(3);
    expect(providers(path).d).toBe('openai');
    expect(providers(path).b).toBe('cliproxy');
  });

  test('aborts without changes when backup fails', () => {
    const path = fixture();
    // pre-existing backup file makes VACUUM INTO fail
    const now = new Date(2026, 0, 2, 3, 4, 5);
    switchThreadsToProxy(path, ['a'], now);
    expect(() => switchThreadsToProxy(path, 'all', now)).toThrow();
    expect(providers(path).b).toBe('openai');
  });
});
