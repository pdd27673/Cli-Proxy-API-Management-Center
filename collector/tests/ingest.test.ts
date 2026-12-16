import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type Db } from '../src/db';
import { startIngest, type IngestState } from '../src/ingest';
import { RespParser } from '../src/resp';
import { hasControlChars } from '../src/scrub';

type Sock = { write(data: string): number; end(): void; data: { id: number } };
type Handler = (cmd: string[], sock: Sock, log: Log[]) => void;
type Log = { conn: number; cmd: string[] };

const bulk = (s: string) => `$${Buffer.byteLength(s)}\r\n${s}\r\n`;
const arr = (items: string[]) => `*${items.length}\r\n${items.map(bulk).join('')}`;
const rec = (id: string, ts = '2026-12-15T10:00:00Z') =>
  JSON.stringify({ execution_id: id, timestamp: ts, provider: 'codex', tokens: { input_tokens: 1 } });

let server: import('bun').TCPSocketListener<unknown> | null = null;
let closedConns: number[] = [];
let stops: Array<() => void> = [];
let dbs: Db[] = [];

function startServer(handler: Handler): { port: number; log: Log[] } {
  const log: Log[] = [];
  const parsers = new WeakMap<object, RespParser>();
  let nextId = 0;
  server = Bun.listen<{ id: number }>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(sock) {
        sock.data = { id: nextId++ };
      },
      close(sock) {
        closedConns.push(sock.data.id);
      },
      data(sock, data) {
        let p = parsers.get(sock);
        if (!p) parsers.set(sock, (p = new RespParser()));
        for (const v of p.push(new Uint8Array(data))) {
          if (!Array.isArray(v)) continue;
          const cmd = v as string[];
          log.push({ conn: sock.data.id, cmd });
          handler(cmd, sock as unknown as Sock, log);
        }
      },
    },
  });
  return { port: server!.port, log };
}

function newDb(): Db {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'ingest-')), 'c.db'));
  dbs.push(db);
  return db;
}

async function until(cond: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout waiting for condition');
    await Bun.sleep(5);
  }
}

afterEach(() => {
  for (const s of stops) s();
  stops = [];
  closedConns = [];
  server?.stop(true);
  server = null;
  dbs = [];
});


