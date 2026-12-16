import { describe, expect, test } from 'bun:test';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  isAntigravityQuotaApiCall,
  parseAntigravityQuotaSummary,
  readAntigravityPassiveQuota,
  refreshAntigravityQuota,
} from '../src/antigravityPassive';
import { chains } from '../src/chains';
import { openDb } from '../src/db';
import { ProxyApi } from '../src/proxyApi';
import { createHandler } from '../src/server';

const KEY = 'test-key';
const auth = { Authorization: `Bearer ${KEY}` };

describe('antigravity passive quota capture', () => {
  test('parses retrieveUserQuotaSummary payloads without keeping secrets', () => {
    const req = JSON.stringify({
      authIndex: 'ag1',
      method: 'POST',
      url: 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
      data: '{"project":"secret-proj"}',
    });
    expect(isAntigravityQuotaApiCall('/v8/management/requests/api-call', req)).toBe(true);
    expect(isAntigravityQuotaApiCall('/v8/management/credentials', req)).toBe(false);

    const parsed = parseAntigravityQuotaSummary(
      {
        status_code: 200,
        body: JSON.stringify({
          groups: [
            {
              displayName: 'Gemini models',
              buckets: [
                { window: 'weekly', remainingFraction: 0.52, resetTime: '2026-12-21T21:45:00Z' },
                { window: '5h', remainingFraction: 0.86, resetTime: '2026-12-17T02:00:00Z' },
              ],
            },
          ],
        }),
      },
      1_800_000_000_000
    );
    expect(parsed).toEqual([
      {
        window: 'weekly',
        left: 0.52,
        resets_at: Date.parse('2026-12-21T21:45:00Z') / 1000,
        observed_at: 1_800_000_000_000,
        group: 'Gemini models',
      },
      {
        window: '5h',
        left: 0.86,
        resets_at: Date.parse('2026-12-17T02:00:00Z') / 1000,
        observed_at: 1_800_000_000_000,
        group: 'Gemini models',
      },
    ]);
  });

  test('passively captures forwarded gzipped retrieveUserQuotaSummary and surfaces it in /chains', async () => {
    let callCount = 0;
    const upstream = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        callCount += 1;
        const body =
          callCount === 1
            ? {
                status_code: 200,
                body: JSON.stringify({
                  groups: [
                    {
                      displayName: 'Claude and GPT models',
                      buckets: [{ window: 'weekly', remainingFraction: 0.5, resetTime: '2026-12-22T20:04:00Z' }],
                    },
                  ],
                }),
              }
            : {
                status_code: 200,
                body: JSON.stringify({
                  groups: [
                    {
                      displayName: 'Gemini models',
                      buckets: [
                        { window: '5h', remainingFraction: 0.86, resetTime: '2026-12-17T02:00:00Z' },
                        { window: 'weekly', remainingFraction: 0.52, resetTime: '2026-12-21T21:45:00Z' },
                      ],
                    },
                  ],
                }),
              };
        const gz = gzipSync(Buffer.from(JSON.stringify(body)));
        return new Response(gz, {
          status: 200,
          headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
        });
      },
    });
    try {
      const db = openDb(':memory:');
      const NOW = Date.parse('2026-12-16T22:00:00Z');
      db.insertSnapshot({
        ts: NOW - 1000,
        credentials: [
          {
            auth_index: 'ag1',
            auth_id: 'ag1.json',
            provider: 'antigravity',
            label: 'Antigravity',
            priority: -10,
            status: 'active',
            unavailable: false,
            cooldowns: [],
            models: [],
            quota: [],
          },
        ],
      });
      const h = createHandler({
        db,
        key: KEY,
        upstream: `http://127.0.0.1:${upstream.port}`,
        codexDbPath: join(tmpdir(), 'no-codex.sqlite'),
        distDir: join(tmpdir(), 'no-dist'),
        status: { ingest: null, rejectionsPolledAt: null, snapshotAt: null },
        now: () => NOW,
      });

      const reqBody = JSON.stringify({
        authIndex: 'ag1',
        method: 'POST',
        url: 'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
        data: '{}',
      });
      for (let i = 0; i < 2; i++) {
        const res = await h(
          new Request('http://x/v8/management/requests/api-call', {
            method: 'POST',
            headers: { ...auth, 'content-type': 'application/json' },
            body: reqBody,
          })
        );
        expect(res.status).toBe(200);
        expect(res.headers.get('content-encoding')).toBe('gzip');
      }

      expect(readAntigravityPassiveQuota(db).length).toBe(3);

      const snap = db.latestSnapshotAt(NOW)!;
      const out = chains(snap, db, NOW);
      expect(out.antigravity.observedAt).toBe(NOW);
      expect(out.antigravity.quota).toEqual([
        {
          window: 'weekly',
          left: 0.5,
          resetsAt: Date.parse('2026-12-22T20:04:00Z'),
          observedAt: NOW,
          group: 'Claude and GPT models',
        },
        {
          window: '5h',
          left: 0.86,
          resetsAt: Date.parse('2026-12-17T02:00:00Z'),
          observedAt: NOW,
          group: 'Gemini models',
        },
        {
          window: 'weekly',
          left: 0.52,
          resetsAt: Date.parse('2026-12-21T21:45:00Z'),
          observedAt: NOW,
          group: 'Gemini models',
        },
      ]);
    } finally {
      await upstream.stop(true);
    }
  });

  test('manual POST /collector/v1/antigravity/refresh fetches once on click and persists', async () => {
    const seenUrls: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const path = String(url).replace(/^.*\/v8\/management/, '');
      if (path === '/credentials') {
        return new Response(
          JSON.stringify({
            files: [{ provider: 'antigravity', auth_index: 'ag1', project_id: 'proj-1', disabled: false }],
          }),
          { status: 200 }
        );
      }
      const body = JSON.parse(String(init.body)) as { url: string };
      seenUrls.push(body.url);
      return new Response(
        JSON.stringify({
          status_code: 200,
          body: JSON.stringify({
            groups: [
              {
                displayName: 'Gemini models',
                buckets: [{ window: '5h', remainingFraction: 0.9, resetTime: '2026-12-17T03:00:00Z' }],
              },
            ],
          }),
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const db = openDb(':memory:');
    const NOW = Date.parse('2026-12-16T22:10:00Z');
    const api = new ProxyApi('http://x', 'K', fetchImpl);
    const h = createHandler({
      db,
      key: KEY,
      upstream: 'http://127.0.0.1:1',
      codexDbPath: join(tmpdir(), 'no-codex.sqlite'),
      distDir: join(tmpdir(), 'no-dist'),
      status: { ingest: null, rejectionsPolledAt: null, snapshotAt: null },
      now: () => NOW,
      onRefreshAntigravity: () => refreshAntigravityQuota(api, db, () => NOW),
    });

    const res = await h(
      new Request('http://x/collector/v1/antigravity/refresh', { method: 'POST', headers: auth })
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { observedAt: number; quota: { group?: string; left: number }[] };
    expect(json.observedAt).toBe(NOW);
    expect(json.quota[0]).toMatchObject({ group: 'Gemini models', left: 0.9 });
    expect(seenUrls.length).toBe(1); // stopped after Gemini group arrived
    expect(readAntigravityPassiveQuota(db).length).toBe(1);
  });

  test('POST /collector/v1/quotas/refresh returns refreshed chains payload', async () => {
    const db = openDb(':memory:');
    const NOW = Date.parse('2026-12-16T22:15:00Z');
    const h = createHandler({
      db,
      key: KEY,
      upstream: 'http://127.0.0.1:1',
      codexDbPath: join(tmpdir(), 'no-codex.sqlite'),
      distDir: join(tmpdir(), 'no-dist'),
      status: { ingest: null, rejectionsPolledAt: null, snapshotAt: null },
      now: () => NOW,
      onRefreshQuotas: async () => ({
        families: [],
        antigravity: {
          quota: [{ window: '5h', left: 0.85, resetsAt: NOW + 3_600_000, observedAt: NOW, group: 'Gemini models' }],
          observedAt: NOW,
          note: 'Gemini via T3 · not routed',
        },
      }),
    });
    const res = await h(
      new Request('http://x/collector/v1/quotas/refresh', { method: 'POST', headers: auth })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { antigravity: { observedAt: number; quota: unknown[] } };
    expect(body.antigravity.observedAt).toBe(NOW);
    expect(body.antigravity.quota.length).toBe(1);
  });
});
