import { describe, expect, test } from 'bun:test';
import { openDb, type CredentialSnap, type Snapshot } from '../src/db';
import {
  DEFAULT_SCHEDULER_CONFIG,
  buildSchedulerStatus,
  evaluateFamily,
  maybeSchedulePriorities,
  readSchedulerConfig,
  writeSchedulerConfig,
  type SchedulerConfig,
} from '../src/priorityScheduler';
import { ProxyApi } from '../src/proxyApi';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

function setup(failOnName?: string) {
  const calls: { method: string; path: string; body: Record<string, unknown> | undefined }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({
      method: init.method ?? 'GET',
      path: String(url).replace(/^.*\/v8\/management/, ''),
      body,
    });
    if (failOnName && body?.name === failOnName) return new Response('err', { status: 500 });
    return new Response('{"status":"ok"}', { status: 200 });
  }) as unknown as typeof fetch;
  return { api: new ProxyApi('http://x', 'KEY', fetchImpl), calls, db: openDb(':memory:') };
}

interface CredOpts {
  id: string;
  provider?: string;
  priority?: number;
  fiveLeft?: number | null;
  fiveResetInMs?: number | null;
  fiveObservedAgoMs?: number;
  weeklyLeft?: number | null;
  weeklyResetInMs?: number | null;
  weeklyObservedAgoMs?: number;
  unavailable?: boolean;
  disabled?: boolean;
  status?: string;
  status_message?: string;
  account_type?: string;
  runtime_only?: boolean;
  cooldowns?: CredentialSnap['cooldowns'];
  noQuota?: boolean;
}

function mkCred(o: CredOpts): CredentialSnap {
  const quota: CredentialSnap['quota'] = [];
  if (!o.noQuota) {
    if (o.fiveLeft !== undefined) {
      quota.push({
        window: '5h',
        left: o.fiveLeft,
        resets_at: o.fiveResetInMs == null ? null : Math.floor((NOW + o.fiveResetInMs) / 1000),
        observed_at: NOW - (o.fiveObservedAgoMs ?? MIN),
      });
    }
    if (o.weeklyLeft !== undefined) {
      quota.push({
        window: 'weekly',
        left: o.weeklyLeft,
        resets_at: o.weeklyResetInMs == null ? null : Math.floor((NOW + o.weeklyResetInMs) / 1000),
        observed_at: NOW - (o.weeklyObservedAgoMs ?? MIN),
      });
    }
  }
  return {
    auth_index: `idx-${o.id}`,
    auth_id: `${o.id}.json`,
    provider: o.provider ?? 'claude',
    label: o.id,
    priority: o.priority ?? 0,
    status: o.status ?? 'active',
    unavailable: o.unavailable ?? false,
    disabled: o.disabled ?? false,
    account_type: o.account_type ?? 'oauth',
    runtime_only: o.runtime_only ?? false,
    status_message: o.status_message ?? '',
    cooldowns: o.cooldowns ?? [],
    models: ['claude-opus-5-5'],
    quota,
  };
}

const snap = (credentials: CredentialSnap[]): Snapshot => ({ ts: NOW, credentials });

