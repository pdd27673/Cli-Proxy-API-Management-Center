import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { collectorApi } from '@/services/api/collector';
import { nowMs } from '@/features/dashboard/format';
import { useAuthStore } from '@/stores';
import type {
  CollectorHealth,
  CollectorPrice,
  CollectorRequestRow,
  CollectorRequestsQuery,
} from '@/types/collector';
import { NO_FILTERS, type RequestFilterValue } from '../filters';
import type { CustomDates } from '../components/PeriodPicker';
import {
  customRangeError,
  dateInputValue,
  parseDateInput,
  periodRange,
  type PeriodKind,
} from '../periods';
import {
  EMPTY_USAGE,
  loadUsage,
  savePricesAndReload,
  type UsageApi,
  type UsageData,
} from '../usageData';

const PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 300;

const today = (): string => dateInputValue(new Date(nowMs()));

const failMessage = (e: unknown) => (e instanceof Error ? e.message : 'error');

const requestQuery = (
  range: { from: number; to: number },
  filters: RequestFilterValue,
  cursor?: string
): CollectorRequestsQuery => ({
  from: range.from,
  to: range.to,
  limit: PAGE_SIZE,
  cursor,
  status: (filters.status || undefined) as CollectorRequestsQuery['status'],
  client: filters.client || undefined,
  account: filters.account || undefined,
  model: filters.model || undefined,
  q: filters.q.trim() || undefined,
});

/**
 * Usage page state: totals/chart/breakdowns for the period, and a separately paged request
 * list for the filters. Every response is dropped when a newer load, or a different
 * connection, has superseded it.
 */
export function useUsage(api: UsageApi = collectorApi) {
  const connected = useAuthStore((state) => state.connectionStatus === 'connected');
  const apiBase = useAuthStore((state) => state.apiBase);

  const [period, setPeriod] = useState<PeriodKind>('today');
  const [custom, setCustom] = useState<CustomDates>(() => ({ from: today(), to: today() }));
  const [filters, setFilters] = useState<RequestFilterValue>(NO_FILTERS);
  const [tick, setTick] = useState(0);

  const [health, setHealth] = useState<CollectorHealth | null>(null);
  const [data, setData] = useState<UsageData>(EMPTY_USAGE);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [rows, setRows] = useState<CollectorRequestRow[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [rowsLoading, setRowsLoading] = useState(true);
  const [rowsError, setRowsError] = useState<string | null>(null);
  const [rowsTick, setRowsTick] = useState(0);

  const dataGen = useRef(0);
  const rowsGen = useRef(0);

  const range = useMemo(() => {
    const from = parseDateInput(custom.from);
    const to = parseDateInput(custom.to);
    // `tick` re-reads "now" on refresh.
    void tick;
    return periodRange(period, new Date(nowMs()), from && to ? { from, to } : undefined);
  }, [period, custom.from, custom.to, tick]);

  const invalidRange = period === 'custom' && customRangeError(custom.from, custom.to) !== null;

  useEffect(() => {
    if (!connected || invalidRange) return;
    const mine = ++dataGen.current;
    const fresh = () => dataGen.current === mine;
    // Resets for a new load, deferred so the effect itself stays free of synchronous setState.
    queueMicrotask(() => {
      if (!fresh()) return;
      setLoading(true);
      setError(null);
    });
    void (async () => {
      const h = await api.health();
      if (!fresh()) return;
      setHealth(h);
      if (!h.available) {
        setData(EMPTY_USAGE);
        setLoading(false);
        return;
      }
      const next = await loadUsage(api, range);
      if (!fresh()) return;
      setData(next);
      setError(Object.values(next).every((v) => v === null) ? 'load' : null);
      setLoading(false);
    })();
    return () => {
      dataGen.current += 1;
    };
  }, [api, connected, apiBase, range, invalidRange]);

  useEffect(() => {
    if (!connected || invalidRange || health?.available === false) return;
    const mine = ++rowsGen.current;
    const fresh = () => rowsGen.current === mine;
    queueMicrotask(() => {
      if (!fresh()) return;
      setRowsLoading(true);
      setRowsError(null);
    });
    const timer = window.setTimeout(
      () => {
        api.requests(requestQuery(range, filters)).then(
          (page) => {
            if (!fresh()) return;
            setRows(page.rows);
            setCursor(page.nextCursor);
            setRowsLoading(false);
          },
          (e: unknown) => {
            if (!fresh()) return;
            setRowsError(failMessage(e));
            setRowsLoading(false);
          }
        );
      },
      filters.q ? SEARCH_DEBOUNCE_MS : 0
    );
    return () => {
      window.clearTimeout(timer);
      rowsGen.current += 1;
    };
  }, [api, connected, apiBase, range, filters, health?.available, rowsTick, invalidRange]);

  const loadMore = useCallback(() => {
    if (!cursor) return;
    const mine = ++rowsGen.current;
    setRowsLoading(true);
    api.requests(requestQuery(range, filters, cursor)).then(
      (page) => {
        if (rowsGen.current !== mine) return;
        setRows((current) => [...current, ...page.rows]);
        setCursor(page.nextCursor);
        setRowsLoading(false);
      },
      (e: unknown) => {
        if (rowsGen.current !== mine) return;
        setRowsError(failMessage(e));
        setRowsLoading(false);
      }
    );
  }, [api, cursor, filters, range]);

  const refresh = useCallback(() => {
    setTick((n) => n + 1);
    setRowsTick((n) => n + 1);
  }, []);

  const retryRows = useCallback(() => setRowsTick((n) => n + 1), []);

  const loadPrices = useCallback((): Promise<CollectorPrice[]> => api.prices(), [api]);

  /** Saves, then refetches everything so history is re-costed. Rejects on a failed save. */
  const savePrices = useCallback(
    async (prices: CollectorPrice[]) => {
      // A rejected save leaves any in-flight load, `data` and `loading` untouched.
      let mine = 0;
      const next = await savePricesAndReload(api, prices, range, () => {
        mine = ++dataGen.current;
      });
      if (dataGen.current === mine) {
        setData(next);
        setLoading(false);
      }
      setRowsTick((n) => n + 1);
    },
    [api, range]
  );

  return {
    connected,
    health,
    period,
    setPeriod,
    custom,
    setCustom,
    bucket: range.bucket,
    invalidRange,
    filters,
    setFilters,
    data,
    loading,
    error,
    rows,
    rowsLoading,
    rowsError,
    hasMore: cursor !== null,
    loadMore,
    retryRows,
    refresh,
    loadPrices,
    savePrices,
    maxDate: today(),
  };
}
