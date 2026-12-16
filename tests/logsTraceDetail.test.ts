import { beforeAll, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import i18n from '@/i18n';
import type {
  CollectorCooldownReset,
  CollectorRequestRow,
  CollectorTrace,
  CollectorTraceAttempt,
} from '@/types/collector';
import { TraceDetail, resetsForTrace } from '@/features/logs/requests/TraceDetail';
import { RequestsView } from '@/features/logs/requests/RequestsView';
import { LogsPage } from '@/features/logs/LogsPage';

const render = (node: ReturnType<typeof createElement>) =>
  renderToStaticMarkup(createElement(MemoryRouter, null, node));

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

const T0 = 1797382166415;

const row = (over: Partial<CollectorRequestRow> = {}): CollectorRequestRow => ({
  id: 'trace-1',
  ts: T0,
  model: 'claude-opus-5-5-medium',
  client: 'T3 · sub-agent',
  account: 'Antigravity',
  attempts: 2,
  status: 'failed',
  class: 'model_choice',
  cost: null,
  tokens: { input: 0, output: 0 },
  latencyMs: 1200,
  error: null,
  ...over,
});

const attempt = (over: Partial<CollectorTraceAttempt> = {}): CollectorTraceAttempt => ({
  executionId: 'e1',
  traceId: 'trace-1',
  ts: T0,
  provider: 'claude',
  account: 'Claude jan…',
  accountKey: 'key-a',
  model: 'claude-opus-5-5-medium',
  alias: null,
  endpoint: null,
  latencyMs: 640,
  ttftMs: null,
  failed: 1,
  failStatus: 429,
  failCode: 'rate_limit',
  failBody: 'quota <b>gone</b>',
  retryAfterMs: null,
  inputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  cachedTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  ...over,
});

const trace = (over: Partial<CollectorTrace> = {}): CollectorTrace => ({
  attempts: [],
  class: 'model_choice',
  skippedForCoverage: [],
  ...over,
});

const detail = (r: CollectorRequestRow, t: CollectorTrace | null, extra = {}) =>
  render(
    createElement(TraceDetail, {
      row: r,
      trace: t,
      loading: false,
      error: null,
      resets: [],
      ...extra,
    })
  );

describe('TraceDetail', () => {
  test('a zero-attempt rejection says no account was tried and shows its code', () => {
    const html = detail(
      row({ id: 'rej:abc', attempts: 0 }),
      trace({
        rejection: {
          logName: 'abc',
          ts: T0,
          endpoint: null,
          model: 'claude-opus-5-5-medium',
          status: 404,
          code: 'model_not_found',
          message: 'unknown provider for model claude-opus-5-5-medium',
        },
      })
    );
    expect(html).toContain('No account was tried');
    expect(html).toContain('model_not_found');
    expect(html).toContain('unknown provider for model claude-opus-5-5-medium');
  });

  test('attempts keep their order', () => {
    const html = detail(
      row(),
      trace({
        attempts: [
          attempt({ account: 'first-acct' }),
          attempt({ executionId: 'e2', account: 'second-acct', ts: T0 + 1 }),
          attempt({ executionId: 'e3', account: 'third-acct', ts: T0 + 2 }),
        ],
      })
    );
    const at = (s: string) => html.indexOf(s);
    expect(at('first-acct')).toBeGreaterThan(-1);
    expect(at('first-acct')).toBeLessThan(at('second-acct'));
    expect(at('second-acct')).toBeLessThan(at('third-acct'));
  });

  test('the real error text is shown verbatim but escaped', () => {
    const html = detail(row(), trace({ attempts: [attempt()] }));
    expect(html).toContain('quota &lt;b&gt;gone&lt;/b&gt;');
    expect(html).not.toContain('<b>gone</b>');
  });

  test('class label, skipped accounts, tokens and latency render', () => {
    const html = detail(
      row({ status: 'ok', class: 'ok' }),
      trace({
        class: 'routing',
        skippedForCoverage: ['Claude gmail', 'Claude a11…'],
        attempts: [
          attempt({
            failed: 0,
            failStatus: null,
            failBody: null,
            inputTokens: 12,
            outputTokens: 34,
            reasoningTokens: 5,
            cacheReadTokens: 7,
          }),
        ],
      })
    );
    expect(html).toContain('Routing');
    expect(html).toContain('Skipped: not offered by Claude gmail, Claude a11…');
    expect(html).toContain('Reasoning');
    expect(html).toContain('640');
    expect(html).not.toContain('%');
  });

  test('loading and error states are calm and keep the row facts', () => {
    expect(detail(row(), null, { loading: true })).toContain('Loading');
    const html = detail(row(), null, { error: 'boom', onRetry() {} });
    expect(html).toContain('Couldn&#x27;t load this request.');
    expect(html).toContain('Retry');
  });

  test('auto-cleared cooldowns for the trace accounts are listed', () => {
    const resets: CollectorCooldownReset[] = [
      {
        ts: T0 - 60_000,
        account: 'Claude jan…',
        accountKey: 'key-a',
        modelKey: 'claude-opus-5-5',
        note: null,
        reason: 'quota_back',
        left: 0.03,
      },
      {
        ts: T0 - 60_000,
        account: 'Claude zed…',
        accountKey: 'key-z',
        modelKey: '',
        note: null,
        reason: 'quota_back',
        left: 0.03,
      },
    ];
    const t = trace({ attempts: [attempt()] });
    expect(resetsForTrace(t, resets, T0)).toHaveLength(1);
    const html = detail(row(), t, { resets });
    expect(html).toContain('Cooldowns cleared automatically');
    expect(html).toContain('claude-opus-5-5');
    expect(html).toContain('Claude jan…');
    expect(html).not.toContain('Claude zed');
  });

  test('an email-bearing credential id never reaches the markup', () => {
    const html = detail(
      row(),
      trace({ attempts: [{ ...attempt(), authId: 'claude-abc-jane@example.com.json' } as never] })
    );
    expect(html).not.toContain('@');
    expect(html).toContain('Claude jan…');
  });
});

describe('Logs requests view', () => {
  test('shows the calm collector-missing state', () => {
    const html = render(
      createElement(RequestsView, {
        health: { available: false },
        rows: [],
        loading: false,
        error: null,
        filters: {
          value: { status: '', client: '', account: '', model: '', q: '' },
          onChange() {},
        },
        selectedId: null,
        onSelect() {},
        detail: null,
      })
    );
    expect(html).toContain('8320');
  });

  test('the existing proxy log tab still renders behind the Requests default', () => {
    // useLocalStorage logs (and survives) the missing `window` of static rendering.
    const original = console.error;
    console.error = () => {};
    const html = (() => {
      try {
        return render(createElement(LogsPage, { initialTab: 'logs' }));
      } finally {
        console.error = original;
      }
    })();
    expect(html).toContain(i18n.t('logs.log_content'));
    expect(html).toContain(i18n.t('logs.req_tab_requests'));
  });
});