describe('priorityScheduler core policy', () => {
  test('no-boomerang: keeps draining ticking A2 when A1 resets to 100% fresh', () => {
    const a1 = mkCred({ id: 'a1', priority: 10, fiveLeft: 1, fiveResetInMs: null, weeklyLeft: 0.7, weeklyResetInMs: 4 * DAY });
    const a2 = mkCred({ id: 'a2', priority: 0, fiveLeft: 0.55, fiveResetInMs: 2 * HOUR, weeklyLeft: 0.7, weeklyResetInMs: 4 * DAY });
    const ev = evaluateFamily('claude', [a1, a2], NOW, DEFAULT_SCHEDULER_CONFIG);
    expect(ev.skipped).toBe(false);
    expect(ev.primary?.auth_id).toBe('a2.json');
    expect(ev.reason).toBe('finish_active_window');
    expect(ev.changes).toEqual([
      { auth_id: 'a2.json', auth_index: 'idx-a2', old_priority: 0, new_priority: 10 },
      { auth_id: 'a1.json', auth_index: 'idx-a1', old_priority: 10, new_priority: 0 },
    ]);
  });

  test('codex fresh untouched (left=1 with resets_at=now+5h) does NOT beat ticking account', () => {
    const b22 = mkCred({ id: 'b22', provider: 'codex', priority: 0, fiveLeft: 0.77, fiveResetInMs: 15 * MIN, weeklyLeft: 0.5, weeklyResetInMs: 4 * DAY });
    const gmail = mkCred({ id: 'gmail', provider: 'codex', priority: 10, fiveLeft: 1, fiveResetInMs: 5 * HOUR, weeklyLeft: 1, weeklyResetInMs: 7 * DAY });
    const ev = evaluateFamily('codex', [b22, gmail], NOW, DEFAULT_SCHEDULER_CONFIG);
    expect(ev.primary?.auth_id).toBe('b22.json');
    expect(ev.reason).toBe('finish_active_window');
  });

  test('earliest-reset-first when both accounts have active ticking 5h windows', () => {
    const a1 = mkCred({ id: 'a1', priority: 10, fiveLeft: 0.7, fiveResetInMs: 4 * HOUR, weeklyLeft: 0.8, weeklyResetInMs: 5 * DAY });
    const a2 = mkCred({ id: 'a2', priority: 0, fiveLeft: 0.4, fiveResetInMs: 1 * HOUR, weeklyLeft: 0.8, weeklyResetInMs: 5 * DAY });
    const ev = evaluateFamily('claude', [a1, a2], NOW, DEFAULT_SCHEDULER_CONFIG);
    expect(ev.primary?.auth_id).toBe('a2.json');
    expect(ev.reason).toBe('earliest_reset');
  });

  test('hysteresis keeps current ticking primary when resets_at are within 2 minutes', () => {
    const a1 = mkCred({ id: 'a1', priority: 10, fiveLeft: 0.6, fiveResetInMs: 2 * HOUR + 90_000, weeklyLeft: 0.8, weeklyResetInMs: 5 * DAY });
    const a2 = mkCred({ id: 'a2', priority: 0, fiveLeft: 0.6, fiveResetInMs: 2 * HOUR, weeklyLeft: 0.8, weeklyResetInMs: 5 * DAY });
    const ev = evaluateFamily('claude', [a1, a2], NOW, DEFAULT_SCHEDULER_CONFIG);
    expect(ev.primary?.auth_id).toBe('a1.json');
    expect(ev.changes).toEqual([]);
  });

  test('low-quota pre-switch: demotes account at <= 3% 5h left before hitting 429', () => {
    const a1 = mkCred({ id: 'a1', priority: 10, fiveLeft: 0.03, fiveResetInMs: 1 * HOUR, weeklyLeft: 0.8, weeklyResetInMs: 5 * DAY });
    const a2 = mkCred({ id: 'a2', priority: 0, fiveLeft: 1, fiveResetInMs: null, weeklyLeft: 0.8, weeklyResetInMs: 5 * DAY });
    const ev = evaluateFamily('claude', [a1, a2], NOW, DEFAULT_SCHEDULER_CONFIG);
    expect(ev.primary?.auth_id).toBe('a2.json');
    expect(ev.reason).toBe('low_quota_preswitch');
    expect(ev.changes.length).toBe(2);
  });

  test('account at 4% (> 3%) stays primary and is NOT pre-switched early', () => {
    const a1 = mkCred({ id: 'a1', priority: 10, fiveLeft: 0.04, fiveResetInMs: 1 * HOUR, weeklyLeft: 0.8, weeklyResetInMs: 5 * DAY });
    const a2 = mkCred({ id: 'a2', priority: 0, fiveLeft: 1, fiveResetInMs: null, weeklyLeft: 0.8, weeklyResetInMs: 5 * DAY });
    const ev = evaluateFamily('claude', [a1, a2], NOW, DEFAULT_SCHEDULER_CONFIG);
    expect(ev.primary?.auth_id).toBe('a1.json');
    expect(ev.changes).toEqual([]);
  });

  test('weekly guard: demotes account with <= 10% weekly left when weekly reset is far away', () => {
    const a1 = mkCred({ id: 'a1', priority: 10, fiveLeft: 0.6, fiveResetInMs: 2 * HOUR, weeklyLeft: 0.09, weeklyResetInMs: 3 * DAY });
    const a2 = mkCred({ id: 'a2', priority: 0, fiveLeft: 1, fiveResetInMs: null, weeklyLeft: 0.75, weeklyResetInMs: 5 * DAY });
    const ev = evaluateFamily('claude', [a1, a2], NOW, DEFAULT_SCHEDULER_CONFIG);
    expect(ev.primary?.auth_id).toBe('a2.json');
    expect(ev.reason).toBe('weekly_guard');
  });

  test('weekly guard does NOT demote when weekly resets within 5 hours (use it before it vanishes)', () => {
    const a1 = mkCred({ id: 'a1', priority: 10, fiveLeft: 0.6, fiveResetInMs: 2 * HOUR, weeklyLeft: 0.08, weeklyResetInMs: 3 * HOUR });
    const a2 = mkCred({ id: 'a2', priority: 0, fiveLeft: 1, fiveResetInMs: null, weeklyLeft: 0.75, weeklyResetInMs: 5 * DAY });
    const ev = evaluateFamily('claude', [a1, a2], NOW, DEFAULT_SCHEDULER_CONFIG);
    expect(ev.primary?.auth_id).toBe('a1.json');
    expect(ev.changes).toEqual([]);
  });

  test('low 5h (<= 3%) still pre-switches to a weekly-guarded account that has plenty of 5h left', () => {
    const a1 = mkCred({ id: 'a1', priority: 10, fiveLeft: 0.02, fiveResetInMs: 1 * HOUR, weeklyLeft: 0.8, weeklyResetInMs: 5 * DAY });
    const a2 = mkCred({ id: 'a2', priority: 0, fiveLeft: 0.9, fiveResetInMs: 4 * HOUR, weeklyLeft: 0.08, weeklyResetInMs: 3 * DAY });
    const ev = evaluateFamily('claude', [a1, a2], NOW, DEFAULT_SCHEDULER_CONFIG);
    expect(ev.primary?.auth_id).toBe('a2.json');
    expect(ev.reason).toBe('low_quota_preswitch');
  });

  test('fresh accounts prefer account with clearly higher weekly budget per remaining day', () => {
    const a1 = mkCred({ id: 'a1', priority: 10, fiveLeft: 1, fiveResetInMs: null, weeklyLeft: 0.2, weeklyResetInMs: 5 * DAY }); // 0.04/day
    const a2 = mkCred({ id: 'a2', priority: 0, fiveLeft: 1, fiveResetInMs: null, weeklyLeft: 0.8, weeklyResetInMs: 4 * DAY }); // 0.20/day
    const ev = evaluateFamily('claude', [a1, a2], NOW, DEFAULT_SCHEDULER_CONFIG);
    expect(ev.primary?.auth_id).toBe('a2.json');
    expect(ev.reason).toBe('weekly_balance');
  });

  test('fresh accounts keep current primary when weekly paces are close (no churn)', () => {
    const a1 = mkCred({ id: 'a1', priority: 10, fiveLeft: 1, fiveResetInMs: null, weeklyLeft: 0.5, weeklyResetInMs: 4 * DAY });
    const a2 = mkCred({ id: 'a2', priority: 0, fiveLeft: 1, fiveResetInMs: null, weeklyLeft: 0.55, weeklyResetInMs: 4 * DAY });
    const ev = evaluateFamily('claude', [a1, a2], NOW, DEFAULT_SCHEDULER_CONFIG);
    expect(ev.primary?.auth_id).toBe('a1.json');
    expect(ev.changes).toEqual([]);
  });

  test('model-scoped cooldown (e.g. fable credits) does NOT treat account as out', () => {
    const a1 = mkCred({
      id: 'a1',
      priority: 10,
      fiveLeft: 0.6,
      fiveResetInMs: 2 * HOUR,
      weeklyLeft: 0.7,
      weeklyResetInMs: 4 * DAY,
      cooldowns: [{ model_key: 'claude-fable-5-2', retry_at: NOW + HOUR, reason: 'quota', scope: 'model' }],
    });
    const a2 = mkCred({ id: 'a2', priority: 0, fiveLeft: 1, fiveResetInMs: null, weeklyLeft: 0.7, weeklyResetInMs: 4 * DAY });
    const ev = evaluateFamily('claude', [a1, a2], NOW, DEFAULT_SCHEDULER_CONFIG);
    expect(ev.primary?.auth_id).toBe('a1.json');
    expect(ev.changes).toEqual([]);
  });

  test('passed 5h reset turns previously 0% reading into fresh ready (not out)', () => {
    const a1 = mkCred({
      id: 'a1',
      priority: 10,
      fiveLeft: 0,
      fiveResetInMs: -30_000, // reset 30s ago
      fiveObservedAgoMs: 90_000, // observed before reset
      weeklyLeft: 0.5,
      weeklyResetInMs: 4 * DAY,
    });
    const a2 = mkCred({
      id: 'a2',
      priority: 0,
      fiveLeft: 0,
      fiveResetInMs: 2 * HOUR,
      unavailable: true,
      cooldowns: [{ model_key: '', retry_at: NOW + 2 * HOUR, reason: 'credential_quota', scope: 'credential' }],
    });
    const ev = evaluateFamily('claude', [a1, a2], NOW, DEFAULT_SCHEDULER_CONFIG);
    expect(ev.primary?.auth_id).toBe('a1.json');
    expect(ev.changes).toEqual([]);
  });

  test('skips safely with zero changes when a live candidate has stale or missing 5h quota', () => {
    const a1 = mkCred({ id: 'a1', priority: 10, fiveLeft: 0.02, fiveResetInMs: HOUR, weeklyLeft: 0.8 });
    const a2 = mkCred({ id: 'a2', priority: 0, fiveLeft: 1, fiveResetInMs: null, fiveObservedAgoMs: 11 * MIN });
    const ev = evaluateFamily('claude', [a1, a2], NOW, DEFAULT_SCHEDULER_CONFIG);
    expect(ev.skipped).toBe(true);
    expect(ev.reason).toBe('stale_quota');
    expect(ev.changes).toEqual([]);
  });

  test('does not patch when custom priorities already strictly match the target order', () => {
    const a1 = mkCred({ id: 'a1', priority: 50, fiveLeft: 0.6, fiveResetInMs: HOUR, weeklyLeft: 0.8 });
    const a2 = mkCred({ id: 'a2', priority: 20, fiveLeft: 1, fiveResetInMs: null, weeklyLeft: 0.8 });
    const ev = evaluateFamily('claude', [a1, a2], NOW, DEFAULT_SCHEDULER_CONFIG);
    expect(ev.primary?.auth_id).toBe('a1.json');
    expect(ev.changes).toEqual([]);
  });

  test('never touches antigravity, API-key, runtime-only, or disabled credentials', () => {
    const creds = [
      mkCred({ id: 'ag1', provider: 'antigravity', priority: -10, fiveLeft: 0.5, fiveResetInMs: HOUR }),
      mkCred({ id: 'ag2', provider: 'antigravity', priority: -20, fiveLeft: 1 }),
      mkCred({ id: 'key1', provider: 'claude', account_type: 'api_key', priority: 100, fiveLeft: 0.01, fiveResetInMs: HOUR }),
      mkCred({ id: 'rt1', provider: 'claude', runtime_only: true, priority: 50, fiveLeft: 0.01, fiveResetInMs: HOUR }),
      mkCred({ id: 'dis1', provider: 'claude', disabled: true, priority: 30, fiveLeft: 1 }),
      mkCred({ id: 'ok1', provider: 'claude', priority: 0, fiveLeft: 0.5, fiveResetInMs: HOUR }),
    ];
    const ev = evaluateFamily('claude', creds, NOW, DEFAULT_SCHEDULER_CONFIG);
    expect(ev.skipped).toBe(true);
    expect(ev.reason).toBe('single_account');
    expect(ev.changes).toEqual([]);
  });
});

