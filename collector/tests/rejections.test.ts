import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clientLabel } from '../src/derive';
import { openDb, type Db } from '../src/db';
import { ProxyApi } from '../src/proxyApi';
import { hasControlChars } from '../src/scrub';
import { REJECTION_POLL_MS, parseErrorLog, pollRejections } from '../src/rejections';

const SID = '01a27717-aaaa-bbbb-cccc-1234567890ab';

const cooldownLog = `=== REQUEST INFO ===
Version: 8.1.25
URL: /v1/responses
Method: POST
Timestamp: 2026-12-15T22:30:00.500Z


=== HEADERS ===
Accept: */*
Originator: codex_cli_rs
User-Agent: codex_cli_rs/1.0
X-Codex-Turn-Metadata: {"turn_id":"t1","session_id":"${SID}","sandbox":"none"}


=== REQUEST BODY ===
{"input":"<removed>","stream":true}
=== API RESPONSE ===
Timestamp: 2026-12-15T22:30:00.600Z


=== RESPONSE ===
Status: 429

Headers:
Content-Type: application/json

Body:
{"error":{"code":"model_cooldown","message":"All credentials for model gpt-6-luna are cooling down via provider codex (last error: usage_limit_reached: The usage limit has been reached)","type":"x"}}
`;

describe('parseErrorLog', () => {
  test('model_cooldown: model from message, session from turn metadata', () => {
    const r = parseErrorLog('error-a.log', cooldownLog)!;
    expect(r).toMatchObject({
      log_name: 'error-a.log',
      ts: Date.parse('2026-12-15T22:30:00.500Z'),
      endpoint: '/v1/responses',
      status: 429,
      code: 'model_cooldown',
      model: 'gpt-6-luna',
      session_id: SID,
    });
    expect(r.message).toContain('are cooling down');
  });

  test('prefers Session-Id header and request-body model', () => {
    const text = cooldownLog
      .replace('Originator:', 'Session-Id: hdr-session\nOriginator:')
      .replace('{"input"', '{"model":"body-model","input"');
    const r = parseErrorLog('x.log', text)!;
    expect(r.session_id).toBe('hdr-session');
    expect(r.model).toBe('body-model');
  });

  test('model is the top-level one, not a nested one', () => {
    const text = cooldownLog.replace(
      '{"input":"<removed>","stream":true}',
      '{"tools":[{"model":"nested-model"}],"model":"top-model"}'
    );
    expect(parseErrorLog('n.log', text)!.model).toBe('top-model');
  });

  test('unparseable body falls back to message model', () => {
    const text = cooldownLog.replace('{"input":"<removed>","stream":true}', '{"tools":[{"model":"nested"');
    expect(parseErrorLog('n.log', text)!.model).toBe('gpt-6-luna');
  });

  test('message is redacted and capped', () => {
    const text = cooldownLog.replace(
      'The usage limit has been reached',
      'bob@example.com Bearer abc.def sk-abcdefghijk ' + 'z'.repeat(800)
    );
    const m = parseErrorLog('m.log', text)!.message!;
    expect(m).toContain('[email]');
    expect(m).not.toContain('bob@example.com');
    expect(m).not.toContain('sk-abcdefghijk');
    expect(m).not.toContain('Bearer abc');
    expect(m.length).toBeLessThanOrEqual(500);
  });

  test('model_not_found fixture', () => {
    const text = readFileSync(join(import.meta.dir, 'fixtures/rejection-model-not-found.txt'), 'utf8');
    const r = parseErrorLog('error-b.log', text)!;
    expect(r.endpoint).toBe('/v1/chat/completions');
    expect(r.status).toBe(400);
    expect(r.code).toBe('model_not_found');
    expect(r.model).toBe('gemini-4-neon-medium');
    expect(r.session_id).toBeNull();
    expect(r.ts).toBe(Date.parse('2026-12-15T22:29:44.878Z'));
    expect(r.user_agent).toBe('curl/8.14.1');
    expect(r.originator).toBeNull();
    expect(clientLabel({ ...r, user_agent: r.user_agent ?? null, parent_session_id: null })).toBe('other');
  });

  test('T3 Codex headers label as T3 · Codex', () => {
    const text = cooldownLog.replace(
      /Originator: .*\nUser-Agent: .*\n/,
      'Originator: T3 Code\nUser-Agent: T3 Code/0.177.4 (Mac OS 27.3.0; arm64) unknown (T3 Code; 0.1.16)\n',
    );
    const r = parseErrorLog('t3.log', text)!;
    expect(r.originator).toBe('T3 Code');
    expect(r.user_agent).toContain('T3 Code/0.177.4');
    expect(clientLabel({ ...r, user_agent: r.user_agent ?? null, parent_session_id: null })).toBe('T3 · Codex');
  });

  test('long / control-char UA and originator are sanitised', () => {
    const text = cooldownLog
      .replace('User-Agent: codex_cli_rs/1.0', 'User-Agent: ua\x07' + 'y'.repeat(500))
      .replace('Originator: codex_cli_rs', 'Originator: o\x01' + 'z'.repeat(500));
    const r = parseErrorLog('u.log', text)!;
    expect(r.user_agent!.length).toBe(200);
    expect(r.originator!.length).toBe(200);
    expect(hasControlChars(r.user_agent + r.originator!)).toBe(false);
  });

  test('code falls back to error.type', () => {
    const text = cooldownLog.replace('"code":"model_cooldown",', '').replace('"type":"x"', '"type":"model_cooldown"');
    expect(parseErrorLog('t.log', text)!.code).toBe('model_cooldown');
  });

  test('logs with upstream attempts are skipped', () => {
    const text = cooldownLog.replace('=== API RESPONSE ===', '=== API REQUEST 1 ===\nfoo\n=== API RESPONSE ===');
    expect(parseErrorLog('c.log', text)).toBeNull();
  });
});

