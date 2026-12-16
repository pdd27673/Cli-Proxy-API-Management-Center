import { describe, expect, test } from 'bun:test';
import type { CredentialSnap } from '../src/db';
import { ProxyApi } from '../src/proxyApi';
import { attemptsFor, pruneQuotaCache, quotaLowRepollDue, quotaRepollDue, accountIdsFor, parseClaudeUsage, parseCodexUsage, pollQuota, type QuotaCache } from '../src/quota';
import { takeSnapshot } from '../src/snapshots';

const cred = (provider: string, idx: string): CredentialSnap => ({
  auth_index: idx, auth_id: idx + '.json', provider, label: provider, priority: 0,
  status: 'active', unavailable: false, cooldowns: [], models: [], quota: [],
});

function stubApi(handler: (method: string, path: string, body?: any) => unknown) {
  const calls: { method: string; path: string; body?: any }[] = [];
  const fetchImpl = (async (url: string, init: any) => {
    const path = String(url).replace(/^.*\/v8\/management/, '');
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path, body });
    return new Response(JSON.stringify(handler(init.method, path, body)), { status: 200 });
  }) as unknown as typeof fetch;
  return { api: new ProxyApi('http://x', 'KEY', fetchImpl), calls };
}

describe('pollQuota', () => {
  test('never issues an api-call for provider antigravity', async () => {
    const { api, calls } = stubApi(() => ({ status_code: 200, body: {} }));
    const cache: QuotaCache = new Map();
    await pollQuota(api, [cred('antigravity', 'ag1')], cache);
    expect(calls.length).toBe(0);
    expect(cache.size).toBe(0);
  });

  test('claude: normalises utilization to left and epoch seconds', async () => {
    const { api, calls } = stubApi(() => ({
      status_code: 200,
      body: JSON.stringify({
        five_hour: { utilization: 25, resets_at: '2026-12-15T12:00:00Z' },
        seven_day: { utilization: 100, resets_at: null },
      }),
    }));
    const cache: QuotaCache = new Map();
    await pollQuota(api, [cred('claude', 'c1'), cred('antigravity', 'ag')], cache, () => 5000);
    expect(calls.length).toBe(1);
    expect(calls[0]!.path).toBe('/requests/api-call');
    expect(calls[0]!.body.authIndex).toBe('c1');
    expect(calls[0]!.body.url).toBe('https://api.anthropic.com/api/oauth/usage');
    expect(cache.get('c1')).toEqual([
      { window: '5h', left: 0.75, resets_at: Date.parse('2026-12-15T12:00:00Z') / 1000, observed_at: 5000 },
      { window: 'weekly', left: 0, resets_at: null, observed_at: 5000 },
    ]);
  });

  test('codex: classifies windows by duration', () => {
    const q = parseCodexUsage(
      { rate_limit: {
        primary_window: { used_percent: 10, limit_window_seconds: 18000, reset_at: 1800000000 },
        secondary_window: { used_percent: 40, limit_window_seconds: 604800, reset_after_seconds: 100 },
      } }, 1_000_000);
    expect(q[0]).toEqual({ window: '5h', left: 0.9, resets_at: 1800000000, observed_at: 1_000_000 });
    expect(q[1]!.window).toBe('weekly');
    expect(q[1]!.left).toBeCloseTo(0.6);
    expect(q[1]!.resets_at).toBe(1100);
  });

  test('failed poll keeps previous cache; bad payload ignored', async () => {
    const { api } = stubApi(() => ({ status_code: 500, body: '' }));
    const cache: QuotaCache = new Map([['c1', [{ window: '5h', left: 0.5, resets_at: null, observed_at: 1 }]]]);
    await pollQuota(api, [cred('claude', 'c1')], cache);
    expect(cache.get('c1')![0]!.left).toBe(0.5);
    expect(parseClaudeUsage('nope', 1)).toEqual([]);
  });
});

describe('per-model weekly windows (I1)', () => {
  test('claude usage exposes opus/sonnet/fable weekly windows', () => {
    const w = (u: number) => ({ utilization: u, resets_at: '2026-12-20T00:00:00Z' });
    const q = parseClaudeUsage({ five_hour: w(10), seven_day: w(20), seven_day_opus: w(100), seven_day_sonnet: w(30), iguana_necktie: w(40), seven_day_cowork: w(5) }, 5);
    const by = Object.fromEntries(q.map((x) => [x.window, x.left]));
    expect(by['weekly:opus']).toBe(0);
    expect(by['weekly:sonnet']).toBeCloseTo(0.7);
    expect(by['weekly:fable']).toBeCloseTo(0.6);
    expect(by['weekly']).toBeCloseTo(0.8);
    expect(by['weekly:cowork']).toBeUndefined();
  });
});

