import { describe, expect, test } from 'bun:test';
import { maybeClearCooldowns } from '../src/cooldownGuard';
import { openDb, type CredentialSnap, type Snapshot } from '../src/db';
import { ProxyApi } from '../src/proxyApi';

const NOW = 1_800_000_000_000;

function setup() {
  const calls: { path: string; body: any }[] = [];
  const fetchImpl = (async (url: string, init: any) => {
    calls.push({ path: String(url).replace(/^.*\/v8\/management/, ''), body: JSON.parse(init.body) });
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;
  return { api: new ProxyApi('http://x', 'K', fetchImpl), calls, db: openDb(':memory:') };
}

const cred = (provider: string, observedAgo: number | null, left = 0.6, cooling = true): CredentialSnap => ({
  auth_index: 'i1', auth_id: 'i1.json', provider, label: 'x', priority: 0, status: 'cooldown', unavailable: true,
  cooldowns: cooling ? [{ model_key: '', retry_at: NOW + 3_600_000, reason: 'credential_quota', scope: 'credential' }] : [{ model_key: '', retry_at: NOW - 1000, reason: 'credential_quota', scope: 'credential' }],
  models: [],
  quota: observedAgo === null ? [] : [
    { window: '5h', left, resets_at: null, observed_at: NOW - observedAgo },
    { window: 'weekly', left: 0.5, resets_at: null, observed_at: NOW - observedAgo },
  ],
});
const snap = (c: CredentialSnap): Snapshot => ({ ts: NOW, credentials: [c] });

const withWeekly = (ago: number, left: number | null): CredentialSnap => {
  const c = cred('codex', 1000);
  c.quota[1] = { window: 'weekly', left, resets_at: null, observed_at: NOW - ago };
  return c;
};

describe('weekly guard', () => {
  test('weekly exhausted + 5h back -> no reset', async () => {
    const { api, calls, db } = setup();
    await maybeClearCooldowns(api, db, snap(withWeekly(1000, 0)));
    expect(calls.length).toBe(0);
  });
  test('weekly left null + 5h back -> reset', async () => {
    const { api, calls, db } = setup();
    await maybeClearCooldowns(api, db, snap(withWeekly(1000, null)));
    expect(calls.length).toBe(1);
  });
  test('weekly stale + 5h fresh -> unknown weekly does not block', async () => {
    const { api, calls, db } = setup();
    await maybeClearCooldowns(api, db, snap(withWeekly(10 * 60_000 + 1, 0)));
    expect(calls.length).toBe(1);
  });
});

describe('maybeClearCooldowns', () => {
  test('resets a codex credential with active cooldown but 5h left > 0', async () => {
    const { api, calls, db } = setup();
    const logs = await maybeClearCooldowns(api, db, snap(cred('codex', 60_000)));
    expect(calls).toEqual([{ path: '/routing/cooldown/reset', body: { auth_index: 'i1' } }]);
    expect(logs.length).toBe(1);
    expect(db.cooldownResets()[0]).toMatchObject({ ts: NOW, auth_index: 'i1', reason: 'quota_back', left: 0.6, model_key: '' });
  });

  test('does not reset when quota unknown or stale', async () => {
    for (const c of [cred('codex', null), cred('codex', 10 * 60_000 + 1)]) {
      const { api, calls, db } = setup();
      expect(await maybeClearCooldowns(api, db, snap(c))).toEqual([]);
      expect(calls.length).toBe(0);
      expect(db.countCooldownResets()).toBe(0);
    }
  });

  test('does not reset when 5h exhausted or cooldown expired', async () => {
    for (const c of [cred('codex', 1000, 0), cred('codex', 1000, 0.6, false)]) {
      const { api, calls, db } = setup();
      await maybeClearCooldowns(api, db, snap(c));
      expect(calls.length).toBe(0);
    }
  });

  test('never resets antigravity', async () => {
    const { api, calls, db } = setup();
    expect(await maybeClearCooldowns(api, db, snap(cred('antigravity', 1000, 0.9)))).toEqual([]);
    expect(calls.length).toBe(0);
    expect(db.countCooldownResets()).toBe(0);
  });
});

describe('past resets', () => {
  test('weekly exhausted but its reset has passed does not block a reset', async () => {
    const { api, calls, db } = setup();
    const c = cred('codex', 1000);
    c.quota[1] = { window: 'weekly', left: 0, resets_at: Math.floor((NOW - 60_000) / 1000), observed_at: NOW - 1000 };
    await maybeClearCooldowns(api, db, snap(c));
    expect(calls.length).toBe(1);
  });
  test('5h exhausted with a passed reset is unknown, so nothing is cleared', async () => {
    const { api, calls, db } = setup();
    const c = cred('codex', 1000, 0);
    c.quota[0]!.resets_at = Math.floor((NOW - 60_000) / 1000);
    await maybeClearCooldowns(api, db, snap(c));
    expect(calls.length).toBe(0);
  });
});

describe('I1: only quota cooldowns are reset', () => {
  const run = async (c: CredentialSnap) => {
    const { api, calls, db } = setup();
    await maybeClearCooldowns(api, db, snap(c));
    return calls.length;
  };
  test('credits_required cooldown is never reset', async () => {
    const c = cred('claude', 1000);
    c.cooldowns = [{ model_key: 'claude-fable-5-2', retry_at: NOW + 60_000, reason: 'credits_required', http_status: 429 }];
    expect(await run(c)).toBe(0);
  });
  test('unknown, missing and non-quota reasons are never reset', async () => {
    for (const reason of ['payment_required', 'unauthorized', 'model_not_found', 'something_new', undefined]) {
      const c = cred('claude', 1000);
      c.cooldowns = [{ model_key: 'x', retry_at: NOW + 60_000, reason }];
      expect(await run(c)).toBe(0);
    }
  });
  test('one non-quota cooldown among quota ones blocks the reset', async () => {
    const c = cred('claude', 1000);
    c.cooldowns = [
      { model_key: '', retry_at: NOW + 60_000, reason: 'credential_quota' },
      { model_key: 'claude-fable-5-2', retry_at: NOW + 60_000, reason: 'credits_required' },
    ];
    expect(await run(c)).toBe(0);
  });
  test('credential-wide credential_quota cooldown with 5h back is reset', async () => {
    const c = cred('claude', 1000);
    c.cooldowns = [{ model_key: '', retry_at: NOW + 60_000, reason: 'credential_quota', scope: 'auth' }];
    expect(await run(c)).toBe(1);
  });
  test('(c) model-scoped quota only (the fable credits case) is never reset', async () => {
    const c = cred('claude', 1000);
    c.cooldowns = [{ model_key: 'claude-fable-5-2', retry_at: NOW + 60_000, reason: 'quota', scope: 'model', http_status: 429 }];
    expect(await run(c)).toBe(0);
  });
  test('(b) credential-wide credential_quota plus an independent model-scoped quota cooldown (different deadline) is not reset', async () => {
    const c = cred('claude', 1000);
    c.cooldowns = [
      { model_key: '', retry_at: NOW + 60_000, reason: 'credential_quota', scope: 'credential' },
      { model_key: 'claude-fable-5-2', retry_at: NOW + 3_600_000, reason: 'quota', scope: 'model' },
    ];
    expect(await run(c)).toBe(0);
  });
  test('credential-wide credential_quota plus its propagated sibling and triggering model entries (same retry_at) IS reset', async () => {
    const c = cred('codex', 1000, 1);
    c.cooldowns = [
      { model_key: '', retry_at: NOW + 172_800_000, reason: 'credential_quota', scope: 'credential' },
      { model_key: 'gpt-6-luna', retry_at: NOW + 172_800_000, reason: 'credential_quota', scope: 'model' },
      { model_key: 'gpt-6.3-astra', retry_at: NOW + 172_800_000, reason: 'quota', http_status: 429, scope: 'model' },
    ];
    expect(await run(c)).toBe(1);
  });
  test('a credential-wide plain quota cooldown alone is not enough (needs credential_quota)', async () => {
    const c = cred('claude', 1000);
    c.cooldowns = [{ model_key: '', retry_at: NOW + 60_000, reason: 'quota' }];
    expect(await run(c)).toBe(0);
  });
});
