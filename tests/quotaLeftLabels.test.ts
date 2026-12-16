/**
 * Quota page: every window reads "N% left", grouped by family (Claude, GPT,
 * Antigravity limits only), and Antigravity is never fetched automatically.
 */

import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import i18n from '@/i18n';
import {
  buildQuotaFamilies,
  classifyQuotaFiles,
  selectAutoLoadTargets,
  type QuotaFileEntry,
} from '@/features/quota/logic';
import { ClaudeQuotaBody } from '@/features/quota/providers/claude/ClaudeQuotaBody';
import { CodexQuotaBody } from '@/features/quota/providers/codex/CodexQuotaBody';
import { AntigravityQuotaBody } from '@/features/quota/providers/antigravity/AntigravityQuotaBody';
import { QuotaMeter } from '@/features/quota/components/QuotaMeter';
import { useQuotaBatchLoader } from '@/features/quota/hooks/useQuotaBatchLoader';
import { QUOTA_ADAPTERS } from '@/features/quota/providers';
import { QUOTA_CLASS_KEYS, bindQuotaClasses } from '@/features/quota/types';
import type {
  AntigravityQuotaState,
  AuthFileItem,
  ClaudeQuotaState,
  CodexQuotaState,
} from '@/types';

const classes = bindQuotaClasses(
  Object.fromEntries(QUOTA_CLASS_KEYS.map((key) => [key, key])),
  'test-host'
);

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

const file = (name: string, provider: string, extra: Partial<AuthFileItem> = {}): AuthFileItem =>
  ({ name, provider, ...extra }) as AuthFileItem;

const FILES = [
  file('claude-a11.json', 'claude', { priority: 10 }),
  file('claude-gmail.json', 'claude', { priority: 5 }),
  file('claude-old.json', 'claude', { priority: 5 }),
  file('codex-a.json', 'codex', { priority: 0 }),
  file('codex-b.json', 'codex', { priority: 10 }),
  file('ag-a.json', 'antigravity'),
  file('kimi-a.json', 'kimi'),
];

