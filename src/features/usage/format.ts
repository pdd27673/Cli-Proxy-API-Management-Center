import type { CollectorSummary } from '@/types/collector';

/** Compact count (1.93M); never NaN. */
export const formatCompact = (value: number | null | undefined, locale: string): string => {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 2 }).format(
    value
  );
};

export const formatCount = (value: number, locale: string): string =>
  new Intl.NumberFormat(locale).format(Number.isFinite(value) ? value : 0);

/** (requests - failed) / requests; null when there were no requests. */
export const successRate = (
  summary: Pick<CollectorSummary, 'requests' | 'failed'>
): number | null =>
  summary.requests > 0 ? (summary.requests - summary.failed) / summary.requests : null;

export const formatPercent = (value: number | null, locale: string): string =>
  value === null || !Number.isFinite(value)
    ? '—'
    : new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 }).format(value);

/** Day-level label for a bucket start: hour buckets show the clock, day buckets the date. */
export const formatBucket = (ms: number, bucket: 'hour' | 'day', locale: string): string => {
  const d = new Date(ms);
  if (bucket === 'hour') {
    return new Intl.DateTimeFormat(locale, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d);
  }
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }).format(d);
};
