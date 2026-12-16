import { expect, test } from 'bun:test';
import { dailyRunner, rollupDays } from '../src/days';

test('rolls up 7 days ending yesterday, across spring-forward', () => {
  // 2026-03-30 00:05 BST = 2026-03-29T23:05Z
  const d = rollupDays(Date.parse('2026-03-29T23:05:00Z'));
  expect(d).toEqual(['2026-03-23', '2026-03-24', '2026-03-25', '2026-03-26', '2026-03-27', '2026-03-28', '2026-03-29']);
});

test('across fall-back', () => {
  // 2026-10-26 00:05 GMT
  const d = rollupDays(Date.parse('2026-10-26T00:05:00Z'));
  expect(d[d.length - 1]).toBe('2026-10-25');
  expect(d).toContain('2026-10-24');
  expect(d).toHaveLength(7);
});

test('M5: daily runner runs on startup, then once per local day at any hour after 00:05', () => {
  let runs = 0;
  let t = new Date(2026, 11, 15, 14, 30); // started mid-afternoon
  const r = dailyRunner(() => runs++, () => t);
  r.startup();
  expect(runs).toBe(1);
  r.tick();
  expect(runs).toBe(1); // same day: not again
  t = new Date(2026, 11, 16, 0, 2);
  r.tick();
  expect(runs).toBe(1); // before 00:05
  t = new Date(2026, 11, 16, 3, 0); // missed the 00:05-00:59 window (e.g. machine asleep)
  r.tick();
  expect(runs).toBe(2);
  r.tick();
  expect(runs).toBe(2);
});