describe('snapshot cooldown fields (I1)', () => {
  test('carries reason, http_status and scope as short codes only', async () => {
    const { api } = stubApi((_m, path) =>
      path === '/credentials'
        ? { files: [{ id: 'c.json', auth_index: 'c', provider: 'claude', cooldowns: [
            { model_key: null, reason: 'credential_quota', http_status: 429, scope: 'auth', retry_at: '2030-01-01T00:00:00Z', backoff_level: 2 },
            { model_key: 'claude-fable-5-2', reason: 'Usage credits are required for this model sk-ant-SECRET', http_status: 429, retry_at: '2030-01-01T00:00:00Z' },
          ] }] }
        : { models: [] });
    const snap = await takeSnapshot(api, new Map(), () => 1);
    const cds = snap.credentials[0]!.cooldowns;
    expect(cds[0]).toMatchObject({ model_key: '', reason: 'credential_quota', http_status: 429, scope: 'auth' });
    expect(cds[1]!.reason).toBe('');
    expect(JSON.stringify(snap)).not.toContain('SECRET');
  });
});

describe('codex account id', () => {
  test('live shape (id_token object) is resolved, sent as header, and nothing else leaks', async () => {
    const { api, calls } = stubApi((_m, path) =>
      path === '/credentials'
        ? { files: [{ id: 'x.json', auth_index: 'x', provider: 'codex', cooldowns: [],
            id_token: { chatgpt_account_id: 'acct-1', plan_type: 'plus', chatgpt_subscription_active_until: 'SUBSECRET' } }] }
        : path.startsWith('/credentials/models') ? { models: [] }
        : { status_code: 200, body: { rate_limit: { primary_window: { used_percent: 1, limit_window_seconds: 18000 } } } });
    const cache: QuotaCache = new Map();
    const snap = await takeSnapshot(api, cache, () => 1);
    expect(JSON.stringify(snap)).not.toContain('SUBSECRET');
    expect(accountIdsFor(cache).get('x')).toBe('acct-1');
    expect(accountIdsFor(new Map()).size).toBe(0);
    await pollQuota(api, snap.credentials, cache);
    const call = calls.find((c) => c.path === '/requests/api-call')!;
    expect(call.body.header['Chatgpt-Account-Id']).toBe('acct-1');
  });
  test('falls back to top-level, metadata, and JWT id_token', async () => {
    const { resolveChatgptAccountId } = await import('../src/snapshots');
    expect(resolveChatgptAccountId({ chatgpt_account_id: 'a' })).toBe('a');
    expect(resolveChatgptAccountId({ metadata: { chatgptAccountId: 'm' } })).toBe('m');
    const payload = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'j' } })).toString('base64url');
    expect(resolveChatgptAccountId({ id_token: `h.${payload}.s` })).toBe('j');
  });
});

describe('takeSnapshot', () => {
  test('copies only needed fields and tolerates model shapes', async () => {
    const { api } = stubApi((_m, path) => {
      if (path === '/credentials')
        return { files: [
          { id: 'a.json', auth_index: 7, provider: 'codex', email: 'me@gmail.com', priority: 2, status: 'active',
            unavailable: true, access_token: 'SECRET', cooldowns: [{ model_key: 'gpt-5', retry_at: '2026-12-15T10:00:00Z' }] },
          { id: 'b.json', auth_index: 'b', provider: 'antigravity', cooldowns: [] },
        ] };
      return path.includes('b.json') ? { models: ['m1', { id: 'm2' }] } : { models: [{ id: 'gpt-5' }] };
    });
    const cache: QuotaCache = new Map([['7', [{ window: '5h', left: 1, resets_at: null, observed_at: 9 }]]]);
    const snap = await takeSnapshot(api, cache, () => 42);
    expect(snap.ts).toBe(42);
    expect(snap.credentials[0]).toMatchObject({
      auth_index: '7', auth_id: 'a.json', label: 'Codex gmail', models: ['gpt-5'], unavailable: true,
      cooldowns: [{ model_key: 'gpt-5', retry_at: Date.parse('2026-12-15T10:00:00Z') }],
    });
    expect(snap.credentials[0]!.quota.length).toBe(1);
    expect(snap.credentials[1]!.models).toEqual(['m1', 'm2']);
    expect(snap.credentials[1]!.quota).toEqual([]);
    expect(JSON.stringify(snap)).not.toContain('SECRET');
  });
});

