import type { collectorApi } from '@/services/api/collector';
import type {
  CollectorBreakdown,
  CollectorPrice,
  CollectorSummary,
  CollectorTimeseries,
} from '@/types/collector';
import type { PeriodRange } from './periods';

/** The collector calls this feature uses; injectable so tests need no network. */
export type UsageApi = Pick<
  typeof collectorApi,
  'health' | 'summary' | 'timeseries' | 'breakdown' | 'requests' | 'prices' | 'setPrices'
>;

export interface UsageData {
  summary: CollectorSummary | null;
  timeseries: CollectorTimeseries | null;
  account: CollectorBreakdown | null;
  model: CollectorBreakdown | null;
  client: CollectorBreakdown | null;
}

export const EMPTY_USAGE: UsageData = {
  summary: null,
  timeseries: null,
  account: null,
  model: null,
  client: null,
};

const settled = <T>(result: PromiseSettledResult<T>): T | null =>
  result.status === 'fulfilled' ? result.value : null;

/** Loads every section for the period in parallel; a section that fails stays null. */
export async function loadUsage(
  api: Pick<UsageApi, 'summary' | 'timeseries' | 'breakdown'>,
  range: PeriodRange
): Promise<UsageData> {
  const { from, to, bucket } = range;
  const [summary, timeseries, account, model, client] = await Promise.allSettled([
    api.summary({ from, to }),
    api.timeseries({ from, to, bucket, by: 'family' }),
    api.breakdown({ from, to, by: 'account' }),
    api.breakdown({ from, to, by: 'model' }),
    api.breakdown({ from, to, by: 'client' }),
  ]);
  return {
    summary: settled(summary),
    timeseries: settled(timeseries),
    account: settled(account),
    model: settled(model),
    client: settled(client),
  };
}

/**
 * Prices are applied when data is read, so after a save every figure is refetched to
 * re-cost history. A failed save rejects without refetching.
 */
export async function savePricesAndReload(
  api: Pick<UsageApi, 'setPrices' | 'summary' | 'timeseries' | 'breakdown'>,
  prices: CollectorPrice[],
  range: PeriodRange,
  /** Runs once the save succeeded, before the refetch (never on a failed save). */
  onSaved?: () => void
): Promise<UsageData> {
  await api.setPrices(prices);
  onSaved?.();
  return loadUsage(api, range);
}

/** Model names the collector could not price, from the totals and the chart. */
export const unpricedModels = (data: UsageData): string[] => {
  const names = new Set<string>([
    ...(data.summary?.costUnpriced ?? []),
    ...(data.timeseries?.costUnpriced ?? []),
  ]);
  return [...names].sort();
};
