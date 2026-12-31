import { describe, expect, test } from 'bun:test';
import type { CredentialSnap, Snapshot } from '../src/db';
import { ProxyApi } from '../src/proxyApi';
import {
  REFRESH_LEAD_MS,
  REFRESH_MAX_BACKOFF_MS,
  REFRESH_MIN_INTERVAL_MS,
  maybeRefreshExpiredTokens,
  type RefreshGuardState,
} from '../src/refreshGuard';

const NOW = 1_800_000_000_000;

function setup(ok = true, status = 200) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({
      path: String(url).replace(/^.*\/v8\/management/, ''),
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
    });
    return new Response(JSON.stringify({ ok }), { status });
  }) as unknown as typeof fetch;
  return { api: new ProxyApi('http://x', 'K', fetchImpl), calls };
}

function cred(overrides: Partial<CredentialSnap> = {}): CredentialSnap {
  return {
    auth_index: 'i1',
    auth_id: 'claude-a.json',
    provider: 'claude',
    label: 'Claude a',
    priority: 10,
    status: 'error',
    unavailable: true,
    disabled: false,
    account_type: 'oauth',
    requires_sign_in: false,
    access_token_expires_at: NOW - 60_000,
    cooldowns: [],
    models: [],
    quota: [],
    ...overrides,
  };
}

const snap = (credentials: CredentialSnap[], ts = NOW): Snapshot => ({ ts, credentials });

describe('maybeRefreshExpiredTokens', () => {
  test('refreshes an expired Claude OAuth credential', async () => {
    const { api, calls } = setup(true);
    const state: RefreshGuardState = new Map();
    const res = await maybeRefreshExpiredTokens(api, snap([cred()]), state);
    expect(res).toEqual([{ auth_index: 'i1', label: 'Claude a', ok: true }]);
    expect(calls).toEqual([{ path: '/credentials/refresh', body: { name: 'claude-a.json' } }]);
  });

  test('refreshes proactively within REFRESH_LEAD_MS and skips healthy tokens beyond it', async () => {
    const { api, calls } = setup(true);
    const state: RefreshGuardState = new Map();

    // Outside lead window -> skipped
    const skipped = await maybeRefreshExpiredTokens(
      api,
      snap([cred({ status: 'active', unavailable: false, access_token_expires_at: NOW + REFRESH_LEAD_MS + 60_000 })]),
      state
    );
    expect(skipped).toEqual([]);
    expect(calls.length).toBe(0);

    // Inside lead window -> refreshed
    const refreshed = await maybeRefreshExpiredTokens(
      api,
      snap([cred({ status: 'active', unavailable: false, access_token_expires_at: NOW + REFRESH_LEAD_MS - 1000 })]),
      state
    );
    expect(refreshed.length).toBe(1);
    expect(calls.length).toBe(1);
  });

  test('never refreshes antigravity, API-key, disabled, requires_sign_in, or unknown-expiry credentials', async () => {
    const { api, calls } = setup(true);
    const state: RefreshGuardState = new Map();
    const creds = [
      cred({ auth_index: 'ag', auth_id: 'ag.json', provider: 'antigravity' }),
      cred({ auth_index: 'ak', auth_id: 'ak.json', account_type: 'api_key' }),
      cred({ auth_index: 'dis', auth_id: 'dis.json', disabled: true }),
      cred({ auth_index: 'rsi', auth_id: 'rsi.json', requires_sign_in: true }),
      cred({ auth_index: 'unk', auth_id: 'unk.json', access_token_expires_at: null }),
    ];
    const res = await maybeRefreshExpiredTokens(api, snap(creds), state);
    expect(res).toEqual([]);
    expect(calls.length).toBe(0);
  });

  test('rate-limits repeated attempts and backs off exponentially on failure, resetting once healthy', async () => {
    const { api: failApi, calls: failCalls } = setup(false, 500);
    const state: RefreshGuardState = new Map();

    // Attempt 1 fails -> failures=1, next backoff = 5m
    const r1 = await maybeRefreshExpiredTokens(failApi, snap([cred()], NOW), state);
    expect(r1).toEqual([{ auth_index: 'i1', label: 'Claude a', ok: false }]);
    expect(failCalls.length).toBe(1);

    // 4m later -> still rate-limited
    await maybeRefreshExpiredTokens(failApi, snap([cred()], NOW + REFRESH_MIN_INTERVAL_MS - 1000), state);
    expect(failCalls.length).toBe(1);

    // 5m later -> attempt 2 fails -> failures=2, next backoff = 10m
    const t2 = NOW + REFRESH_MIN_INTERVAL_MS;
    await maybeRefreshExpiredTokens(failApi, snap([cred()], t2), state);
    expect(failCalls.length).toBe(2);

    // 6m after t2 -> still backed off (needs 10m)
    await maybeRefreshExpiredTokens(failApi, snap([cred()], t2 + 6 * 60_000), state);
    expect(failCalls.length).toBe(2);

    // 10m after t2 -> attempt 3 fails -> failures=3, next backoff = 20m
    const t3 = t2 + 2 * REFRESH_MIN_INTERVAL_MS;
    await maybeRefreshExpiredTokens(failApi, snap([cred()], t3), state);
    expect(failCalls.length).toBe(3);

    // Capped at REFRESH_MAX_BACKOFF_MS even after many failures
    state.set('i1', { lastAttemptAt: t3, consecutiveFailures: 10 });
    await maybeRefreshExpiredTokens(failApi, snap([cred()], t3 + REFRESH_MAX_BACKOFF_MS - 1000), state);
    expect(failCalls.length).toBe(3);
    await maybeRefreshExpiredTokens(failApi, snap([cred()], t3 + REFRESH_MAX_BACKOFF_MS), state);
    expect(failCalls.length).toBe(4);

    // Once credential shows fresh expiry, backoff state is cleared
    const tHealthy = t3 + REFRESH_MAX_BACKOFF_MS + 60_000;
    await maybeRefreshExpiredTokens(
      failApi,
      snap([cred({ status: 'active', unavailable: false, access_token_expires_at: tHealthy + 8 * 3_600_000 })], tHealthy),
      state
    );
    expect(state.has('i1')).toBe(false);
  });
});
