import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { collectorApi } from '@/services/api/collector';
import { useAuthStore } from '@/stores';
import type { FilterOption, RequestFilterOptions, RequestFilterValue } from '@/features/usage/filters';
import { NO_FILTERS } from '@/features/usage/filters';
import type {
  CollectorCooldownReset,
  CollectorHealth,
  CollectorRequestRow,
  CollectorRequestsQuery,
  CollectorTrace,
} from '@/types/collector';

const PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 300;

type LogsRequestsApi = Pick<
  typeof collectorApi,
  'health' | 'requests' | 'trace' | 'cooldownResets'
>;

const failMessage = (e: unknown) => (e instanceof Error ? e.message : 'error');

const toQuery = (filters: RequestFilterValue, cursor?: string): CollectorRequestsQuery => ({
  limit: PAGE_SIZE,
  cursor,
  status: (filters.status || undefined) as CollectorRequestsQuery['status'],
  client: filters.client || undefined,
  account: filters.account || undefined,
  model: filters.model || undefined,
  q: filters.q.trim() || undefined,
});

const unique = (values: string[]) => [...new Set(values)].sort();

/** Account options keyed by the opaque account key; rows without one cannot be filtered on. */
export const uniqueAccounts = (rows: CollectorRequestRow[]): FilterOption[] => {
  const byKey = new Map<string, string>();
  for (const r of rows) if (r.accountKey) byKey.set(r.accountKey, r.account);
  return [...byKey].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
};

/**
 * Logs > Requests state: filtered, paged list plus the selected request's trace. Every
 * response is dropped when a newer load (or a different connection) has superseded it.
 */
export function useLogsRequests(active = true, api: LogsRequestsApi = collectorApi) {
  const connected = useAuthStore((state) => state.connectionStatus === 'connected');
  const apiBase = useAuthStore((state) => state.apiBase);

  const [filters, setFilters] = useState<RequestFilterValue>(NO_FILTERS);
  const [health, setHealth] = useState<CollectorHealth | null>(null);
  const [rows, setRows] = useState<CollectorRequestRow[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const [selected, setSelected] = useState<CollectorRequestRow | null>(null);
  const [trace, setTrace] = useState<{ id: string; value: CollectorTrace } | null>(null);
  const [traceLoading, setTraceLoading] = useState(false);
  const [traceError, setTraceError] = useState<string | null>(null);
  const [traceTick, setTraceTick] = useState(0);
  const [resets, setResets] = useState<CollectorCooldownReset[]>([]);

  const listGen = useRef(0);
  const loadingMore = useRef(false);
  const traceGen = useRef(0);

  useEffect(() => {
    if (!connected || !active) return;
    loadingMore.current = false;
    const mine = ++listGen.current;
    const fresh = () => listGen.current === mine;
    queueMicrotask(() => {
      if (!fresh()) return;
      setLoading(true);
      setError(null);
    });
    const timer = window.setTimeout(
      () => {
        void (async () => {
          const h = await api.health();
          if (!fresh()) return;
          setHealth(h);
          if (!h.available) {
            setRows([]);
            setLoading(false);
            return;
          }
          api.cooldownResets().then(
            (list) => fresh() && setResets(list),
            () => fresh() && setResets([])
          );
          api.requests(toQuery(filters)).then(
            (page) => {
              if (!fresh()) return;
              setRows(page.rows);
              setCursor(page.nextCursor);
              setLoading(false);
            },
            (e: unknown) => {
              if (!fresh()) return;
              setError(failMessage(e));
              setLoading(false);
            }
          );
        })();
      },
      filters.q ? SEARCH_DEBOUNCE_MS : 0
    );
    return () => {
      window.clearTimeout(timer);
      listGen.current += 1;
      loadingMore.current = false;
    };
  }, [api, connected, active, apiBase, filters, tick]);

  const selectedId = selected?.id ?? null;
  useEffect(() => {
    if (!connected || !active || selectedId === null) return;
    const mine = ++traceGen.current;
    const fresh = () => traceGen.current === mine;
    queueMicrotask(() => {
      if (!fresh()) return;
      setTraceLoading(true);
      setTraceError(null);
    });
    api.trace(selectedId).then(
      (value) => {
        if (!fresh()) return;
        setTrace({ id: selectedId, value });
        setTraceLoading(false);
      },
      (e: unknown) => {
        if (!fresh()) return;
        setTraceError(failMessage(e));
        setTraceLoading(false);
      }
    );
    return () => {
      traceGen.current += 1;
    };
  }, [api, connected, active, apiBase, selectedId, traceTick]);

  const loadMore = useCallback(() => {
    if (!cursor || loadingMore.current) return;
    loadingMore.current = true;
    const mine = ++listGen.current;
    setLoading(true);
    setError(null);
    api.requests(toQuery(filters, cursor)).then(
      (page) => {
        if (listGen.current !== mine) return;
        loadingMore.current = false;
        setRows((current) => [...current, ...page.rows]);
        setCursor(page.nextCursor);
        setLoading(false);
      },
      (e: unknown) => {
        if (listGen.current !== mine) return;
        loadingMore.current = false;
        setError(failMessage(e));
        setLoading(false);
      }
    );
  }, [api, cursor, filters]);

  const options = useMemo<RequestFilterOptions>(
    () => ({
      clients: unique(rows.map((r) => r.client)),
      accounts: uniqueAccounts(rows),
      models: unique(rows.map((r) => r.model)),
    }),
    [rows]
  );

  return {
    connected,
    health,
    rows,
    loading,
    error,
    hasMore: cursor !== null,
    loadMore,
    retry: useCallback(() => setTick((n) => n + 1), []),
    refresh: useCallback(() => {
      setTick((n) => n + 1);
      setTraceTick((n) => n + 1);
    }, []),
    filters,
    setFilters,
    options,
    selected,
    select: setSelected,
    close: useCallback(() => setSelected(null), []),
    // A trace only counts while it belongs to the selected row.
    trace: trace && trace.id === selectedId ? trace.value : null,
    traceLoading,
    traceError: traceError,
    retryTrace: useCallback(() => setTraceTick((n) => n + 1), []),
    resets,
  };
}