describe('startIngest', () => {
  test('subscribes before draining', async () => {
    const backlog = [rec('b1'), rec('b2')];
    const { port, log } = startServer((cmd, sock) => {
      if (cmd[0] === 'AUTH') sock.write('+OK\r\n');
      else if (cmd[0] === 'SUBSCRIBE') sock.write(`*3\r\n${bulk('subscribe')}${bulk('usage')}:1\r\n`);
      else if (cmd[0] === 'LPOP') {
        const batch = backlog.splice(0, 500);
        sock.write(batch.length ? arr(batch) : '$-1\r\n');
      }
    });
    const db = newDb();
    const states: IngestState[] = [];
    const h = startIngest({ host: '127.0.0.1', port, key: 'k', db, onState: (s) => states.push(s) });
    stops.push(h.stop);
    await until(() => log.filter((l) => l.cmd[0] === 'LPOP').length >= 2);
    await Bun.sleep(20);

    const byConn = new Map<number, string[]>();
    for (const l of log) byConn.set(l.conn, [...(byConn.get(l.conn) ?? []), l.cmd.join(' ')]);
    const [a, b] = [...byConn.values()];
    expect(a).toEqual(['AUTH k', 'SUBSCRIBE usage']);
    expect(b).toEqual(['AUTH k', 'LPOP usage 500', 'LPOP usage 500']);
    // subscribe was written before the drain connection's first command
    expect(log.findIndex((l) => l.cmd[0] === 'SUBSCRIBE')).toBeLessThan(
      log.findIndex((l) => l.cmd[0] === 'LPOP'),
    );
    expect(states.some((s) => s.state === 'subscribed')).toBe(true);
    expect(states.at(-1)!.lastRecordTs).toBe(Date.parse('2026-12-15T10:00:00Z'));
  });

  test('dedupes a record seen both live and in backlog; bad messages do not stop ingest', async () => {
    const backlog = [rec('dup'), 'not json', rec('tail')];
    const { port } = startServer((cmd, sock) => {
      if (cmd[0] === 'AUTH') sock.write('+OK\r\n');
      else if (cmd[0] === 'SUBSCRIBE') {
        sock.write(`*3\r\n${bulk('subscribe')}${bulk('usage')}:1\r\n`);
        // live frames: dup, garbage, then another valid one in the same write
        const m = (p: string) => `*3\r\n${bulk('message')}${bulk('usage')}${bulk(p)}`;
        sock.write(m(rec('dup')) + m('{{{') + m(rec('live')));
      } else if (cmd[0] === 'LPOP') {
        const batch = backlog.splice(0, 500);
        sock.write(batch.length ? arr(batch) : '$-1\r\n');
      }
    });
    const db = newDb();
    const states: IngestState[] = [];
    const h = startIngest({ host: '127.0.0.1', port, key: 'k', db, onState: (s) => states.push(s) });
    stops.push(h.stop);
    await until(() => states.some((s) => s.backlogDrained >= 1));
    await Bun.sleep(50);
    for (const id of ['dup', 'tail', 'live']) expect(db.insertExecution(fake(id))).toBe(false);
  });

  test('reconnects after server closes socket and drains again', async () => {
    let subs = 0;
    const backlogs: string[][] = [[rec('r1')], [rec('r2')]];
    const { port, log } = startServer((cmd, sock) => {
      if (cmd[0] === 'AUTH') sock.write('+OK\r\n');
      else if (cmd[0] === 'SUBSCRIBE') {
        sock.write(`*3\r\n${bulk('subscribe')}${bulk('usage')}:1\r\n`);
        if (subs++ === 0) setTimeout(() => sock.end(), 30);
      } else if (cmd[0] === 'LPOP') {
        const b = (backlogs[Math.max(0, subs - 1)] ?? []).splice(0, 500);
        sock.write(b.length ? arr(b) : '$-1\r\n');
      }
    });
    const db = newDb();
    const states: IngestState[] = [];
    const h = startIngest({
      host: '127.0.0.1',
      port,
      key: 'k',
      db,
      onState: (s) => states.push(s),
      backoff: { minMs: 10, maxMs: 40 },
    });
    stops.push(h.stop);
    await until(() => log.filter((l) => l.cmd[0] === 'SUBSCRIBE').length >= 2);
    await until(() => states.at(-1)!.backlogDrained >= 2);
    expect(states.some((s) => s.state === 'disconnected')).toBe(true);
    expect(db.insertExecution(fake('r1'))).toBe(false);
    expect(db.insertExecution(fake('r2'))).toBe(false);
  });

  test('AUTH error sets auth_failed and retries at maxMs without throwing', async () => {
    const stamps: number[] = [];
    const { port } = startServer((cmd, sock) => {
      if (cmd[0] === 'AUTH') {
        stamps.push(Date.now());
        sock.write('-ERR invalid password\r\n');
      }
    });
    const states: IngestState[] = [];
    const h = startIngest({
      host: '127.0.0.1',
      port,
      key: 'secret-key',
      db: newDb(),
      onState: (s) => states.push(s),
      backoff: { minMs: 5, maxMs: 80 },
    });
    stops.push(h.stop);
    await until(() => stamps.length >= 2);
    expect(states.some((s) => s.state === 'auth_failed')).toBe(true);
    expect(stamps[1]! - stamps[0]!).toBeGreaterThanOrEqual(70);
  });

  test('stop() ends the loop', async () => {
    const { port, log } = startServer((cmd, sock) => {
      if (cmd[0] === 'AUTH') sock.write('-ERR nope\r\n');
    });
    const h = startIngest({
      host: '127.0.0.1',
      port,
      key: 'k',
      db: newDb(),
      onState: () => {},
      backoff: { minMs: 5, maxMs: 20 },
    });
    await until(() => log.length >= 1);
    h.stop();
    await Bun.sleep(30);
    const n = log.length;
    await Bun.sleep(80);
    expect(log.length).toBe(n);
  });
});