describe('M4: a permanently failing log warns at most hourly', () => {
  test('re-polling every 15 s does not re-warn within the hour, and warns again after it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'collector-rej-'));
    const db = openDb(join(dir, 'c.db'));
    const fetchImpl = (async (input: any) => {
      const url = String(input);
      if (url.endsWith('/observability/logs/errors')) return new Response(JSON.stringify({ files: [{ name: 'bad.log' }, { name: 'bad2.log' }] }));
      return new Response('nope', { status: 500 });
    }) as unknown as typeof fetch;
    const api = new ProxyApi('http://127.0.0.1:8317', 'k', fetchImpl);
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (...a: unknown[]) => { warns.push(a.join(' ')); };
    try {
      let t = 1_000_000;
      for (let i = 0; i < 10; i++) await pollRejections(api, db, () => (t += REJECTION_POLL_MS));
      expect(warns.filter((w) => w.includes('bad.log')).length).toBe(1);
      expect(warns.filter((w) => w.includes('bad2.log')).length).toBe(1);
      await pollRejections(api, db, () => (t += 3_600_000));
      expect(warns.filter((w) => w.includes('bad.log')).length).toBe(2);
    } finally {
      console.warn = orig;
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('pollRejections', () => {
  const dirs: string[] = [];
  const dbs: Db[] = [];
  afterEach(() => {
    for (const d of dbs.splice(0)) d.close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test('fetches only unseen logs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'collector-rej-'));
    dirs.push(dir);
    const db = openDb(join(dir, 'c.db'));
    dbs.push(db);
    const calls: { url: string; auth: string | null }[] = [];
    const fetchImpl = (async (input: any, init?: any) => {
      const url = String(input);
      calls.push({ url, auth: new Headers(init?.headers).get('authorization') });
      if (url.endsWith('/observability/logs/errors')) {
        return new Response(
          JSON.stringify({ files: [{ name: 'error-1.log' }, { name: 'error-2.log' }] }),
          { headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(cooldownLog);
    }) as unknown as typeof fetch;
    const api = new ProxyApi('http://127.0.0.1:8317', 'secret', fetchImpl);

    expect(await pollRejections(api, db)).toBe(2);
    expect(await pollRejections(api, db)).toBe(0);
    const fetched = calls.map((c) => c.url);
    expect(fetched.filter((u) => u.endsWith('/errors/error-1.log'))).toHaveLength(1);
    expect(fetched.filter((u) => u.endsWith('/errors/error-2.log'))).toHaveLength(1);
    expect(fetched[0]).toBe('http://127.0.0.1:8317/v8/management/observability/logs/errors');
    expect(calls.every((c) => c.auth === 'Bearer secret')).toBe(true);
    expect(REJECTION_POLL_MS).toBe(15000);
  });

  test('one failing fetch does not block the others', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'collector-rej-'));
    dirs.push(dir);
    const db = openDb(join(dir, 'c.db'));
    dbs.push(db);
    const fetchImpl = (async (input: any) => {
      const url = String(input);
      if (url.endsWith('/errors')) {
        return new Response(
          JSON.stringify({ files: [{ name: 'a.log' }, { name: 'b.log' }, { name: 'c.log' }] })
        );
      }
      if (url.endsWith('b.log')) return new Response('gone', { status: 404 });
      return new Response(cooldownLog);
    }) as unknown as typeof fetch;
    const api = new ProxyApi('http://127.0.0.1:8317', 'secret', fetchImpl);
    expect(await pollRejections(api, db)).toBe(2);
    expect(db.hasRejection('a.log') && db.hasRejection('c.log') && !db.hasRejection('b.log')).toBe(true);
  });

  test('api key is not enumerable', () => {
    const api = new ProxyApi('http://x', 'topsecret');
    expect(JSON.stringify(api)).not.toContain('topsecret');
  });
});
