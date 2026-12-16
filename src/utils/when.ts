/** Local HH:MM for an epoch-millisecond timestamp. */
export const formatClock = (ms: number): string => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

/** Local HH:MM:SS for an epoch-millisecond timestamp. */
export const formatClockSeconds = (ms: number): string =>
  `${formatClock(ms)}:${String(new Date(ms).getSeconds()).padStart(2, '0')}`;

/** Current time; a function so render code stays free of direct impure calls. */
export const nowMs = (): number => Date.now();

/** HH:MM, prefixed with a short weekday when the moment is not today (local). */
export const formatWhen = (ms: number, locale: string, now: number = nowMs()): string => {
  const clock = formatClock(ms);
  const d = new Date(ms);
  const n = new Date(now);
  if (d.toDateString() === n.toDateString()) return clock;
  return `${new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(d)} ${clock}`;
};

/** Like {@link formatWhen} but with seconds, for request tables. */
export const formatWhenSeconds = (ms: number, locale: string, now: number = nowMs()): string => {
  const clock = formatClockSeconds(ms);
  const d = new Date(ms);
  if (d.toDateString() === new Date(now).toDateString()) return clock;
  return `${new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(d)} ${clock}`;
};

/** "5 minutes ago" in the UI language. */
export const formatAge = (ms: number, now: number, locale: string): string => {
  const minutes = Math.max(0, Math.round((now - ms) / 60_000));
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'always' });
  if (minutes < 60) return rtf.format(-minutes, 'minute');
  if (minutes < 60 * 48) return rtf.format(-Math.round(minutes / 60), 'hour');
  return rtf.format(-Math.round(minutes / 1440), 'day');
};
