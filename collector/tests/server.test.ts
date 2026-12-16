import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { validateConfig } from '../src/config';
import { createHandler, startServer, type ServerDeps } from '../src/server';
import { scrubFailBody } from '../src/scrub';
import { freshDb, mkExec } from './helpers';

const KEY = 'test-collector-key';
const auth = { Authorization: `Bearer ${KEY}` };

function deps(over: Partial<ServerDeps> = {}): ServerDeps {
  return {
    db: freshDb(),
    key: KEY,
    upstream: 'http://127.0.0.1:1',
    codexDbPath: join(mkdtempSync(join(tmpdir(), 'cx-')), 'state.sqlite'),
    distDir: join(tmpdir(), 'no-such-dist'),
    status: { ingest: null, rejectionsPolledAt: null, snapshotAt: null },
    now: () => Date.parse('2026-12-15T12:00:00Z'),
    ...over,
  };
}

describe('auth', () => {
  test('401 without bearer, and with a wrong bearer', async () => {
    const h = createHandler(deps());
    expect((await h(new Request('http://x/collector/v1/health'))).status).toBe(401);
    const bad = await h(new Request('http://x/collector/v1/health', { headers: { Authorization: 'Bearer nope' } }));
    expect(bad.status).toBe(401);
    const short = await h(new Request('http://x/collector/v1/health', { headers: { Authorization: 'Bearer ' } }));
    expect(short.status).toBe(401);
  });
});

describe('health', () => {
  test('returns the documented shape', async () => {
    const d = deps();
    d.status.rejectionsPolledAt = 5;
    d.status.snapshotAt = 6;
    const res = await createHandler(d)(new Request('http://x/collector/v1/health', { headers: auth }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(Object.keys(body).sort()).toEqual(['ingest', 'lastRecordTs', 'rejectionsPolledAt', 'snapshotAt']);
    expect(body.rejectionsPolledAt).toBe(5);
    expect(body.snapshotAt).toBe(6);
  });
});

describe('forwarder', () => {
  const upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const body = await req.text();
      return new Response(JSON.stringify({ m: req.method, auth: req.headers.get('authorization'), body, p: new URL(req.url).pathname + new URL(req.url).search }), {
        status: 418,
        headers: { 'x-up': 'yes', 'content-type': 'application/json' },
      });
    },
  });
  afterAll(() => upstream.stop(true));

  test('proxies method, headers, body, status and response headers verbatim', async () => {
    const h = createHandler(deps({ upstream: `http://127.0.0.1:${upstream.port}` }));
    const res = await h(
      new Request('http://x/v8/management/foo?a=1', {
        method: 'POST',
        headers: { Authorization: 'Bearer proxy-secret', 'content-type': 'application/json' },
        body: '{"k":1}',
      })
    );
    expect(res.status).toBe(418);
    expect(res.headers.get('x-up')).toBe('yes');
    expect(await res.json()).toEqual({ m: 'POST', auth: 'Bearer proxy-secret', body: '{"k":1}', p: '/v8/management/foo?a=1' });
  });

  test('502 when the upstream is down', async () => {
    const res = await createHandler(deps())(new Request('http://x/v8/management/foo'));
    expect(res.status).toBe(502);
  });
});

describe('forwarder hygiene', () => {
  const seen: Headers[] = [];
  const up = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      seen.push(req.headers);
      return new Response('ok', { headers: { 'keep-alive': 'timeout=5', 'x-keep': '1' } });
    },
  });
  afterAll(() => up.stop(true));
  test('hop-by-hop headers are not forwarded in either direction', async () => {
    const h = createHandler(deps({ upstream: `http://127.0.0.1:${up.port}` }));
    const res = await h(
      new Request('http://x/v8/management/a', {
        method: 'POST',
        headers: { connection: 'keep-alive', 'proxy-authorization': 'Basic zzz', te: 'trailers', Authorization: 'Bearer k' },
        body: 'abc',
      })
    );
    const got = seen[seen.length - 1]!;
    expect(got.get('proxy-authorization')).toBeNull();
    expect(got.get('te')).toBeNull();
    expect(got.get('authorization')).toBe('Bearer k');
    expect(res.headers.get('keep-alive')).toBeNull();
    expect(res.headers.get('x-keep')).toBe('1');
  });
});

