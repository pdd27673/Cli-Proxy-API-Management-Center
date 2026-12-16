export type PeriodKind = 'today' | 'week' | '7d' | '30d' | 'custom';
export type PeriodBucket = 'hour' | 'day';

export interface PeriodRange {
  /** Inclusive, epoch ms. */
  from: number;
  /** Exclusive, epoch ms. */
  to: number;
  bucket: PeriodBucket;
}

export const PERIOD_KINDS: PeriodKind[] = ['today', 'week', '7d', '30d', 'custom'];

/**
 * Local midnight `days` calendar days from the day of `date`. Calendar arithmetic (not
 * `+ 24h`) keeps day bounds right across DST changes.
 */
const localMidnight = (date: Date, days = 0): Date =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);

/**
 * Note: the collector buckets days in Europe/London, and the panel assumes it runs on the
 * same machine and zone, so local day bounds here line up with the collector's day buckets.
 *
 * Time range for a period picker choice, in the runtime's local zone. Weeks start on Monday.
 * `to` is the exclusive end (the next local midnight), so day bounds are DST-correct.
 */
export function periodRange(
  kind: PeriodKind,
  now: Date,
  custom?: { from: Date; to: Date }
): PeriodRange {
  switch (kind) {
    case 'week': {
      const sinceMonday = (now.getDay() + 6) % 7;
      return {
        from: localMidnight(now, -sinceMonday).getTime(),
        to: localMidnight(now, 7 - sinceMonday).getTime(),
        bucket: 'hour',
      };
    }
    case '7d':
      return {
        from: localMidnight(now, -6).getTime(),
        to: localMidnight(now, 1).getTime(),
        bucket: 'day',
      };
    case '30d':
      return {
        from: localMidnight(now, -29).getTime(),
        to: localMidnight(now, 1).getTime(),
        bucket: 'day',
      };
    case 'custom': {
      if (!custom) break;
      const [first, last] =
        custom.from.getTime() <= custom.to.getTime()
          ? [custom.from, custom.to]
          : [custom.to, custom.from];
      return {
        from: localMidnight(first).getTime(),
        to: localMidnight(last, 1).getTime(),
        bucket: 'day',
      };
    }
    default:
      break;
  }
  return {
    from: localMidnight(now).getTime(),
    to: localMidnight(now, 1).getTime(),
    bucket: 'hour',
  };
}

const pad = (n: number) => String(n).padStart(2, '0');

/** `YYYY-MM-DD` for an `<input type="date">`, from the local calendar date. */
export const dateInputValue = (date: Date): string =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

/** Local midnight for a `YYYY-MM-DD` value; null when empty or not a real date. */
export const parseDateInput = (value: string): Date | null => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(y, m - 1, d);
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d
    ? date
    : null;
};

export type CustomRangeError = 'empty' | 'order';

/** Why a custom From/To pair can't be used (empty or reversed), or null when it is fine. */
export const customRangeError = (from: string, to: string): CustomRangeError | null => {
  const a = parseDateInput(from);
  const b = parseDateInput(to);
  if (!a || !b) return 'empty';
  return a.getTime() > b.getTime() ? 'order' : null;
};
