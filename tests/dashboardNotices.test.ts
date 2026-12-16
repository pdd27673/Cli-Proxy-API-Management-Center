import { beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import i18n from '@/i18n';
import { camelizeKeys } from '@/services/api/collector';
import type {
  CollectorChains,
  CollectorCodexThreads,
  CollectorHealth,
  CollectorSummary,
} from '@/types/collector';
import { AttentionNotice } from '@/features/dashboard/components/AttentionNotice';
import { BypassThreadsNotice } from '@/features/dashboard/components/BypassThreadsNotice';
import { CollectorStateNotice } from '@/features/dashboard/components/CollectorStateNotice';

const fixture = <T>(name: string) =>
  camelizeKeys<T>(JSON.parse(readFileSync(`collector/tests/fixtures/${name}.json`, 'utf8')));

const render = (node: ReturnType<typeof createElement>) =>
  renderToStaticMarkup(createElement(MemoryRouter, null, node));

const clock = (ms: number) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

describe('AttentionNotice', () => {
  test('shows the earliest reset and its account when a lane is all out', () => {
    const chains = fixture<CollectorChains>('live-chains');
    const summary = fixture<CollectorSummary>('live-summary');
    const today = new Date();
    today.setHours(23, 59, 0, 0);
    const earliest = { at: today.getTime(), account: 'Codex b22…' };
    chains.families[1].earliestReset = earliest;
    chains.families[1].nodes[1].outUntil = earliest.at + 3_600_000;
    const html = render(createElement(AttentionNotice, { summary, chains }));
    expect(html).toContain(
      `GPT back at ${clock(earliest.at)} (${earliest.account}) · Wake now then`
    );
    expect(html).not.toContain(clock(earliest.at + 3_600_000) + ' (');
  });

  test('a reset on another day carries a short weekday', () => {
    const chains = fixture<CollectorChains>('live-chains');
    const summary = fixture<CollectorSummary>('live-summary');
    const at = Date.now() + 3 * 86_400_000;
    chains.families[1].earliestReset = { at, account: 'Codex b22…' };
    const html = render(createElement(AttentionNotice, { summary, chains }));
    const weekday = new Intl.DateTimeFormat('en', { weekday: 'short' }).format(new Date(at));
    expect(html).toContain(`GPT back at ${weekday} ${clock(at)} (Codex b22…)`);
  });

  test('reports avoidable failures with their split and a link to the logs', () => {
    const summary = fixture<CollectorSummary>('live-summary');
    summary.avoidable = { modelChoice: 2, routing: 1 };
    const html = render(createElement(AttentionNotice, { summary, chains: null }));
    expect(html).toContain('3 requests failed despite available quota');
    expect(html).toContain('2 model choice · 1 routing');
    expect(html).toContain('href="/logs"');
  });

  test('renders nothing when nothing needs attention', () => {
    const chains = fixture<CollectorChains>('live-chains');
    chains.families.forEach((lane) => {
      lane.allOut = false;
      lane.earliestReset = null;
    });
    const summary = fixture<CollectorSummary>('live-summary');
    summary.avoidable = { modelChoice: 0, routing: 0 };
    expect(render(createElement(AttentionNotice, { summary, chains }))).toBe('');
  });
});

describe('BypassThreadsNotice', () => {
  test('is hidden when no Codex thread bypasses the proxy', () => {
    const threads = fixture<CollectorCodexThreads>('live-codex-threads');
    threads.total = 0;
    threads.threads = [];
    expect(render(createElement(BypassThreadsNotice, { threads }))).toBe('');
    expect(render(createElement(BypassThreadsNotice, { threads: null }))).toBe('');
  });

  test('announces the count with a review link', () => {
    const threads = fixture<CollectorCodexThreads>('live-codex-threads');
    const html = render(createElement(BypassThreadsNotice, { threads }));
    expect(html).toContain('2 Codex threads bypass the proxy');
    expect(html).toContain('Review');
  });
});

describe('CollectorStateNotice', () => {
  test('an absent collector points to the panel on :8320', () => {
    const html = render(createElement(CollectorStateNotice, { health: { available: false } }));
    expect(html).toContain('Open the panel on :8320 for usage history');
    expect(html).toContain(':8320');
    expect(html).toContain('<a ');
  });

  test('a degraded collector says it cannot authenticate with the proxy', () => {
    const health: CollectorHealth = {
      available: true,
      degraded: true,
      ingest: { state: 'auth_failed' },
    };
    const html = render(createElement(CollectorStateNotice, { health }));
    expect(html).toContain('authenticate with the proxy');
  });

  test('a healthy collector renders nothing', () => {
    const health = fixture<CollectorHealth>('live-health');
    expect(
      render(createElement(CollectorStateNotice, { health: { ...health, available: true } }))
    ).toBe('');
  });
});

describe('CollectorStateNotice key mismatch', () => {
  test('shows a calm restart hint, not the "open the panel" link', () => {
    const health: CollectorHealth = { available: false, keyMismatch: true };
    const html = render(createElement(CollectorStateNotice, { health }));
    expect(html).toContain("The collector&#x27;s management key doesn&#x27;t match");
    expect(html).toContain('Restart the collector');
    expect(html).not.toContain('<a');
  });
});