describe('I4: non-management proxy paths are forwarded verbatim', () => {
  const seen: { path: string; auth: string | null; method: string }[] = [];
  const up = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const u = new URL(req.url);
      seen.push({ path: u.pathname + u.search, auth: req.headers.get('authorization'), method: req.method });
      return new Response('up', { status: 207 });
    },
  });
  afterAll(() => up.stop(true));
  const h = () => createHandler(deps({ upstream: `http://127.0.0.1:${up.port}` }));

  for (const [method, path] of [
    ['GET', '/v1/models'],
    ['GET', '/v1/models?x=1'],
    ['GET', '/v0/resource/plugins/foo/index.html'],
    ['GET', '/v0/resource/plugins/foo/logo.png?v=2'],
    ['GET', '/v0/management/plugins/foo/oauth/start'],
    ['POST', '/v0/management/plugins/foo/action'],
    ['GET', '/management.html'],
  ] as const) {
    test(`${method} ${path} reaches the proxy with the client's own headers, no key added`, async () => {
      const res = await h()(new Request(`http://x${path}`, { method, headers: { Authorization: 'Bearer client-own' }, body: method === 'POST' ? '{}' : undefined }));
      expect(res.status).toBe(207);
      const got = seen[seen.length - 1]!;
      expect(got.path).toBe(path);
      expect(got.method).toBe(method);
      expect(got.auth).toBe('Bearer client-own');
    });
    test(`${method} ${path} without client auth sends none (collector key never added)`, async () => {
      await h()(new Request(`http://x${path}`, { method, body: method === 'POST' ? '{}' : undefined }));
      expect(seen[seen.length - 1]!.auth).toBeNull();
    });
  }

  test('everything else from /v1, /v0 and elsewhere stays 404 and never reaches the proxy', async () => {
    const before = seen.length;
    for (const [m, p] of [['POST', '/v1/chat/completions'], ['POST', '/v1/messages'], ['GET', '/v1/models/x'], ['POST', '/v1/models'], ['GET', '/v0/other'], ['GET', '/management.html.bak'], ['GET', '/v0/resource/pluginsx/a']] as const) {
      const r = await h()(new Request(`http://x${p}`, { method: m, body: m === 'POST' ? '{}' : undefined }));
      expect(r.status).toBe(404);
    }
    expect(seen.length).toBe(before);
  });
});

describe('without a management key', () => {
  test('collector routes 503, UI and forwarder still work', async () => {
    const h = createHandler(deps({ key: null }));
    const r = await h(new Request('http://x/collector/v1/health', { headers: auth }));
    expect(r.status).toBe(503);
    expect(JSON.stringify(await r.json())).toContain('auth_failed');
    expect((await h(new Request('http://x/'))).status).toBe(200);
    expect((await h(new Request('http://x/v8/management/foo'))).status).toBe(502); // upstream down, forwarder reached
  });
});

describe('root page', () => {
  test('falls back to a plain page when dist is missing', async () => {
    const res = await createHandler(deps())(new Request('http://x/'));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('bun run build');
  });
});

describe('config', () => {
  test('defaults bind 127.0.0.1:8320', () => {
    const c = validateConfig({});
    expect(c.host).toBe('127.0.0.1');
    expect(c.port).toBe(8320);
  });
  test('rejects any host other than 127.0.0.1', () => {
    for (const host of ['0.0.0.0', 'localhost', '192.168.1.5', '::1', '']) {
      expect(() => validateConfig({ CPAMC_HOST: host })).toThrow(/127\.0\.0\.1/);
    }
  });
});