describe('takeSnapshot proxy health fields', () => {
  test('carries quota_blocked, recovery_stage and a status_message code only', async () => {
    const { api } = stubApi((_m, path) => {
      if (path === '/credentials')
        return { files: [
          { id: 'a.json', auth_index: 'a', provider: 'claude', status: 'error', unavailable: true, disabled: false,
            recovery_stage: 'quota_blocked', quota_blocked: true, status_message: 'Token for user me@gmail.com rejected' },
          { id: 'b.json', auth_index: 'b', provider: 'claude', status: 'error', status_message: 'invalid_grant' },
        ] };
      return { models: [] };
    });
    const snap = await takeSnapshot(api, new Map(), () => 1);
    expect(snap.credentials[0]).toMatchObject({ disabled: false, quota_blocked: true, recovery_stage: 'quota_blocked', status_message: '' });
    expect(snap.credentials[1]!.status_message).toBe('invalid_grant');
    expect(JSON.stringify(snap)).not.toContain('me@gmail.com');
  });
});

describe('quotaRepollDue', () => {
  const NOW = 1_800_000_000_000;
  const entry = (resetsAtMs: number | null, observedAt: number): CredentialSnap['quota'] => [
    { window: '5h', left: 0, resets_at: resetsAtMs === null ? null : Math.floor(resetsAtMs / 1000), observed_at: observedAt },
  ];
  test('due once a known resets_at has passed since the last reading', () => {
    const cache: QuotaCache = new Map([['c1', entry(NOW - 5_000, NOW - 120_000)]]);
    expect(quotaRepollDue(cache, NOW, NOW - 90_000)).toBe(true);
  });
  test('not due before the reset, with no reset time, or when the reading postdates the reset', () => {
    expect(quotaRepollDue(new Map([['c1', entry(NOW + 60_000, NOW - 1000)]]), NOW, NOW - 90_000)).toBe(false);
    expect(quotaRepollDue(new Map([['c1', entry(null, NOW - 1000)]]), NOW, NOW - 90_000)).toBe(false);
    expect(quotaRepollDue(new Map([['c1', entry(NOW - 5_000, NOW - 1000)]]), NOW, NOW - 90_000)).toBe(false);
  });
  test('rate limited to once a minute so a failing poll does not hammer', () => {
    const cache: QuotaCache = new Map([['c1', entry(NOW - 5_000, NOW - 120_000)]]);
    expect(quotaRepollDue(cache, NOW, NOW - 30_000)).toBe(false);
  });
  test('an entry whose post-reset attempt failed is retried at most every 300s', () => {
    const cache: QuotaCache = new Map([['c1', entry(NOW - 200_000, NOW - 400_000)]]);
    attemptsFor(cache).set('c1', NOW - 100_000);
    expect(quotaRepollDue(cache, NOW, NOW - 90_000)).toBe(false);
    expect(quotaRepollDue(cache, NOW + 250_000, NOW - 90_000)).toBe(true);
  });
  test('pollQuota records attempts even when the poll fails', async () => {
    const { api } = stubApi(() => ({ status_code: 500, body: '' }));
    const cache: QuotaCache = new Map();
    await pollQuota(api, [cred('claude', 'c1')], cache, () => 7000);
    expect(attemptsFor(cache).get('c1')).toBe(7000);
  });
  test('pruneQuotaCache drops removed and non claude/codex credentials', () => {
    const cache: QuotaCache = new Map([['c1', entry(NOW, NOW)], ['gone', entry(NOW - 5000, NOW - 9000)]]);
    attemptsFor(cache).set('gone', 1);
    pruneQuotaCache(cache, [cred('claude', 'c1')]);
    expect([...cache.keys()]).toEqual(['c1']);
    expect(attemptsFor(cache).has('gone')).toBe(false);
    expect(quotaRepollDue(cache, NOW + 1000, 0)).toBe(false);
  });
});

