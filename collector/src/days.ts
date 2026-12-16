import { londonDayOf } from './db';

const DAY = 86_400_000;
const shift = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

/** London days to (re)roll up: the `back` days ending at yesterday (calendar arithmetic, DST-safe). Oldest first. */
export function rollupDays(now: number, back = 7): string[] {
  const yesterday = shift(londonDayOf(now), -1);
  return Array.from({ length: back }, (_, i) => shift(yesterday, i - (back - 1)));
}

/**
 * Once-per-local-day job with catch-up: `startup()` always runs it; `tick()` runs it the first time
 * it is called on a local day at or after 00:05, whatever the hour (a sleeping machine or a late
 * start must not skip a day).
 */
export function dailyRunner(run: () => void, now: () => Date = () => new Date()) {
  let lastKey = '';
  const key = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  return {
    startup() {
      lastKey = key(now());
      run();
    },
    tick() {
      const d = now();
      if (d.getHours() === 0 && d.getMinutes() < 5) return;
      const k = key(d);
      if (k === lastKey) return;
      lastKey = k;
      run();
    },
  };
}