describe('window values read "% left"', () => {
  test('Claude windows', () => {
    const quota: ClaudeQuotaState = {
      status: 'success',
      planType: 'pro',
      windows: [
        { id: 'five_hour', label: '5h', usedPercent: 8, resetLabel: '', resetAtMs: null },
        { id: 'seven_day', label: '7d', usedPercent: 100, resetLabel: '', resetAtMs: null },
      ],
    } as unknown as ClaudeQuotaState;
    const html = renderToStaticMarkup(createElement(ClaudeQuotaBody, { quota, classes }));
    expect(html).toContain('92% left');
    expect(html).toContain('0% left');
    expect(html).not.toMatch(/quotaPercent">\d+%</);
  });

  test('Codex windows', () => {
    const quota = {
      status: 'success',
      planType: 'plus',
      windows: [
        { id: 'primary', label: '5h', usedPercent: 24, resetLabel: '', resetAtMs: null },
        { id: 'secondary', label: 'week', usedPercent: 4, resetLabel: '', resetAtMs: null },
      ],
    } as unknown as CodexQuotaState;
    const html = renderToStaticMarkup(createElement(CodexQuotaBody, { quota, classes }));
    expect(html).toContain('76% left');
    expect(html).toContain('96% left');
  });

  test('Antigravity buckets', () => {
    const quota = {
      status: 'success',
      groups: [
        {
          id: 'g',
          label: 'Gemini models',
          buckets: [
            { id: 'b1', label: '5h', window: '5h', remainingFraction: 0.93 },
            { id: 'b2', label: 'weekly', window: 'weekly', remainingFraction: 0.5 },
          ],
        },
      ],
    } as unknown as AntigravityQuotaState;
    const html = renderToStaticMarkup(createElement(AntigravityQuotaBody, { quota, classes }));
    expect(html).toContain('93% left');
    expect(html).toContain('50% left');
    expect(html).not.toContain('remaining');
  });

  test('meter level follows the shared thresholds', () => {
    const level = (percent: number | null) =>
      renderToStaticMarkup(createElement(QuotaMeter, { percent, classes }));
    expect(level(80)).toContain('data-quota-level="ok"');
    expect(level(35)).toContain('data-quota-level="low"');
    expect(level(12)).toContain('data-quota-level="critical"');
    expect(level(0)).toContain('data-quota-level="critical"');
    expect(level(null)).toContain('data-quota-level="unknown"');
  });
});

describe('family grouping', () => {
  const entries = classifyQuotaFiles(FILES);

  test('orders Claude, GPT, then Antigravity; other providers are not families', () => {
    const families = buildQuotaFamilies(entries, entries);
    expect(families.map((family) => family.id)).toEqual(['claude', 'gpt', 'antigravity']);
    expect(
      families.flatMap((family) => family.rows.map((row) => row.entry.type)).includes('kimi')
    ).toBe(false);
  });

  test('numbers by priority desc, Claude gmail is 2', () => {
    const [claude, gpt] = buildQuotaFamilies(entries, entries);
    expect(claude.rows.map((row) => [row.entry.file.name, row.position])).toEqual([
      ['claude-a11.json', 1],
      ['claude-gmail.json', 2],
      ['claude-old.json', 3],
    ]);
    expect(gpt.rows.map((row) => row.entry.file.name)).toEqual(['codex-b.json', 'codex-a.json']);
  });

  test('tier index counts distinct priorities and exposes the priority', () => {
    const [claude] = buildQuotaFamilies(entries, entries);
    expect(claude.rows.map((row) => [row.tierIndex, row.priority])).toEqual([
      [0, 10],
      [1, 5],
      [1, 5],
    ]);
  });

  test('positions stay global when only part of the family is on the page', () => {
    const gmailOnly = entries.filter((entry) => entry.file.name === 'claude-gmail.json');
    const [claude] = buildQuotaFamilies(entries, gmailOnly);
    expect(claude.rows.map((row) => row.position)).toEqual([2]);
  });
});

describe('Antigravity is never loaded automatically', () => {
  const entries = classifyQuotaFiles(FILES);

  test('automatic target selection drops antigravity only', () => {
    const types = selectAutoLoadTargets(entries).map((entry) => entry.type);
    expect(types).not.toContain('antigravity');
    expect(types).toContain('claude');
    expect(types).toContain('kimi');
  });

  const originals = {
    antigravity: QUOTA_ADAPTERS.antigravity.fetchQuota,
    codex: QUOTA_ADAPTERS.codex.fetchQuota,
  };
  afterEach(() => {
    QUOTA_ADAPTERS.antigravity.fetchQuota = originals.antigravity;
    QUOTA_ADAPTERS.codex.fetchQuota = originals.codex;
  });

  const captureLoader = () => {
    let loader: ReturnType<typeof useQuotaBatchLoader> | undefined;
    const Probe = () => {
      loader = useQuotaBatchLoader();
      return null;
    };
    renderToStaticMarkup(createElement(Probe));
    return loader!;
  };

  test('automatic load never calls the antigravity fetch; explicit refresh does', async () => {
    const calls: string[] = [];
    QUOTA_ADAPTERS.antigravity.fetchQuota = (async (f: AuthFileItem) => {
      calls.push(`antigravity:${f.name}`);
      return { groups: [], subscription: null, serverTimeOffsetMs: null };
    }) as never;
    QUOTA_ADAPTERS.codex.fetchQuota = (async (f: AuthFileItem) => {
      calls.push(`codex:${f.name}`);
      return { windows: [] };
    }) as never;
    const targets: QuotaFileEntry[] = entries.filter(
      (entry) => entry.type === 'antigravity' || entry.file.name === 'codex-a.json'
    );

    await captureLoader().loadQuota(targets);
    expect(calls).toEqual(['codex:codex-a.json']);

    calls.length = 0;
    await captureLoader().loadQuota(targets, { explicit: true });
    expect(calls).toContain('antigravity:ag-a.json');
  });
});

describe('Antigravity registers no polling', () => {
  test('rendering its body and the family grouping creates no interval', () => {
    const original = globalThis.setInterval;
    let intervals = 0;
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      intervals += 1;
      return original(...args);
    }) as typeof setInterval;
    try {
      const quota = { status: 'success', groups: [], readAt: Date.now() } as AntigravityQuotaState;
      const html = renderToStaticMarkup(createElement(AntigravityQuotaBody, { quota, classes }));
      expect(html).toContain('Checked');
      buildQuotaFamilies(classifyQuotaFiles(FILES), classifyQuotaFiles(FILES));
    } finally {
      globalThis.setInterval = original;
    }
    expect(intervals).toBe(0);
  });
});
