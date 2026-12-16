import { beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import i18n from '@/i18n';
import { camelizeKeys } from '@/services/api/collector';
import type { CollectorCodexSwitchResult, CollectorCodexThreads } from '@/types/collector';
import {
  BypassThreadsBody,
  BypassThreadsFooter,
} from '@/features/dashboard/components/BypassThreadsDialog';
import {
  canConfirm,
  confirmSwitch,
  initialSwitchState,
  switchReducer,
  type SwitchState,
} from '@/features/dashboard/components/bypassSwitch';

const threads = camelizeKeys<CollectorCodexThreads>(
  JSON.parse(readFileSync('collector/tests/fixtures/live-codex-threads.json', 'utf8'))
);
const ids = threads.threads.map((th) => th.id);
const noop = () => {};

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

const select = (state: SwitchState, id: string) => switchReducer(state, { type: 'toggle', id });

describe('selection and confirm gating', () => {
  test('confirm is disabled with nothing selected and enabled once a thread is selected', () => {
    const empty = initialSwitchState;
    expect(canConfirm(empty)).toBe(false);
    expect(
      renderToStaticMarkup(
        createElement(BypassThreadsFooter, { state: empty, onCancel: noop, onConfirm: noop })
      )
    ).toMatch(/<button[^>]*disabled=""[^>]*>[^<]*<span>Switch selected \(0\)/);
    const one = select(empty, ids[0]);
    expect(canConfirm(one)).toBe(true);
    expect(canConfirm({ ...one, phase: 'submitting' })).toBe(false);
  });

  test('select all then clear; toggle removes', () => {
    const all = switchReducer(initialSwitchState, { type: 'selectAll', ids });
    expect([...all.selected].sort()).toEqual([...ids].sort());
    expect(switchReducer(all, { type: 'clear' }).selected.size).toBe(0);
    expect(select(select(initialSwitchState, ids[0]), ids[0]).selected.size).toBe(0);
  });
});

describe('confirmSwitch', () => {
  test('sends the explicit selected ids (never "all") and refreshes after success', async () => {
    const calls: unknown[] = [];
    let refreshed = 0;
    const result: CollectorCodexSwitchResult = { backup: '/tmp/state.bak', changed: 2 };
    const actions: string[] = [];
    await confirmSwitch({
      api: {
        switchCodexThreads: async (arg) => {
          calls.push(arg);
          return result;
        },
      },
      selected: new Set(ids),
      refresh: async () => {
        refreshed += 1;
      },
      dispatch: (a) => actions.push(a.type),
      isCurrent: () => true,
    });
    expect(calls).toEqual([ids]);
    expect(refreshed).toBe(1);
    expect(actions).toEqual(['submit', 'success']);
  });

  test('does nothing for an empty selection', async () => {
    let called = false;
    await confirmSwitch({
      api: {
        switchCodexThreads: async () => {
          called = true;
          return { backup: '', changed: 0 };
        },
      },
      selected: new Set(),
      refresh: async () => {},
      dispatch: noop,
      isCurrent: () => true,
    });
    expect(called).toBe(false);
  });

  test('a failure keeps the selection, records the error and does not refresh', async () => {
    let refreshed = 0;
    let state: SwitchState = switchReducer(initialSwitchState, { type: 'selectAll', ids });
    const before = new Set(state.selected);
    await confirmSwitch({
      api: {
        switchCodexThreads: async () => {
          throw new Error('database is locked');
        },
      },
      selected: state.selected,
      refresh: async () => {
        refreshed += 1;
      },
      dispatch: (a) => {
        state = switchReducer(state, a);
      },
      isCurrent: () => true,
    });
    expect(refreshed).toBe(0);
    expect(state.phase).toBe('error');
    expect(state.error).toBe('database is locked');
    expect(state.result).toBeNull();
    expect(state.selected).toEqual(before);
    expect(canConfirm(state)).toBe(true);
  });

  test('a superseded dialog (closed) dispatches nothing', async () => {
    const actions: string[] = [];
    await confirmSwitch({
      api: { switchCodexThreads: async () => ({ backup: 'b', changed: 1 }) },
      selected: new Set(ids),
      refresh: async () => {},
      dispatch: (a) => actions.push(a.type),
      isCurrent: () => false,
    });
    expect(actions).toEqual(['submit']);
  });
});

describe('rendering', () => {
  const body = (state: SwitchState, data: CollectorCodexThreads = threads) =>
    renderToStaticMarkup(
      createElement(BypassThreadsBody, { threads: data, state, locale: 'en', dispatch: noop })
    );

  test('lists provider counts and each thread with a checkbox and select-all', () => {
    const html = body(initialSwitchState);
    expect(html).toContain('Example thread A');
    expect(html).toContain('/Users/example/project-a');
    expect(html).toContain('openai_token_sharing');
    expect(html.match(/type="checkbox"/g)).toHaveLength(threads.threads.length + 1);
    expect(html).toContain(
      'A backup of Codex&#x27;s database is made first. Resume running threads afterwards.'
    );
  });

  test('thread text is escaped, never HTML', () => {
    const evil: CollectorCodexThreads = {
      ...threads,
      threads: [{ ...threads.threads[0], title: '<img src=x onerror=alert(1)>' }],
    };
    const html = body(initialSwitchState, evil);
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });

  test('success shows the backup path and changed count', () => {
    const html = body({
      ...initialSwitchState,
      phase: 'done',
      result: { backup: '/Users/example/.codex/state.bak', changed: 2 },
    });
    expect(html).toContain('/Users/example/.codex/state.bak');
    expect(html).toContain('Resume running threads');
    expect(html).toMatch(/Threads switched[^]*2/);
  });

  test('partial success says how many of the selection switched', () => {
    const html = body({
      ...initialSwitchState,
      phase: 'done',
      requested: 5,
      result: { backup: '/b', changed: 3 },
    });
    expect(html).toContain('Switched 3 of 5 selected');
    expect(
      body({
        ...initialSwitchState,
        phase: 'done',
        requested: 3,
        result: { backup: '/b', changed: 3 },
      })
    ).not.toContain('of 3 selected');
  });

  test('failure shows the error and keeps the list', () => {
    const html = body({
      ...select(initialSwitchState, ids[0]),
      phase: 'error',
      error: 'database is locked',
    });
    expect(html).toContain('database is locked');
    expect(html).toContain('Example thread A');
    expect(html).toContain('checked=""');
  });
});
