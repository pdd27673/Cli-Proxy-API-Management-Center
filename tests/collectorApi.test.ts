import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { AxiosAdapter, InternalAxiosRequestConfig } from 'axios';
import { apiClient } from '../src/services/api/client';
import { createCollectorApi } from '../src/services/api/collector';

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
let events: string[] = [];
let seen: InternalAxiosRequestConfig[] = [];

beforeEach(() => {
  events = [];
  seen = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      dispatchEvent: (event: Event) => {
        events.push(event.type);
        return true;
      },
    },
  });
  apiClient.setConfig({ apiBase: 'https://proxy.invalid', managementKey: 'fixture-key' });
});

afterEach(() => {
  apiClient.setConfig({ apiBase: '', managementKey: '' });
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
  else Reflect.deleteProperty(globalThis, 'window');
});

const respond =
  (status: number, data: unknown): AxiosAdapter =>
  async (config) => {
    seen.push(config);
    const response = { data, status, statusText: String(status), config, headers: {} };
    if (status >= 200 && status < 300) return response;
    throw { isAxiosError: true, message: `status ${status}`, config, response };
  };

const networkError: AxiosAdapter = async (config) => {
  seen.push(config);
  throw { isAxiosError: true, message: 'Network Error', code: 'ERR_NETWORK', config };
};

const apiWith = (adapter: AxiosAdapter) => createCollectorApi(() => apiClient, { adapter });