describe('stop and failure handling', () => {
  test('stop() mid-drain sends no further LPOP and closes the drain connection', async () => {
    let lpops = 0;
    const { port, log } = startServer((cmd, sock) => {
      if (cmd[0] === 'AUTH') sock.write('+OK\r\n');
      else if (cmd[0] === 'SUBSCRIBE') sock.write(`*3\r\n${bulk('subscribe')}${bulk('usage')}:1\r\n`);
      else if (cmd[0] === 'LPOP') {
        if (lpops++ === 0) sock.write(arr([rec('m1')]));
        else setTimeout(() => { try { sock.write('$-1\r\n'); } catch { /* socket already closed */ } }, 300);
      }
    });
    const h = startIngest({ host: '127.0.0.1', port, key: 'k', db: newDb(), onState: () => {} });
    await until(() => log.filter((l) => l.cmd[0] === 'LPOP').length >= 2);
    const drainConn = log.find((l) => l.cmd[0] === 'LPOP')!.conn;
    h.stop();
    await until(() => closedConns.includes(drainConn));
    await Bun.sleep(400);
    expect(log.filter((l) => l.cmd[0] === 'LPOP').length).toBe(2);
    await until(() => closedConns.length >= 2);
  });

  test('bad payloads are counted by reason and logged without values, at most once a minute per reason', async () => {
    const secret = JSON.stringify({ secret_key: 'sk-secret', other: 'sk-secret' });
    const backlog = ['{not json sk-secret', secret, secret, JSON.stringify([1, 'sk-secret'])];
    const { port } = startServer((cmd, sock) => {
      if (cmd[0] === 'AUTH') sock.write('+OK\r\n');
      else if (cmd[0] === 'SUBSCRIBE') sock.write(`*3\r\n${bulk('subscribe')}${bulk('usage')}:1\r\n`);
      else if (cmd[0] === 'LPOP') {
        const b = backlog.splice(0, Number(cmd[2]));
        sock.write(b.length ? arr(b) : '$-1\r\n');
      }
    });
    const lines: string[] = [];
    const orig = console.warn;
    console.warn = (...a: unknown[]) => { lines.push(a.join(' ')); };
    const states: IngestState[] = [];
    try {
      const h = startIngest({ host: '127.0.0.1', port, key: 'k', db: newDb(), onState: (s) => states.push(s) });
      stops.push(h.stop);
      await until(() => (states.at(-1)?.badMessages ?? 0) >= 4);
    } finally {
      console.warn = orig;
    }
    const last = states.at(-1)!;
    expect(last.badMessages).toBe(4);
    const reasons = Object.entries(last.badReasons);
    expect(reasons.reduce((n, [, c]) => n + c, 0)).toBe(4);
    expect(reasons.length).toBeLessThanOrEqual(3);
    expect(lines.length).toBe(reasons.length);
    for (const l of lines) expect(l).not.toContain('sk-secret');
    expect(lines.some((l) => l.includes('secret_key'))).toBe(true); // keys (truncated) may appear
  });

  test('proxy control messages are ignored silently, not counted as bad', async () => {
    const backlog = [
      JSON.stringify({ support_refresh: { at: 1 } }),
      JSON.stringify({ refresh: { at: 2 } }), // seen live as "keys: refresh"
      JSON.stringify({ support_refresh: true, secret_key: 'x' }), // mixed keys: still bad
      '{not json',
    ];
    const { port } = startServer((cmd, sock) => {
      if (cmd[0] === 'AUTH') sock.write('+OK\r\n');
      else if (cmd[0] === 'SUBSCRIBE') sock.write(`*3\r\n${bulk('subscribe')}${bulk('usage')}:1\r\n`);
      else if (cmd[0] === 'LPOP') {
        const b = backlog.splice(0, Number(cmd[2]));
        sock.write(b.length ? arr(b) : '$-1\r\n');
      }
    });
    const orig = console.warn;
    const lines: string[] = [];
    console.warn = (...a: unknown[]) => { lines.push(a.join(' ')); };
    const states: IngestState[] = [];
    try {
      const h = startIngest({ host: '127.0.0.1', port, key: 'k', db: newDb(), onState: (s) => states.push(s) });
      stops.push(h.stop);
      await until(() => (states.at(-1)?.badMessages ?? 0) >= 2);
    } finally {
      console.warn = orig;
    }
    const last = states.at(-1)!;
    expect(last.ignoredMessages).toBe(2);
    expect(last.badMessages).toBe(2);
    expect(Object.keys(last.badReasons).some((r) => r.includes('support_refresh') && !r.includes('secret_key'))).toBe(false);
    expect(lines.every((l) => !l.includes('{"support_refresh"'))).toBe(true);
  });

  async function runBad(payloads: string[], want: number) {
    const backlog = [...payloads];
    const { port } = startServer((cmd, sock) => {
      if (cmd[0] === 'AUTH') sock.write('+OK\r\n');
      else if (cmd[0] === 'SUBSCRIBE') sock.write(`*3\r\n${bulk('subscribe')}${bulk('usage')}:1\r\n`);
      else if (cmd[0] === 'LPOP') {
        const b = backlog.splice(0, Number(cmd[2]));
        sock.write(b.length ? arr(b) : '$-1\r\n');
      }
    });
    const lines: string[] = [];
    const orig = console.warn;
    console.warn = (...a: unknown[]) => { lines.push(a.join(' ')); };
    const states: IngestState[] = [];
    try {
      const h = startIngest({ host: '127.0.0.1', port, key: 'k', db: newDb(), onState: (s) => states.push(s) });
      stops.push(h.stop);
      await until(() => (states.at(-1)?.badMessages ?? 0) >= want);
    } finally {
      console.warn = orig;
    }
    return { state: states.at(-1)!, lines };
  }

  test('bad reason: 500-char control-char key is truncated and sanitised, no values logged', async () => {
    const key = 'a\u0007\nb' + 'k'.repeat(496);
    const { state, lines } = await runBad([JSON.stringify({ [key]: 'sk-secret', ok: 'sk-secret' })], 1);
    const reasons = Object.keys(state.badReasons);
    expect(reasons.length).toBe(1);
    for (const text of [...reasons, ...lines]) {
      expect(hasControlChars(text)).toBe(false);
      expect(text).not.toContain('sk-secret');
    }
    const keysPart = /keys: (.*)\)/.exec(reasons[0]!)![1]!;
    for (const k of keysPart.split(',')) expect(k.length).toBeLessThanOrEqual(40);
    expect(keysPart.split(',')[0]).toBe('ab' + 'k'.repeat(38));
    expect(lines.length).toBe(1);
  });

  test('bad reason: 100 distinct key sets are capped at 21 reasons, counts sum to 100, warns bounded', async () => {
    const payloads = Array.from({ length: 100 }, (_, i) => JSON.stringify({ [`key${i}`]: 'sk-secret' }));
    const { state, lines } = await runBad(payloads, 100);
    const counts = Object.values(state.badReasons);
    expect(Object.keys(state.badReasons).length).toBeLessThanOrEqual(21);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(100);
    expect(state.badReasons['other']).toBe(80);
    expect(lines.length).toBeLessThanOrEqual(21);
    for (const l of lines) expect(l).not.toContain('sk-secret');
  });

  test('stop() while AUTH is pending closes the socket', async () => {
    const { port, log } = startServer(() => {});
    const h = startIngest({ host: '127.0.0.1', port, key: 'k', db: newDb(), onState: () => {} });
    await until(() => log.length >= 1);
    h.stop();
    await until(() => closedConns.length >= 1);
    await Bun.sleep(30);
    expect(log.length).toBe(1);
  });

  test('insert failure is counted as dbErrors, not badMessages, and draining stops', async () => {
    const backlog = [rec('x1'), rec('x2')];
    const { port, log } = startServer((cmd, sock) => {
      if (cmd[0] === 'AUTH') sock.write('+OK\r\n');
      else if (cmd[0] === 'SUBSCRIBE') sock.write(`*3\r\n${bulk('subscribe')}${bulk('usage')}:1\r\n`);
      else if (cmd[0] === 'LPOP') {
        const b = backlog.splice(0, 500);
        sock.write(b.length ? arr(b) : '$-1\r\n');
      }
    });
    const real = newDb();
    let tries = 0;
    const db = { ...real, insertExecution: () => { tries++; throw new Error('SQLITE_BUSY'); } } as Db;
    const states: IngestState[] = [];
    const h = startIngest({
      host: '127.0.0.1', port, key: 'k', db, onState: (s) => states.push(s),
      backoff: { minMs: 5000, maxMs: 5000 }, dbRetry: { attempts: 2, delayMs: 1 },
    });
    stops.push(h.stop);
    await until(() => states.some((s) => s.dbErrors >= 2));
    const last = states.at(-1)!;
    expect(last.dbErrors).toBe(2);
    expect(last.badMessages).toBe(0);
    expect(tries).toBe(4);
    await until(() => log.filter((l) => l.cmd[0] === 'LPOP').length >= 2);
    // first batch of 500 attempted, then single pops (size 1) until the queue is empty
    expect(log.filter((l) => l.cmd[0] === 'LPOP').length).toBe(2);
    expect(log.filter((l) => l.cmd[0] === 'LPOP')[1]!.cmd).toEqual(['LPOP', 'usage', '1']);
  });

  test('persistent db failure: pops stay bounded across reconnects and dbErrors is surfaced', async () => {
    const backlog = Array.from({ length: 50 }, (_, i) => rec(`p${i}`));
    const { port, log } = startServer((cmd, sock) => {
      if (cmd[0] === 'AUTH') sock.write('+OK\r\n');
      else if (cmd[0] === 'SUBSCRIBE') sock.write(`*3\r\n${bulk('subscribe')}${bulk('usage')}:1\r\n`);
      else if (cmd[0] === 'LPOP') {
        const b = backlog.splice(0, Number(cmd[2]));
        sock.write(b.length ? arr(b) : '$-1\r\n');
      }
    });
    const boom = () => { throw new Error('SQLITE_IOERR'); };
    const db = { ...newDb(), insertExecution: boom, probeWritable: boom } as Db;
    const states: IngestState[] = [];
    const h = startIngest({
      host: '127.0.0.1', port, key: 'k', db, onState: (s) => states.push(s),
      backoff: { minMs: 10, maxMs: 40 }, dbRetry: { attempts: 1, delayMs: 1 },
    });
    stops.push(h.stop);
    await Bun.sleep(300);
    expect(log.filter((l) => l.cmd[0] === 'LPOP').length).toBeLessThanOrEqual(2);
    expect(backlog.length).toBe(50);
    expect(states.at(-1)!.dbErrors).toBeGreaterThan(0);
    expect(states.at(-1)!.badMessages).toBe(0);
    // backoff grew rather than resetting to minMs: far fewer sessions than 300ms/10ms
    expect(log.filter((l) => l.cmd[0] === 'SUBSCRIBE').length).toBeLessThan(15);
  });
});

function fake(id: string) {
  // minimal StoredExecution for duplicate probing
  return {
    execution_id: id, trace_id: null, ts: 0, provider: null, auth_id: null, auth_index: null,
    model: null, alias: null, response_model: null, endpoint: null, session_id: null,
    parent_session_id: null, user_agent: null, latency_ms: null, ttft_ms: null, failed: 0,
    fail_status: null, fail_code: null, fail_body: null, retry_after_ms: null, input_tokens: 0,
    output_tokens: 0, reasoning_tokens: 0, cached_tokens: 0, cache_read_tokens: 0,
    cache_creation_tokens: 0, reasoning_effort: null, service_tier: null, cost_details_json: null,
    raw_json: '{}',
  };
}
