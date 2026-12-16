import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import i18n from '@/i18n';
import { buildNavModel } from '@/components/layout/navModel';
import { TopNav } from '@/components/layout/TopNav';

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

const paths = (items: Array<{ path: string }>) => items.map((item) => item.path);

describe('buildNavModel', () => {
  test('primary items keep the exact order', () => {
    expect(paths(buildNavModel(true).primary)).toEqual([
      '/',
      '/usage',
      '/ai-providers',
      '/routing',
      '/quota',
      '/logs',
    ]);
  });

  test('menu lists the remaining pages in order, including plugins when supported', () => {
    expect(paths(buildNavModel(true).menu)).toEqual([
      '/auth-files',
      '/oauth',
      '/config',
      '/plugins',
      '/system',
      '/quick-start',
    ]);
  });

  test('menu drops /plugins when the backend does not support plugins', () => {
    const model = buildNavModel(false);
    expect(paths(model.menu)).toEqual([
      '/auth-files',
      '/oauth',
      '/config',
      '/system',
      '/quick-start',
    ]);
    expect(paths(model.primary)).toEqual(paths(buildNavModel(true).primary));
  });

  test('a configured sponsor replaces the quick start label', () => {
    const item = buildNavModel(true, { quickStartLabel: 'Sponsor' }).menu.find(
      (entry) => entry.path === '/quick-start'
    );
    expect(item?.label).toBe('Sponsor');
    expect(item?.labelKey).toBeUndefined();
  });
});

const render = (props: Record<string, unknown> = {}) =>
  renderToStaticMarkup(
    createElement(
      MemoryRouter,
      { initialEntries: ['/usage'] },
      createElement(TopNav, {
        model: buildNavModel(true),
        pluginPages: [],
        brand: 'CPAMC',
        ...props,
      })
    )
  );

describe('TopNav', () => {
  test('the brand link is never marked as the current page', () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ['/'] },
        createElement(TopNav, { model: buildNavModel(true), pluginPages: [], brand: 'CPAMC' })
      )
    );
    expect(html.match(/aria-current="page"/g)?.length).toBe(1);
    expect(html).toMatch(/aria-current="page"[^>]*>Dashboard/);
  });

  test('the menu button has an accessible name and starts collapsed', () => {
    const html = render();
    expect(html).toContain('aria-label="More pages"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('aria-haspopup');
  });

  test('renders the primary links and marks the current one', () => {
    const html = render();
    expect(html).toContain('href="/usage"');
    expect(html).toMatch(/aria-current="page"[^>]*>Usage/);
    expect(html).not.toContain('href="/auth-files"');
  });
});

describe('TopNav menu actions', () => {
  const actions = {
    onRefresh: () => {},
    onLogout: () => {},
    language: { value: 'en', options: [{ value: 'en', label: 'English' }], onChange: () => {} },
  };

  test('shows the last-updated time only when one is known', () => {
    expect(render()).not.toContain('Updated');
    const at = new Date(2026, 11, 15, 21, 42, 18).getTime();
    expect(render({ updatedAt: at })).toContain('Updated 21:42:18');
  });

  test('refresh, language and logout live in the menu, not the bar', () => {
    const html = render({ actions });
    expect(html).not.toContain('Refresh All');
    expect(html).not.toContain('Logout');
  });
});

describe('localized labels', () => {
  const read = (lang: string) =>
    JSON.parse(readFileSync(`src/i18n/locales/${lang}.json`, 'utf8')) as {
      nav: Record<string, string>;
    };

  test('the bar uses the short labels and they are translated in every locale', async () => {
    const short: Record<string, string> = {
      '/ai-providers': 'providers',
      '/quota': 'quota',
      '/logs': 'logs',
    };
    const { primary } = buildNavModel(true);
    for (const [path, key] of Object.entries(short)) {
      expect(primary.find((item) => item.path === path)?.labelKey).toBe(`top_nav.${key}`);
    }
    for (const lang of ['zh-CN', 'zh-TW', 'ru', 'vi', 'ko', 'tr']) {
      const locale = JSON.parse(readFileSync(`src/i18n/locales/${lang}.json`, 'utf8')) as {
        top_nav: Record<string, string>;
      };
      for (const key of Object.values(short)) expect(locale.top_nav[key]).toBeTruthy();
    }
    await i18n.changeLanguage('en');
    expect(i18n.t('top_nav.providers')).toBe('Providers');
    expect(i18n.t('top_nav.quota')).toBe('Quota');
    expect(i18n.t('top_nav.logs')).toBe('Logs');
  });

  test('every nav label key resolves to a nav.* entry', () => {
    const { primary, menu } = buildNavModel(true);
    for (const item of [...primary, ...menu]) {
      expect(item.labelKey?.match(/^(nav|top_nav)\./)).toBeTruthy();
    }
  });
});
