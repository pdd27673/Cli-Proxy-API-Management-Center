/**
 * Shared "does this need attention" thresholds, so every bar, metric and chip agrees.
 * Colour is applied only to the non-ok levels; healthy values stay neutral.
 */

export type QuotaLevel = 'ok' | 'low' | 'critical' | 'unknown';
export type RateLevel = 'ok' | 'low' | 'critical';

/** Healthy above 50 % left, low from 20 % up to and including 50 %, critical below 20 %. */
export const quotaLevel = (percentLeft: number | null | undefined): QuotaLevel => {
  if (percentLeft === null || percentLeft === undefined || !Number.isFinite(percentLeft)) {
    return 'unknown';
  }
  if (percentLeft > 50) return 'ok';
  if (percentLeft >= 20) return 'low';
  return 'critical';
};

/** Success rate as a fraction (0..1): below 90 % critical, below 98 % low, otherwise ok. */
export const successRateLevel = (rate: number | null | undefined): RateLevel => {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return 'ok';
  if (rate < 0.9) return 'critical';
  if (rate < 0.98) return 'low';
  return 'ok';
};

/** Failure rate as a fraction (0..1); the mirror of `successRateLevel`. */
export const failureRateLevel = (rate: number | null | undefined): RateLevel =>
  rate === null || rate === undefined || !Number.isFinite(rate)
    ? 'ok'
    : successRateLevel(1 - rate);

/** Data attribute value for non-ok levels; undefined keeps the markup clean when healthy. */
export const attentionLevel = (level: QuotaLevel | RateLevel): 'low' | 'critical' | undefined =>
  level === 'low' || level === 'critical' ? level : undefined;