describe('collector API client', () => {
  test('normalizes snake_case chains payloads to camelCase and uses the collector base + bearer', async () => {
    const api = apiWith(
      respond(200, {
        families: [
          {
            family: 'gpt',
            model: 'gpt-6.3-astra',
            nodes: [{ label: 'Codex a', priority: 10, state: 'out', out_until: 5, quota: [] }],
            ends_with: 429,
            all_out: true,
            earliest_reset: { at: 5, account: 'Codex a' },
            warning: { accounts_left: 0, minutes_at_pace: null },
          },
        ],
        antigravity: { quota: [], observed_at: null, note: 'n' },
      })
    );
    const chains = await api.chains();
    expect(chains.families[0]).toMatchObject({
      endsWith: 429,
      allOut: true,
      earliestReset: { at: 5, account: 'Codex a' },
      warning: { accountsLeft: 0, minutesAtPace: null },
    });
    expect(chains.families[0]!.nodes[0]).toMatchObject({ outUntil: 5 });
    expect(chains.antigravity.observedAt).toBeNull();
    expect(seen[0]!.baseURL).toBe('https://proxy.invalid/collector/v1');
    expect(seen[0]!.url).toBe('/chains');
    expect(seen[0]!.headers.Authorization).toBe('Bearer fixture-key');
  });

  test('keeps data-valued map keys untouched while camelizing field names', async () => {
    const api = apiWith(
      respond(200, {
        total: 2,
        by_provider: { openai_token_sharing: 1, openai: 1 },
        threads: [{ id: 'a', title: 't', cwd: '/x', model_provider: 'openai', updated_at: 1 }],
      })
    );
    const res = await api.codexThreads();
    expect(res.byProvider).toEqual({ openai_token_sharing: 1, openai: 1 });
    expect(res.threads[0]).toMatchObject({ modelProvider: 'openai', updatedAt: 1 });
  });

  test('forwards query params and serializes prices back to snake_case', async () => {
    const api = apiWith(respond(200, { prices: [], rows: [], nextCursor: null }));
    await api.requests({ from: 1, to: 2, status: 'failed', limit: 10 });
    expect(seen[0]!.url).toBe('/requests');
    expect(seen[0]!.params).toEqual({ from: 1, to: 2, status: 'failed', limit: 10 });
    await api.failures({ limit: 5 });
    expect(seen[1]!.url).toBe('/failures');
    await api.trace('rej:a/b');
    expect(seen[2]!.url).toBe('/requests/rej%3Aa%2Fb');
    await api.setPrices([
      {
        modelPattern: 'x*',
        input: 1,
        cachedInput: 2,
        cacheWrite: 3,
        output: 4,
        effectiveFrom: 0,
      },
    ]);
    expect(seen[3]!.method).toBe('put');
    expect(JSON.parse(String(seen[3]!.data))).toEqual({
      prices: [
        {
          model_pattern: 'x*',
          input: 1,
          cached_input: 2,
          cache_write: 3,
          output: 4,
          effective_from: 0,
        },
      ],
    });
    await api.switchCodexThreads(['t1']);
    expect(seen[4]!.url).toBe('/codex-threads/switch');
    expect(JSON.parse(String(seen[4]!.data))).toEqual({ ids: ['t1'] });
  });

  test('cooldownResets filters client-side by range', async () => {
    const api = apiWith(
      respond(200, {
        resets: [
          {
            ts: 10,
            auth_id: 'a',
            auth_index: 'i',
            model_key: '',
            note: null,
            reason: 'r',
            left: 0,
          },
          {
            ts: 99,
            auth_id: 'a',
            auth_index: 'i',
            model_key: 'm',
            note: null,
            reason: 'r',
            left: 0,
          },
        ],
      })
    );
    const rows = await api.cooldownResets({ from: 50, to: 100 });
    expect(rows.map((r) => r.ts)).toEqual([99]);
    expect(rows[0]!.modelKey).toBe('m');
  });

  describe('health', () => {
    test('resolves {available:false} on network error', async () => {
      expect(await apiWith(networkError).health()).toEqual({ available: false });
    });

    test('resolves {available:false} on 404', async () => {
      expect(await apiWith(respond(404, { error: 'not found' })).health()).toEqual({
        available: false,
      });
    });

    test('resolves degraded when the collector answers 503 with ingest auth_failed', async () => {
      const health = await apiWith(
        respond(503, { error: 'collector unavailable', ingest: { state: 'auth_failed' } })
      ).health();
      expect(health).toEqual({ available: true, degraded: true, ingest: { state: 'auth_failed' } });
    });

    test('resolves available with the ingest status on 200', async () => {
      const health = await apiWith(
        respond(200, { ingest: { state: 'subscribed', last_record_ts: 7 }, snapshot_at: 9 })
      ).health();
      expect(health).toMatchObject({
        available: true,
        ingest: { state: 'subscribed', lastRecordTs: 7 },
        snapshotAt: 9,
      });
    });
  });

  test('a collector 401 never emits unauthorized (never logs the panel out) and reads as a key mismatch', async () => {
    const api = apiWith(respond(401, { error: 'unauthorized' }));
    await expect(api.summary({ from: 1, to: 2 })).rejects.toMatchObject({
      name: 'ApiError',
      status: 401,
    });
    expect(events).toEqual([]);
    expect(await api.health()).toEqual({ available: false, keyMismatch: true });
    expect(events).toEqual([]);
  });

  test('a management 401 on the shared client still emits unauthorized', async () => {
    await expect(
      apiClient.get('/config', { adapter: respond(401, { error: 'unauthorized' }) })
    ).rejects.toMatchObject({ status: 401 });
    expect(events).toEqual(['unauthorized']);
  });

  test('a stale session does not emit unauthorized after the connection changed', async () => {
    const api = createCollectorApi(() => apiClient, {
      adapter: async (config) => {
        apiClient.setConfig({ apiBase: 'https://other.invalid', managementKey: 'k2' });
        throw { isAxiosError: true, message: 'x', config, response: { status: 401, data: {} } };
      },
    });
    await expect(api.chains()).rejects.toThrow();
    expect(events).toEqual([]);
  });

  test('reads and updates smart scheduler config via /scheduler', async () => {
    const payload = {
      config: {
        enabled: { claude: true, codex: false },
        low_quota_threshold: 0.03,
        weekly_guard_threshold: 0.1,
      },
      decisions: {
        claude: { enabled: true, primary: 'Claude a11…', reason: 'earliest_reset', evaluated_at: 10 },
        codex: { enabled: false, primary: 'Codex b22…', reason: 'disabled', evaluated_at: 10 },
      },
      recent_changes: [
        {
          ts: 9,
          family: 'claude',
          account: 'Claude a11…',
          account_key: 'abc123def456',
          old_priority: 0,
          new_priority: 10,
          reason: 'low_quota_preswitch',
        },
      ],
    };
    const api = apiWith(respond(200, payload));
    const got = await api.scheduler();
    expect(got.config).toEqual({
      enabled: { claude: true, codex: false },
      lowQuotaThreshold: 0.03,
      weeklyGuardThreshold: 0.1,
    });
    expect(got.decisions.claude).toMatchObject({ primary: 'Claude a11…', reason: 'earliest_reset', evaluatedAt: 10 });
    expect(got.recentChanges[0]).toMatchObject({ oldPriority: 0, newPriority: 10, accountKey: 'abc123def456' });

    await api.setScheduler({ enabled: { codex: true }, lowQuotaThreshold: 0.03 });
    expect(seen[1]!.method).toBe('put');
    expect(seen[1]!.url).toBe('/scheduler');
    expect(JSON.parse(String(seen[1]!.data))).toEqual({
      enabled: { codex: true },
      low_quota_threshold: 0.03,
    });
  });
});