describe('quotaLowRepollDue', () => {
  const NOW = 1_800_000_000_000;
  const entry = (left: number, observedAgoMs: number, resetInMs = 3_600_000): CredentialSnap['quota'] => [
    { window: '5h', left, resets_at: Math.floor((NOW + resetInMs) / 1000), observed_at: NOW - observedAgoMs },
  ];
  test('triggers every 90s when an active 5h window is in (0, 15%]', () => {
    const cache: QuotaCache = new Map([['c1', entry(0.12, 100_000)]]);
    expect(quotaLowRepollDue(cache, NOW, NOW - 100_000)).toBe(true);
    expect(quotaLowRepollDue(cache, NOW, NOW - 60_000)).toBe(false); // global 90s gap
  });
  test('does not trigger above 15%, at 0%, or after reset passed', () => {
    expect(quotaLowRepollDue(new Map([['c1', entry(0.2, 100_000)]]), NOW, 0)).toBe(false);
    expect(quotaLowRepollDue(new Map([['c1', entry(0, 100_000)]]), NOW, 0)).toBe(false);
    expect(quotaLowRepollDue(new Map([['c1', entry(0.1, 100_000, -5_000)]]), NOW, 0)).toBe(false);
  });
  test('backs off for 300s after a failed poll attempt', () => {
    const cache: QuotaCache = new Map([['c1', entry(0.08, 200_000)]]);
    attemptsFor(cache).set('c1', NOW - 100_000);
    expect(quotaLowRepollDue(cache, NOW, NOW - 100_000)).toBe(false);
    expect(quotaLowRepollDue(cache, NOW + 250_000, NOW - 100_000)).toBe(true);
  });
});

describe('M2: only OAuth accounts are polled', () => {
  test('API-key and runtime-only credentials are skipped, OAuth is polled, openai only when oauth', async () => {
    const { api, calls } = stubApi(() => ({ status_code: 200, body: { five_hour: { utilization: 10 } } }));
    const mk = (idx: string, provider: string, extra: Partial<CredentialSnap>) => ({ ...cred(provider, idx), ...extra });
    const creds = [
      mk('k1', 'claude', { account_type: 'api_key' }),
      mk('k2', 'codex', { runtime_only: true }),
      mk('o1', 'claude', { account_type: 'oauth' }),
      mk('o2', 'openai', {}),
      mk('o3', 'openai', { account_type: 'oauth' }),
    ];
    await pollQuota(api, creds, new Map());
    expect(calls.map((c) => c.body.authIndex).sort()).toEqual(['o1', 'o3']);
  });
  test('snapshot keeps account_type as a code and never the account value', async () => {
    const { api } = stubApi((_m, path) =>
      path === '/credentials'
        ? { files: [{ id: 'c.json', auth_index: 'c', provider: 'claude', account_type: 'api_key', account: 'sk-ant-SECRETKEY', runtime_only: true, cooldowns: [] }] }
        : { models: [] });
    const snap = await takeSnapshot(api, new Map(), () => 1);
    expect(snap.credentials[0]).toMatchObject({ account_type: 'api_key', runtime_only: true });
    expect(JSON.stringify(snap)).not.toContain('SECRETKEY');
  });
});

describe('I6: antigravity passive quota, never polled', () => {
  test('reads remaining fractions the proxy already reports, with observed_at; makes no api-call', async () => {
    const { api, calls } = stubApi((_m, path) =>
      path === '/credentials'
        ? { files: [{ id: 'a.json', auth_index: 'a', provider: 'antigravity', cooldowns: [],
            quota: { observed_at: '2026-12-15T20:00:00Z', signals: {} },
            model_quotas: { 'gemini-4-neon': { observed_at: '2026-12-15T20:00:00Z', remaining_fraction: 0.4, reset_time: '2026-12-15T23:00:00Z' }, 'junk': { signals: {} } } }] }
        : { models: [] });
    const cache: QuotaCache = new Map();
    const snap = await takeSnapshot(api, cache, () => 1);
    const q = snap.credentials[0]!.quota;
    expect(q).toEqual([{ window: 'gemini-4-neon', left: 0.4, resets_at: Date.parse('2026-12-15T23:00:00Z') / 1000, observed_at: Date.parse('2026-12-15T20:00:00Z') }]);
    await pollQuota(api, snap.credentials, cache);
    expect(calls.some((c) => c.path === '/requests/api-call')).toBe(false);
  });
  test('proxy reports nothing for antigravity -> empty quota', async () => {
    const { api } = stubApi((_m, path) =>
      path === '/credentials' ? { files: [{ id: 'a.json', auth_index: 'a', provider: 'antigravity', cooldowns: [], quota: { signals: {} } }] } : { models: [] });
    expect((await takeSnapshot(api, new Map(), () => 1)).credentials[0]!.quota).toEqual([]);
  });
});
