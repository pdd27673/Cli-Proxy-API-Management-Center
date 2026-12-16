import { describe, expect, test } from 'bun:test';

// Must be set before any Date is created; the DST cases below depend on it.
process.env.TZ = 'Europe/London';

const { periodRange, dateInputValue, parseDateInput } = await import('@/features/usage/periods');

const local = (y: number, m: number, d: number, h = 0, min = 0) =>
  new Date(y, m - 1, d, h, min).getTime();

describe('periodRange', () => {
  test('runs in the zone the test pinned', () => {
    // 2026-10-25 is 25 hours long in London.
    expect(local(2026, 10, 26) - local(2026, 10, 25)).toBe(25 * 3_600_000);
  });

  test('week starts on Monday 00:00 local (Wednesday 2026-12-16)', () => {
    const r = periodRange('week', new Date(2026, 11, 16, 10, 0));
    expect(r.from).toBe(local(2026, 12, 14));
    expect(r.to).toBe(local(2026, 12, 21));
    expect(r.bucket).toBe('hour');
  });

  test('on a Sunday the week still starts the Monday before', () => {
    const r = periodRange('week', new Date(2026, 11, 20, 23, 30));
    expect(r.from).toBe(local(2026, 12, 14));
  });

  test('on a Monday the week starts that day', () => {
    const r = periodRange('week', new Date(2026, 11, 14, 0, 0));
    expect(r.from).toBe(local(2026, 12, 14));
  });

  test('today is the local day, hourly', () => {
    const r = periodRange('today', new Date(2026, 11, 16, 10, 0));
    expect(r).toEqual({ from: local(2026, 12, 16), to: local(2026, 12, 17), bucket: 'hour' });
  });

  test('today across the autumn DST change spans 25 hours', () => {
    const r = periodRange('today', new Date(2026, 9, 25, 12, 0));
    expect(r.from).toBe(local(2026, 10, 25));
    expect(r.to).toBe(local(2026, 10, 26));
    expect(r.to - r.from).toBe(25 * 3_600_000);
  });

  test('today across the spring DST change spans 23 hours', () => {
    const r = periodRange('today', new Date(2026, 2, 29, 12, 0));
    expect(r.to - r.from).toBe(23 * 3_600_000);
  });

  test('7d and 30d end today and count calendar days, daily buckets', () => {
    const now = new Date(2026, 11, 16, 10, 0);
    expect(periodRange('7d', now)).toEqual({
      from: local(2026, 12, 10),
      to: local(2026, 12, 17),
      bucket: 'day',
    });
    expect(periodRange('30d', now)).toEqual({
      from: local(2026, 11, 17),
      to: local(2026, 12, 17),
      bucket: 'day',
    });
  });

  test('30d across DST still starts at local midnight', () => {
    const r = periodRange('30d', new Date(2026, 10, 3, 9, 0));
    expect(new Date(r.from).getHours()).toBe(0);
    expect(new Date(r.from).getDate()).toBe(5);
  });

  test('custom covers both end days inclusively, daily', () => {
    const r = periodRange('custom', new Date(2026, 11, 16), {
      from: new Date(2026, 11, 1, 15, 0),
      to: new Date(2026, 11, 3, 8, 0),
    });
    expect(r).toEqual({ from: local(2026, 12, 1), to: local(2026, 12, 4), bucket: 'day' });
  });

  test('custom with reversed ends is swapped; without dates falls back to today', () => {
    const swapped = periodRange('custom', new Date(2026, 11, 16), {
      from: new Date(2026, 11, 3),
      to: new Date(2026, 11, 1),
    });
    expect(swapped.from).toBe(local(2026, 12, 1));
    expect(swapped.to).toBe(local(2026, 12, 4));
    expect(periodRange('custom', new Date(2026, 11, 16)).from).toBe(local(2026, 12, 16));
  });
});

describe('date input helpers', () => {
  test('round-trip local calendar dates', () => {
    expect(dateInputValue(new Date(2026, 11, 5, 23, 59))).toBe('2026-12-05');
    const d = parseDateInput('2026-12-05');
    expect(d && [d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()]).toEqual([
      2026, 11, 5, 0,
    ]);
    expect(parseDateInput('')).toBeNull();
    expect(parseDateInput('2026-13-40')).toBeNull();
  });
});
