import { beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import i18n from '@/i18n';
import { camelizeKeys, normalizeChains } from '@/services/api/collector';
import type { CollectorChains } from '@/types/collector';
import { AntigravityLimits } from '@/features/dashboard/components/AntigravityLimits';
import { CostChart } from '@/components/charts/CostChart';
import { RecentRequests } from '@/features/dashboard/components/RecentRequests';
import { FallbackChains } from '@/features/dashboard/components/FallbackChains';

const loadChains = (file: string) =>
  normalizeChains(
    camelizeKeys<CollectorChains>(
      JSON.parse(readFileSync(`collector/tests/fixtures/${file}`, 'utf8'))
    )
  );
const liveChains = () => loadChains('live-chains.json');

const render = (node: ReturnType<typeof createElement>) =>
  renderToStaticMarkup(createElement(MemoryRouter, null, node));

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

describe('FallbackChains', () => {
  test('renders Claude then GPT lanes with node states and the chain end', () => {
    const html = render(createElement(FallbackChains, { chains: liveChains() }));
    expect(html.indexOf('claude-opus-5-5')).toBeGreaterThan(-1);
    expect(html.indexOf('claude-opus-5-5')).toBeLessThan(html.indexOf('gpt-6.3-astra'));
    expect(html).toContain('Serving');
    expect(html).toContain('Out until');
    expect(html).toContain('End of chain · 429');
    expect(html).not.toContain('antigravity');
  });

  test('renders collector fractions as percent left on every bar', () => {
    const html = render(createElement(FallbackChains, { chains: loadChains('chains-quota.json') }));
    expect(html).toContain('71% left');
    expect(html).toContain('38% left');
    expect(html).toContain('0% left');
    expect(html).toContain('100% left');
    expect(html).not.toMatch(/(?<![0-9])1% left/);
  });

  test('lays nodes out in a row joined by arrows, with visible reset times and tooltips', () => {
    const html = render(createElement(FallbackChains, { chains: loadChains('chains-quota.json') }));
    expect(html).toMatch(/<li[^>]*aria-hidden="true"[^>]*><svg/);
    expect(html).toMatch(/title="Resets [^"]+"/);
    expect(html).toMatch(/>Resets [^<]+</);
    expect(html).toContain('When no account can serve a request, the proxy returns 429.');
  });

  test('puts the serving node on the inset surface', () => {
    const html = render(createElement(FallbackChains, { chains: liveChains() }));
    expect(html).toMatch(/data-state="serving"[^>]*>(?:(?!<li).)*data-inset/s);
  });

  test('lists narrower coverage for a model variant', () => {
    const chains = liveChains();
    chains.families[0].narrower = [{ model: 'claude-opus-5-5-medium', accounts: ['Antigravity'] }];
    const html = render(createElement(FallbackChains, { chains }));
    expect(html).toContain('claude-opus-5-5-medium');
    expect(html).toContain('Antigravity only');
  });

  test('shows the early warning with the pace only when one account is left', () => {
    const chains = liveChains();
    chains.families[0].warning = { accountsLeft: 1, minutesAtPace: 40 };
    let html = render(createElement(FallbackChains, { chains }));
    expect(html).toContain('Claude: 1 account left · about 40 min at current pace');

    chains.families[0].warning = { accountsLeft: 3, minutesAtPace: 40 };
    html = render(createElement(FallbackChains, { chains }));
    expect(html).not.toContain('account left');
    expect(html).not.toContain('at current pace');
  });

  test('rounds a fractional pace to whole minutes', () => {
    const chains = liveChains();
    chains.families[0].warning = { accountsLeft: 1, minutesAtPace: 37.142857 };
    const html = render(createElement(FallbackChains, { chains }));
    expect(html).toContain('about 37 min at current pace');
    chains.families[0].warning = { accountsLeft: 1, minutesAtPace: 0.2 };
    expect(render(createElement(FallbackChains, { chains }))).toContain('about 1 min');
  });

  test('a reset on another day carries a weekday and labels are localized', () => {
    const chains = liveChains();
    const at = Date.now() + 3 * 86_400_000;
    chains.families[0].nodes[1].outUntil = at;
    chains.families[0].nodes[1].quota = [
      { window: '5h', left: 0, leftPercent: 0, resetsAt: at, observedAt: Date.now() },
    ];
    const html = render(createElement(FallbackChains, { chains }));
    const weekday = new Intl.DateTimeFormat('en', { weekday: 'short' }).format(new Date(at));
    expect(html).toContain(`Out until ${weekday} `);
    expect(html).toContain(`Resets ${weekday} `);
    expect(html).toContain('>Weekly<');
  });

  test('colours the cost chart by family, not by position', () => {
    const data = {
      buckets: [1, 2],
      costUnpriced: [],
      series: [
        { key: 'claude', cost: [0, 0], requests: [0, 0] },
        { key: 'gpt', cost: [1, 2], requests: [1, 1] },
      ],
    };
    const html = render(
      createElement(CostChart, {
        data,
        locale: 'en',
        familyLabel: (f: string) => f,
        bucketLabel: String,
        ariaLabel: (total: string) => total,
        emptyText: '',
      })
    );
    expect(html).toContain('var(--series-2)');
    expect(html).not.toContain('var(--series-1)');
  });

  test('recent requests scroller is a focusable labelled region', () => {
    const html = render(
      createElement(RecentRequests, {
        rows: [
          {
            id: 'a',
            ts: 0,
            model: 'm',
            client: 'c',
            account: 'x',
            attempts: 1,
            status: 'ok',
            class: 'ok',
            cost: 1,
            tokens: { input: 1, output: 1 },
            latencyMs: 1,
            error: null,
          },
        ],
      })
    );
    expect(html).toMatch(/role="region"[^>]*aria-label="Recent requests"/);
    expect(html).toContain('tabindex="0"');
  });

  test('never offers a ratio of cached to input tokens', () => {
    const html = render(createElement(FallbackChains, { chains: liveChains() }));
    expect(html).not.toMatch(/cache/i);
  });

  test('renders per-family Auto/Manual priority toggle when scheduler status is supplied', () => {
    const html = render(
      createElement(FallbackChains, {
        chains: liveChains(),
        scheduler: {
          config: {
            enabled: { claude: true, codex: false },
            lowQuotaThreshold: 0.03,
            weeklyGuardThreshold: 0.1,
          },
          decisions: {
            claude: { enabled: true, primary: 'Claude a11…', reason: 'finish_active_window', evaluatedAt: 1 },
            codex: { enabled: false, primary: 'Codex b22…', reason: 'disabled', evaluatedAt: 1 },
          },
          recentChanges: [],
        },
        onToggleScheduler: () => {},
      })
    );
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('>Auto<');
    expect(html).toContain('>Manual<');
    expect(html).toContain('Pre-switch ≤3%');
  });
});

describe('AntigravityLimits', () => {
  test('is limits only: not-routed note, lock mark, no refresh control', () => {
    const html = render(
      createElement(AntigravityLimits, { antigravity: liveChains().antigravity })
    );
    expect(html).toContain('Gemini via T3 · not routed');
    expect(html).toContain('Protected');
    expect(html).not.toContain('<button');
    expect(html).not.toMatch(/refresh/i);
  });

  test('the reading age advances with the clock', () => {
    const antigravity = liveChains().antigravity;
    antigravity.observedAt = 1_000_000;
    const at = (now: number) => render(createElement(AntigravityLimits, { antigravity, now }));
    expect(at(1_000_000 + 5 * 60_000)).toContain('5 minutes ago');
    expect(at(1_000_000 + 65 * 60_000)).toContain('1 hour ago');
  });

  test('renders antigravity fractions as percent left', () => {
    const html = render(
      createElement(AntigravityLimits, {
        antigravity: loadChains('chains-quota.json').antigravity,
      })
    );
    expect(html).toContain('38% left');
    expect(html).not.toMatch(/(?<![0-9])0% left/);
  });

  test('shows percent left and the reading age for a quota reading', () => {
    const antigravity = liveChains().antigravity;
    antigravity.observedAt = Date.now() - 5 * 60_000;
    antigravity.quota = [
      {
        window: '5h',
        left: 0,
        leftPercent: 0,
        resetsAt: Date.now() + 3_600_000,
        observedAt: antigravity.observedAt,
        group: 'Claude/GPT',
      },
    ];
    const html = render(createElement(AntigravityLimits, { antigravity }));
    expect(html).toContain('0% left');
    expect(html).toContain('Claude/GPT');
    expect(html).toContain('5 minutes ago');
  });
});
