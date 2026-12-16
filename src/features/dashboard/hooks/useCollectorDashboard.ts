import { useCallback, useEffect, useRef, useState } from 'react';
import { collectorApi } from '@/services/api/collector';
import { useAuthStore, useLastUpdatedStore } from '@/stores';
import type {
  CollectorChains,
  CollectorCodexThreads,
  CollectorHealth,
  CollectorRequestsPage,
  CollectorScheduledProvider,
  CollectorSchedulerStatus,
  CollectorSummary,
  CollectorTimeseries,
} from '@/types/collector';
import { startOfLocalDay } from '../format';

const POLL_MS = 60_000;

export interface CollectorDashboardData {
  health: CollectorHealth | null;
  today: CollectorSummary | null;
  week: CollectorSummary | null;
  chains: CollectorChains | null;
  scheduler: CollectorSchedulerStatus | null;
  timeseries: CollectorTimeseries | null;
  requests: CollectorRequestsPage | null;
  threads: CollectorCodexThreads | null;
}

const EMPTY: CollectorDashboardData = {
  health: null,
  today: null,
  week: null,
  chains: null,
  scheduler: null,
  timeseries: null,
  requests: null,
  threads: null,
};

const settled = <T>(result: PromiseSettledResult<T>): T | null =>
  result.status === 'fulfilled' ? result.value : null;

/**
 * Loads every collector-backed section in parallel. A section that fails stays null so the
 * rest still renders. Responses from a superseded load (or another connection) are dropped.
 */
export function useCollectorDashboard() {
  const connected = useAuthStore((state) => state.connectionStatus === 'connected');
  const apiBase = useAuthStore((state) => state.apiBase);
  const [data, setData] = useState<CollectorDashboardData>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [schedulerBusy, setSchedulerBusy] = useState<Partial<Record<CollectorScheduledProvider, boolean>>>({});
  const [refreshingQuotas, setRefreshingQuotas] = useState(false);
  const generation = useRef(0);
  const threadsLoadedRef = useRef(false);

  const load = useCallback(async (includeThreadsSummary = true) => {
    if (!connected) return;
    const mine = ++generation.current;
    const fresh = () => generation.current === mine;

    const health = await collectorApi.health();
    if (!fresh()) return;
    if (!health.available) {
      threadsLoadedRef.current = false;
      setData({ ...EMPTY, health });
      setLoading(false);
      useLastUpdatedStore.getState().mark();
      return;
    }

    const now = Date.now();
    const dayStart = startOfLocalDay(now);
    const shouldFetchThreads = includeThreadsSummary || !threadsLoadedRef.current;
    const [today, week, chains, scheduler, timeseries, requests, threads] = await Promise.allSettled([
      collectorApi.summary({ from: dayStart }),
      collectorApi.summary({ from: startOfLocalDay(now, 6) }),
      collectorApi.chains(),
      collectorApi.scheduler(),
      collectorApi.timeseries({ from: dayStart, bucket: 'hour', by: 'family' }),
      collectorApi.requests({ limit: 8 }),
      shouldFetchThreads ? collectorApi.codexThreads(true) : Promise.resolve(null),
    ]);
    if (!fresh()) return;
    const nextThreads = shouldFetchThreads ? settled(threads) : null;
    if (nextThreads) threadsLoadedRef.current = true;
    setData((cur) => ({
      health,
      today: settled(today),
      week: settled(week),
      chains: settled(chains),
      scheduler: settled(scheduler),
      timeseries: settled(timeseries),
      requests: settled(requests),
      // Preserve loaded full thread rows if user already opened the Review dialog.
      threads: nextThreads
        ? cur.threads && cur.threads.threads.length > 0 && cur.threads.total === nextThreads.total
          ? cur.threads
          : nextThreads
        : cur.threads,
    }));
    setLoading(false);
    useLastUpdatedStore.getState().mark();
  }, [connected]);

  const loadFullThreads = useCallback(async () => {
    try {
      const full = await collectorApi.codexThreads(false);
      threadsLoadedRef.current = true;
      setData((cur) => ({ ...cur, threads: full }));
    } catch {
      // keep summary count
    }
  }, []);

  useEffect(() => {
    if (!connected) return;
    let timer: number | undefined;
    const stop = () => {
      if (timer !== undefined) window.clearInterval(timer);
      timer = undefined;
    };
    const start = () => {
      stop();
      timer = window.setInterval(() => void load(false), POLL_MS);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        stop();
      } else {
        void load(false);
        start();
      }
    };
    void load(true);
    if (document.visibilityState !== 'hidden') start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
      generation.current += 1;
    };
  }, [connected, apiBase, load]);

  const toggleScheduler = useCallback(
    async (provider: CollectorScheduledProvider, enabled: boolean) => {
      setSchedulerBusy((cur) => ({ ...cur, [provider]: true }));
      try {
        const updated = await collectorApi.setScheduler({ enabled: { [provider]: enabled } });
        setData((cur) => ({ ...cur, scheduler: updated }));
        void load();
      } catch {
        // leave current state; next poll reconciles
      } finally {
        setSchedulerBusy((cur) => ({ ...cur, [provider]: false }));
      }
    },
    [load]
  );

  const refreshAllQuotas = useCallback(async () => {
    setRefreshingQuotas(true);
    try {
      const chains = await collectorApi.refreshQuotas();
      setData((cur) => ({ ...cur, chains }));
      await load();
    } catch {
      // leave current readings; user can retry
    } finally {
      setRefreshingQuotas(false);
    }
  }, [load]);

  const refresh = useCallback(() => load(true), [load]);

  return {
    ...data,
    loading,
    connected,
    schedulerBusy,
    refreshingQuotas,
    toggleScheduler,
    refreshAllQuotas,
    loadFullThreads,
    refresh,
  };
}
