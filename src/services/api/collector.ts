/**
 * Collector API: read-only analytics service served next to the management API
 * (`${apiBase}/collector/v1`). Reuses apiClient's bearer auth, error normalization,
 * and connection-revision stale-request guard. A collector 401 means the collector's own
 * management key differs from the panel's; it never emits `unauthorized` (no logout).
 */

import type { AxiosRequestConfig } from 'axios';
import type {
  CollectorBreakdown,
  CollectorBreakdownQuery,
  CollectorChains,
  CollectorCodexSwitchResult,
  CollectorCodexThreads,
  CollectorCooldownReset,
  CollectorFailuresQuery,
  CollectorHealth,
  CollectorQuotaOut,
  CollectorPrice,
  CollectorRange,
  CollectorRequestsPage,
  CollectorRequestsQuery,
  CollectorScheduledProvider,
  CollectorSchedulerStatus,
  CollectorSummary,
  CollectorTimeseries,
  CollectorTimeseriesQuery,
  CollectorTrace,
} from '@/types/collector';
import { isRecord } from '@/utils/helpers';
import { apiClient } from './client';

export const COLLECTOR_API_PREFIX = '/collector/v1';

type CollectorTransport = ReturnType<typeof apiClient.captureConnectionAt>;

/** Fields whose child keys are data (provider names, error reasons), not field names. */
const OPAQUE_KEY_MAPS = new Set(['byProvider', 'badReasons']);

const toCamel = (key: string): string =>
  key.replace(/_+([a-z0-9])/g, (_, c: string) => c.toUpperCase());
const toSnake = (key: string): string => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

const mapKeys = (value: unknown, convert: (key: string) => string, opaque: boolean): unknown => {
  if (Array.isArray(value)) return value.map((item) => mapKeys(item, convert, false));
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const name = opaque ? key : convert(key);
    out[name] = mapKeys(child, convert, !opaque && OPAQUE_KEY_MAPS.has(convert(key)));
  }
  return out;
};

/** snake_case -> camelCase for field names; opaque data maps keep their keys. */
export const camelizeKeys = <T>(value: unknown): T => mapKeys(value, toCamel, false) as T;

const snakeizeKeys = (value: unknown): unknown => mapKeys(value, toSnake, false);

const toPercent = (fraction: unknown): number | null =>
  typeof fraction === 'number' && Number.isFinite(fraction) ? fraction * 100 : null;

const withPercent = (q: CollectorQuotaOut): CollectorQuotaOut => ({
  ...q,
  leftPercent: toPercent(q.left),
});

/** The collector reports quota `left` as a 0..1 fraction; the UI bars take percent. */
export const normalizeChains = (chains: CollectorChains): CollectorChains => ({
  ...chains,
  families: chains.families.map((lane) => ({
    ...lane,
    nodes: lane.nodes.map((node) => ({ ...node, quota: node.quota.map(withPercent) })),
  })),
  antigravity: { ...chains.antigravity, quota: chains.antigravity.quota.map(withPercent) },
});

const UNAVAILABLE: CollectorHealth = { available: false };

const readStatus = (error: unknown): number | undefined =>
  isRecord(error) && typeof error.status === 'number' ? error.status : undefined;

const readData = (error: unknown): unknown => (isRecord(error) ? error.data : undefined);

export const createCollectorApi = (
  getClient: () => typeof apiClient,
  requestConfig: AxiosRequestConfig = {}
) => {
  /** Pinned per call: responses from a replaced connection cannot emit events. */
  const transport = (): CollectorTransport => getClient().captureConnectionAt(COLLECTOR_API_PREFIX, undefined, { emitUnauthorized: false });

  const get = async <T>(url: string, params?: object): Promise<T> =>
    camelizeKeys<T>(await transport().get(url, { ...requestConfig, params }));

  const send = async <T>(method: 'put' | 'post', url: string, body: unknown): Promise<T> =>
    camelizeKeys<T>(await transport()[method](url, body, requestConfig));

  return {
    /** Never throws: an absent collector is a normal state for older backends. */
    async health(): Promise<CollectorHealth> {
      try {
        const data =
          await get<Omit<Extract<CollectorHealth, { available: true }>, 'available'>>('/health');
        return { ...data, available: true };
      } catch (error) {
        if (readStatus(error) === 503) {
          const body = camelizeKeys<{ ingest?: { state?: unknown } }>(readData(error));
          if (body?.ingest?.state === 'auth_failed') {
            return { available: true, degraded: true, ingest: { state: 'auth_failed' } };
          }
        }
        if (readStatus(error) === 401) return { available: false, keyMismatch: true };
        return UNAVAILABLE;
      }
    },

    summary: (range: CollectorRange = {}) => get<CollectorSummary>('/summary', range),
    timeseries: (query: CollectorTimeseriesQuery = {}) =>
      get<CollectorTimeseries>('/timeseries', query),
    breakdown: (query: CollectorBreakdownQuery = {}) =>
      get<CollectorBreakdown>('/breakdown', query),
    requests: (query: CollectorRequestsQuery = {}) =>
      get<CollectorRequestsPage>('/requests', query),
    trace: (id: string) => get<CollectorTrace>(`/requests/${encodeURIComponent(id)}`),
    failures: (query: CollectorFailuresQuery = {}) =>
      get<CollectorRequestsPage>('/failures', query),
    chains: async () => normalizeChains(await get<CollectorChains>('/chains')),

    async prices(): Promise<CollectorPrice[]> {
      return (await get<{ prices: CollectorPrice[] }>('/prices')).prices;
    },
    async setPrices(prices: CollectorPrice[]): Promise<CollectorPrice[]> {
      const res = await send<{ prices: CollectorPrice[] }>('put', '/prices', {
        prices: snakeizeKeys(prices),
      });
      return res.prices;
    },

    codexThreads: (summaryOnly = false) =>
      get<CollectorCodexThreads>('/codex-threads', summaryOnly ? { summary: '1' } : undefined),
    switchCodexThreads: (ids: string[] | 'all') =>
      send<CollectorCodexSwitchResult>('post', '/codex-threads/switch', { ids }),

    /** The endpoint returns the full log; the range is applied client-side. */
    async cooldownResets(range: CollectorRange = {}): Promise<CollectorCooldownReset[]> {
      const { resets } = await get<{ resets: CollectorCooldownReset[] }>('/cooldown-resets');
      const { from = -Infinity, to = Infinity } = range;
      return resets.filter((r) => r.ts >= from && r.ts < to);
    },

    scheduler: () => get<CollectorSchedulerStatus>('/scheduler'),
    setScheduler: (patch: {
      enabled?: Partial<Record<CollectorScheduledProvider, boolean>>;
      lowQuotaThreshold?: number;
      weeklyGuardThreshold?: number;
    }) => send<CollectorSchedulerStatus>('put', '/scheduler', snakeizeKeys(patch)),

    async refreshAntigravity(): Promise<CollectorChains['antigravity']> {
      const res = await send<CollectorChains['antigravity']>('post', '/antigravity/refresh', {});
      return { ...res, quota: res.quota.map(withPercent) };
    },

    async refreshQuotas(): Promise<CollectorChains> {
      return normalizeChains(await send<CollectorChains>('post', '/quotas/refresh', {}));
    },
  };
};

export const collectorApi = createCollectorApi(() => apiClient);
