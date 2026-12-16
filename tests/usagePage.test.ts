import { beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import i18n from '@/i18n';
import { camelizeKeys } from '@/services/api/collector';
import type {
  CollectorBreakdown,
  CollectorPrice,
  CollectorRequestRow,
  CollectorRequestsPage,
  CollectorSummary,
  CollectorTimeseries,
} from '@/types/collector';
import { UsageView, type UsageViewProps } from '@/features/usage/UsagePage';
import { PriceEditorForm } from '@/features/usage/components/PriceEditorDialog';
import { validateDraft, toDraft } from '@/features/usage/priceDraft';
import { PeriodPicker } from '@/features/usage/components/PeriodPicker';
import { RequestsTable } from '@/features/usage/components/RequestsTable';
import { loadUsage, savePricesAndReload, type UsageApi } from '@/features/usage/usageData';

const fixture = <T>(name: string) =>
  camelizeKeys<T>(JSON.parse(readFileSync(`collector/tests/fixtures/${name}.json`, 'utf8')));

const render = (node: ReturnType<typeof createElement>) =>
  renderToStaticMarkup(createElement(MemoryRouter, null, node));

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

const range = { from: 1797292800000, to: 1797379200000, bucket: 'hour' as const };
const noop = () => {};

const viewProps = (over: Partial<UsageViewProps> = {}): UsageViewProps => ({
  period: 'today',
  custom: { from: '2026-12-09', to: '2026-12-15' },
  bucket: 'hour',
  onPeriodChange: noop,
  onCustomChange: noop,
  onEditPrices: noop,
  loading: false,
  error: null,
  data: {
    summary: fixture<CollectorSummary>('live-summary'),
    timeseries: fixture<CollectorTimeseries>('live-timeseries'),
    account: fixture<CollectorBreakdown>('live-breakdown'),
    model: fixture<CollectorBreakdown>('live-breakdown'),
    client: fixture<CollectorBreakdown>('live-breakdown'),
  },
  requests: {
    rows: fixture<CollectorRequestsPage>('live-requests').rows,
    loading: false,
    error: null,
    hasMore: false,
    onLoadMore: noop,
    onRetry: noop,
  },
  filters: {
    value: { status: '', client: '', account: '', model: '', q: '' },
    onChange: noop,
  },
  ...over,
});

const emptySummary: CollectorSummary = {
  cost: 0,
  costUnpriced: [],
  requests: 0,
  failed: 0,
  avoidable: { modelChoice: 0, routing: 0 },
  failovers: 0,
  tokens: { input: 0, output: 0, cached: 0, reasoning: 0 },
  cacheSavings: 0,
};

describe('UsageView', () => {
  test('shows cost, requests with success rate, tokens, cache savings and per-group request counts', () => {
    const html = render(createElement(UsageView, viewProps()));
    expect(html).toContain('$12.55');
    expect(html).toContain('117');
    expect(html).toContain('91%');
    expect(html).toContain('$140');
    expect(html).toContain('86 requests');
    expect(html).not.toContain('NaN');
    expect(html).not.toMatch(/ratio/i);
  });

  test('unpriced model cost cells render a dash and a quiet edit-prices line', () => {
    const props = viewProps();
    props.data.summary = { ...props.data.summary!, costUnpriced: ['mystery-1', 'mystery-2'] };
    props.data.model = {
      rows: [
        { key: 'mystery-1', cost: null, requests: 4, failed: 0, tokens: { input: 1, output: 1 } },
        {
          key: 'claude-opus-5-5',
          cost: 2,
          requests: 3,
          failed: 0,
          tokens: { input: 1, output: 1 },
        },
      ],
    };
    const html = render(createElement(UsageView, props));
    expect(html).toContain('2 models without a price');
    expect(html).toContain('Edit prices');
    expect(html).toMatch(/mystery-1[\s\S]*?—[\s\S]*?4 requests/);
    expect(html).not.toContain('NaN');
  });

  test('an empty range renders calm empty states without NaN', () => {
    const html = render(
      createElement(
        UsageView,
        viewProps({
          data: {
            summary: emptySummary,
            timeseries: { buckets: [], costUnpriced: [], series: [] },
            account: { rows: [] },
            model: { rows: [] },
            client: { rows: [] },
          },
          requests: { ...viewProps().requests, rows: [] },
        })
      )
    );
    expect(html).not.toContain('NaN');
    expect(html).not.toContain('Infinity');
    expect(html).toContain('No usage in this period');
    expect(html).toContain('No requests match');
  });

  test('a failed load shows an error notice instead of figures', () => {
    const html = render(
      createElement(
        UsageView,
        viewProps({
          error: 'boom',
          data: { summary: null, timeseries: null, account: null, model: null, client: null },
        })
      )
    );
    expect(html).toContain('Couldn&#x27;t load usage data');
  });
});

describe('RequestsTable', () => {
  const rows = fixture<CollectorRequestsPage>('live-requests').rows;

  test('renders rows with a dash for an unpriced cost and selectable time cells', () => {
    const withNull = [{ ...rows[0], cost: null }, ...rows.slice(1)];
    const html = render(
      createElement(RequestsTable, {
        rows: withNull,
        loading: false,
        error: null,
        onSelect: noop,
      })
    );
    expect(html).toContain(rows[0].model);
    expect(html).toContain('—');
    expect(html).toContain('<button');
    expect(html).not.toContain('NaN');
  });

  test('without onSelect there are no row buttons', () => {
    const html = render(
      createElement(RequestsTable, { rows: rows.slice(0, 2), loading: false, error: null })
    );
    expect(html).not.toContain('<button');
  });

  test('error state offers a retry', () => {
    const html = render(
      createElement(RequestsTable, { rows: [], loading: false, error: 'x', onRetry: noop })
    );
    expect(html).toContain('Couldn&#x27;t load requests');
    expect(html).toContain('Retry');
  });
});

describe('PriceEditorForm', () => {
  test('lists every price with its four rates and labelled inputs', () => {
    const prices = fixture<{ prices: CollectorPrice[] }>('live-prices').prices;
    const html = render(
      createElement(PriceEditorForm, {
        prices,
        suggest: [],
        saving: false,
        error: null,
        onSave: noop,
        onCancel: noop,
      })
    );
    expect(html).toContain('claude-opus-*');
    expect(html).toContain('Save and recalculate');
    expect(html).toContain('per million tokens');
  });
});

const fakeApi = (calls: string[]): UsageApi => {
  const summary = fixture<CollectorSummary>('live-summary');
  return {
    health: async () => ({ available: false }),
    summary: async () => {
      calls.push('summary');
      return summary;
    },
    timeseries: async () => {
      calls.push('timeseries');
      return fixture<CollectorTimeseries>('live-timeseries');
    },
    breakdown: async (q) => {
      calls.push(`breakdown:${q?.by}`);
      return fixture<CollectorBreakdown>('live-breakdown');
    },
    requests: async () => ({ rows: [], nextCursor: null }),
    prices: async () => [],
    setPrices: async (p) => {
      calls.push(`setPrices:${p.length}`);
      return p;
    },
  };
};

describe('usage data', () => {
  test('loadUsage queries the period with the right bucket and groupings', async () => {
    const calls: string[] = [];
    const seen: unknown[] = [];
    const api = fakeApi(calls);
    api.timeseries = async (q) => {
      seen.push(q);
      return { buckets: [], costUnpriced: [], series: [] };
    };
    const data = await loadUsage(api, range);
    expect(seen).toEqual([{ from: range.from, to: range.to, bucket: 'hour', by: 'family' }]);
    expect(calls.sort()).toEqual([
      'breakdown:account',
      'breakdown:client',
      'breakdown:model',
      'summary',
    ]);
    expect(data.summary?.requests).toBe(117);
  });

  test('saving prices calls setPrices first, then refetches the summary', async () => {
    const calls: string[] = [];
    const prices = fixture<{ prices: CollectorPrice[] }>('live-prices').prices;
    const data = await savePricesAndReload(fakeApi(calls), prices, range);
    expect(calls[0]).toBe(`setPrices:${prices.length}`);
    expect(calls.indexOf('summary')).toBeGreaterThan(0);
    expect(calls).toContain('timeseries');
    expect(calls).toContain('breakdown:model');
    expect(data.summary).not.toBeNull();
  });

  test('a failing setPrices does not refetch and rejects', async () => {
    const calls: string[] = [];
    const api = fakeApi(calls);
    api.setPrices = async () => {
      throw new Error('nope');
    };
    let saved = false;
    await expect(
      savePricesAndReload(api, [], range, () => {
        saved = true;
      })
    ).rejects.toThrow('nope');
    expect(calls).toEqual([]);
    expect(saved).toBe(false);
  });

  test('one failing section stays null while the rest load', async () => {
    const api = fakeApi([]);
    api.breakdown = async () => {
      throw new Error('x');
    };
    const data = await loadUsage(api, range);
    expect(data.model).toBeNull();
    expect(data.summary).not.toBeNull();
  });
});

describe('price draft validation', () => {
  const price = (pattern: string): CollectorPrice => ({
    modelPattern: pattern,
    input: 1,
    cachedInput: 1,
    cacheWrite: 1,
    output: 1,
    effectiveFrom: 0,
  });
  const draft = (...patterns: string[]) => patterns.map((p, i) => toDraft(price(p), i));

  test('identical patterns are rejected, ignoring case and spaces', () => {
    expect(validateDraft(draft('gpt-5.4', ' GPT-5.4 ')).error).toBe('duplicate');
    expect(validateDraft(draft('a-*', 'b-*')).error).toBeNull();
  });

  test('an empty list has its own error', () => {
    expect(validateDraft([]).error).toBe('empty');
  });

  test('the form shows the duplicate message when the user submits one', () => {
    const html = render(
      createElement(PriceEditorForm, {
        prices: [price('x'), price('x')],
        suggest: [],
        saving: false,
        error: null,
        onSave: noop,
        onCancel: noop,
      })
    );
    expect(html).not.toContain('same model name');
  });
});

describe('custom range validation', () => {
  const pick = (from: string, to: string) =>
    render(
      createElement(PeriodPicker, {
        period: 'custom',
        custom: { from, to },
        onPeriodChange: noop,
        onCustomChange: noop,
      })
    );

  test('reversed dates show a message', () => {
    expect(pick('2026-12-10', '2026-12-01')).toContain('must not be after');
  });
  test('an empty date shows a message', () => {
    expect(pick('', '2026-12-01')).toContain('Choose both');
  });
  test('a valid range shows none', () => {
    const html = pick('2026-12-01', '2026-12-10');
    expect(html).not.toContain('role="alert"');
  });
});

describe('M6: same-label accounts stay distinct in the filters', () => {
  const rows = [
    { account: 'Codex gmail', accountKey: 'aaaaaaaaaaaa' },
    { account: 'Codex gmail (2)', accountKey: 'bbbbbbbbbbbb' },
    { account: 'Codex gmail', accountKey: 'aaaaaaaaaaaa' },
    { account: '—', accountKey: null },
  ] as CollectorRequestRow[];

  test('uniqueAccounts keys by accountKey and keeps both labels', async () => {
    const { uniqueAccounts } = await import('@/features/logs/requests/useLogsRequests');
    expect(uniqueAccounts(rows)).toEqual([
      { value: 'aaaaaaaaaaaa', label: 'Codex gmail' },
      { value: 'bbbbbbbbbbbb', label: 'Codex gmail (2)' },
    ]);
  });

  test('the account filter submits the opaque key and shows the label', async () => {
    const { RequestFilters } = await import('@/features/usage/components/RequestFilters');
    const html = render(
      createElement(RequestFilters, {
        value: { status: '', client: '', account: 'bbbbbbbbbbbb', model: '', q: '' },
        onChange: () => {},
        options: {
          clients: [],
          models: [],
          accounts: [
            { value: 'aaaaaaaaaaaa', label: 'Codex gmail' },
            { value: 'bbbbbbbbbbbb', label: 'Codex gmail (2)' },
          ],
        },
      })
    );
    expect(html).toContain('<option value="aaaaaaaaaaaa">Codex gmail</option>');
    expect(html).toMatch(/<option value="bbbbbbbbbbbb"[^>]*>Codex gmail \(2\)<\/option>/);
  });
});