describe('maybeSchedulePriorities & persistence', () => {
  test('patches promoted account first, mutates snapshot, logs changes, and respects disabled provider', async () => {
    const { api, calls, db } = setup();
    const a1 = mkCred({ id: 'a1', priority: 10, fiveLeft: 0.02, fiveResetInMs: HOUR, weeklyLeft: 0.8 });
    const a2 = mkCred({ id: 'a2', priority: 0, fiveLeft: 1, fiveResetInMs: null, weeklyLeft: 0.8 });
    const c1 = mkCred({ id: 'c1', provider: 'codex', priority: 10, fiveLeft: 0.02, fiveResetInMs: HOUR, weeklyLeft: 0.8 });
    const c2 = mkCred({ id: 'c2', provider: 'codex', priority: 0, fiveLeft: 1, fiveResetInMs: 5 * HOUR, weeklyLeft: 0.8 });
    const cfg: SchedulerConfig = { ...DEFAULT_SCHEDULER_CONFIG, enabled: { claude: true, codex: false } };
    const s = snap([a1, a2, c1, c2]);

    const res = await maybeSchedulePriorities(api, db, s, cfg);
    expect(calls).toEqual([
      { method: 'PATCH', path: '/credentials/fields', body: { name: 'a2.json', priority: 10 } },
      { method: 'PATCH', path: '/credentials/fields', body: { name: 'a1.json', priority: 0 } },
    ]);
    expect(a2.priority).toBe(10);
    expect(a1.priority).toBe(0);
    expect(c1.priority).toBe(10); // codex disabled -> untouched
    expect(res.applied.length).toBe(2);
    expect(db.priorityChanges().length).toBe(2);
  });

  test('partial PATCH failure skips mutating/logging the failed credential only', async () => {
    const { api, db } = setup('a1.json');
    const a1 = mkCred({ id: 'a1', priority: 10, fiveLeft: 0.02, fiveResetInMs: HOUR, weeklyLeft: 0.8 });
    const a2 = mkCred({ id: 'a2', priority: 0, fiveLeft: 1, fiveResetInMs: null, weeklyLeft: 0.8 });
    const res = await maybeSchedulePriorities(api, db, snap([a1, a2]));
    expect(a2.priority).toBe(10);
    expect(a1.priority).toBe(10); // failed patch stayed 10
    expect(res.applied.length).toBe(1);
  });

  test('config round-trips in SQLite meta and clamps thresholds', () => {
    const db = openDb(':memory:');
    expect(readSchedulerConfig(db)).toEqual(DEFAULT_SCHEDULER_CONFIG);
    const updated = writeSchedulerConfig(db, { enabled: { codex: false }, lowQuotaThreshold: 0.05 });
    expect(updated.enabled).toEqual({ claude: true, codex: false });
    expect(updated.lowQuotaThreshold).toBe(0.05);
    expect(readSchedulerConfig(db)).toEqual(updated);
  });

  test('buildSchedulerStatus masks all account identities', () => {
    const db = openDb(':memory:');
    const a1 = mkCred({ id: 'claude-secret-jane@example.com', priority: 10, fiveLeft: 0.6, fiveResetInMs: HOUR });
    const a2 = mkCred({ id: 'claude-other-bob@gmail.com', priority: 0, fiveLeft: 1 });
    a1.label = 'jane@example.com';
    a2.label = 'bob@gmail.com';
    db.logPriorityChange({
      ts: NOW,
      family: 'claude',
      auth_id: a1.auth_id,
      old_priority: 0,
      new_priority: 10,
      reason: 'low_quota_preswitch',
    });
    const out = buildSchedulerStatus(db, snap([a1, a2]), NOW);
    const raw = JSON.stringify(out);
    expect(raw).not.toContain('@');
    expect(raw).not.toContain(a1.auth_id);
    expect(raw).not.toContain(a1.auth_index);
    expect(out.decisions.claude.primary).toBe('Claude jan…');
    expect(out.recent_changes[0]?.account).toBe('Claude jan…');
  });
});
