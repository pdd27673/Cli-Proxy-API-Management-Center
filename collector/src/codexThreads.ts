import { chmodSync } from 'node:fs';
import { Database } from 'bun:sqlite';

const QUALIFY = `model_provider IN ('openai','openai_token_sharing') AND archived = 0`;

export interface BypassingThread {
  id: string;
  title: string;
  cwd: string;
  model_provider: string;
  updated_at: number;
}

export interface BypassingThreads {
  total: number;
  byProvider: Record<string, number>;
  threads: BypassingThread[];
}

/** Fast count-only summary of bypassing Codex threads (avoids transferring all thread rows). */
export function countBypassingThreads(dbPath: string): BypassingThreads {
  const db = new Database(dbPath, { readonly: true });
  try {
    db.run('PRAGMA busy_timeout = 5000');
    const rows = db
      .query(
        `SELECT model_provider, COUNT(*) AS n FROM threads
         WHERE ${QUALIFY} GROUP BY model_provider`
      )
      .all() as { model_provider: string; n: number }[];
    const byProvider: Record<string, number> = {};
    let total = 0;
    for (const r of rows) {
      byProvider[r.model_provider] = r.n;
      total += r.n;
    }
    return { total, byProvider, threads: [] };
  } finally {
    db.close();
  }
}

/** Read-only listing of non-archived Codex threads not routed through the proxy. */
export function listBypassingThreads(dbPath: string): BypassingThreads {
  const db = new Database(dbPath, { readonly: true });
  try {
    db.run('PRAGMA busy_timeout = 5000');
    const threads = db
      .query(
        `SELECT id, title, cwd, model_provider, updated_at FROM threads
         WHERE ${QUALIFY} ORDER BY updated_at DESC, id`
      )
      .all() as BypassingThread[];
    const byProvider: Record<string, number> = {};
    for (const t of threads) byProvider[t.model_provider] = (byProvider[t.model_provider] ?? 0) + 1;
    return { total: threads.length, byProvider, threads };
  } finally {
    db.close();
  }
}

function stamp(d: Date): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return (
    p(d.getFullYear(), 4) + p(d.getMonth() + 1) + p(d.getDate()) +
    p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
  );
}

/**
 * Back up the DB (VACUUM INTO), then switch the selected qualifying threads to
 * the cliproxy provider in one transaction. Throws before any change if the
 * backup fails.
 */
export function switchThreadsToProxy(
  dbPath: string,
  ids: string[] | 'all',
  now: Date
): { backup: string; changed: number } {
  const backup = `${dbPath}.bak.${stamp(now)}`;
  const db = new Database(dbPath);
  try {
    db.run('PRAGMA busy_timeout = 5000');
    db.query('VACUUM INTO ?').run(backup);
    // Backup holds conversation metadata: restrict it, and abort before any change if that fails.
    chmodSync(backup, 0o600);
    let changed = 0;
    const tx = db.transaction(() => {
      if (ids === 'all') {
        changed = db
          .query(`UPDATE threads SET model_provider = 'cliproxy' WHERE ${QUALIFY}`)
          .run().changes;
      } else if (ids.length > 0) {
        const stmt = db.query(
          `UPDATE threads SET model_provider = 'cliproxy' WHERE id = ? AND ${QUALIFY}`
        );
        for (const id of ids) changed += stmt.run(id).changes;
      }
    });
    tx.immediate();
    return { backup, changed };
  } finally {
    db.close();
  }
}