describe('codex-threads/switch', () => {
  function seedCodexDb(path: string) {
    const db = new Database(path);
    db.run(`CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, cwd TEXT, model_provider TEXT, updated_at INTEGER, archived INTEGER DEFAULT 0)`);
    db.run(`INSERT INTO threads VALUES ('t1','a','/x','openai',1,0)`);
    db.close();
  }
  const post = (body: unknown) =>
    new Request('http://x/collector/v1/codex-threads/switch', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  test('empty ids -> 400 and no backup is created', async () => {
    const d = deps();
    seedCodexDb(d.codexDbPath);
    const res = await createHandler(d)(post({ ids: [] }));
    expect(res.status).toBe(400);
    const dir = d.codexDbPath.replace(/\/[^/]+$/, '');
    expect(existsSync(dir)).toBe(true);
    expect(new Bun.Glob('*.bak.*').scanSync(dir).next().done).toBe(true);
  });

  test('invalid ids -> 400', async () => {
    expect((await createHandler(deps())(post({ ids: 'some' }))).status).toBe(400);
    expect((await createHandler(deps())(post({ ids: [1] }))).status).toBe(400);
  });

  test('switches selected ids and backup is 0600', async () => {
    const d = deps();
    seedCodexDb(d.codexDbPath);
    const res = await createHandler(d)(post({ ids: ['t1'] }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.changed).toBe(1);
    const { statSync } = await import('node:fs');
    expect(statSync(body.backup).mode & 0o777).toBe(0o600);
  });
});

describe('privacy: no raw account identity on any route', () => {
  const ID = 'claude-abc-jane@example.com.json';
  const T = Date.parse('2026-12-15T11:00:00Z');

  test('no response body contains an email or the raw auth id', async () => {
    const db = freshDb();
    const base = { ts: T, provider: 'claude', auth_id: ID, auth_index: 'idx-secret-1', model: 'claude-opus-5-5' };
    db.insertExecution(mkExec({ ...base, trace_id: 'tr1', failed: 1, fail_status: 429, fail_body: scrubFailBody('quota for jane@example.com exhausted') }));
    db.insertExecution(mkExec({ ...base, trace_id: 'tr1', ts: T + 5, auth_id: 'other@example.org.json', auth_index: 'idx-2', raw_json: `{"auth_id":"${ID}"}` }));
    db.insertSnapshot({
      ts: T - 1000,
      credentials: [{ auth_index: 'idx-secret-1', auth_id: ID, provider: 'claude', label: 'jane@example.com', priority: 0, status: 'active', unavailable: false, cooldowns: [], models: ['claude-opus-5-5'], quota: [] }],
    });
    db.insertRejection({ log_name: 'rejlog', ts: T, endpoint: null, model: 'm', status: 404, code: 'model_not_found', message: 'no jane@example.com', session_id: null });
    db.logCooldownReset({ ts: T, auth_id: ID, auth_index: 'idx-secret-1', model_key: 'claude-opus-5-5', note: 'jane@example.com back', reason: 'quota_back', left: 0.1 });
    db.logPriorityChange({ ts: T, family: 'claude', auth_id: ID, old_priority: 0, new_priority: 10, reason: 'low_quota_preswitch' });
    const h = createHandler(deps({ db }));
    const get = async (p: string) => {
      const res = await h(new Request(`http://x/collector/v1/${p}`, { headers: auth }));
      return res.text();
    };
    const range = `from=0&to=${Date.parse('2026-12-15T12:00:00Z')}`;
    const paths = [
      'health', `summary?${range}`, `timeseries?${range}&by=account`, `timeseries?${range}&by=client`,
      `breakdown?${range}&by=account`, `breakdown?${range}&by=model`, `breakdown?${range}&by=client`,
      `requests?${range}`, `failures?${range}`, 'requests/tr1', 'requests/rej%3Arejlog',
      'chains', 'prices', 'cooldown-resets', 'scheduler', 'codex-threads',
    ];
    for (const p of paths) {
      const body = await get(p);
      expect(body, p).not.toContain('@');
      expect(body, p).not.toContain(ID);
      expect(body, p).not.toContain('idx-secret-1');
    }
    const t = JSON.parse(await get('requests/tr1'));
    expect(t.attempts[0].account).toBe('Claude jan…');
    expect(t.attempts[0].account_key).toMatch(/^[0-9a-f]{12}$/);
    const resets = JSON.parse(await get('cooldown-resets')).resets;
    expect(resets[0].account_key).toBe(t.attempts[0].account_key);
  });
});

describe('scheduler route', () => {
  test('GET returns default config and PUT updates, validates, and triggers hook', async () => {
    let hookCalls = 0;
    const h = createHandler(
      deps({
        onSchedulerChange: () => {
          hookCalls += 1;
        },
      })
    );
    const initial = (await (await h(new Request('http://x/collector/v1/scheduler', { headers: auth }))).json()) as {
      config: { enabled: { claude: boolean; codex: boolean }; low_quota_threshold: number; weekly_guard_threshold: number };
    };
    expect(initial.config).toEqual({
      enabled: { claude: true, codex: true },
      low_quota_threshold: 0.03,
      weekly_guard_threshold: 0.1,
    });

    const bad = await h(
      new Request('http://x/collector/v1/scheduler', {
        method: 'PUT',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: { claude: 'yes' } }),
      })
    );
    expect(bad.status).toBe(400);
    expect(hookCalls).toBe(0);

    const ok = await h(
      new Request('http://x/collector/v1/scheduler', {
        method: 'PUT',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: { claude: false } }),
      })
    );
    expect(ok.status).toBe(200);
    expect(hookCalls).toBe(1);
    const updated = (await ok.json()) as { config: { enabled: { claude: boolean; codex: boolean } } };
    expect(updated.config.enabled).toEqual({ claude: false, codex: true });
  });
});

describe('listener idle timeout (C1)', () => {
  test('a forwarded response that goes silent past Bun\'s 10 s default idle timeout still completes', async () => {
    const slow = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      idleTimeout: 0,
      async fetch() {
        const enc = new TextEncoder();
        const body = new ReadableStream({
          async start(c) {
            c.enqueue(enc.encode('first,'));
            await Bun.sleep(16_000);
            c.enqueue(enc.encode('second'));
            c.close();
          },
        });
        return new Response(body);
      },
    });
    const h = createHandler(deps({ upstream: `http://127.0.0.1:${slow.port}` }));
    const srv = startServer(h, { hostname: '127.0.0.1', port: 0 });
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/v8/management/slow`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('first,second');
    } finally {
      await srv.stop(true);
      await slow.stop(true);
    }
  }, 40_000);
});
