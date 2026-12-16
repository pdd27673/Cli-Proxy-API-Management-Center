import { beforeAll, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import i18n from '@/i18n';
import { Notice } from '@/components/ui/Notice';
import { Panel } from '@/components/ui/Panel';
import { QuotaBar } from '@/components/ui/QuotaBar';

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

describe('QuotaBar', () => {
  test('renders percent left without the bad class when quota remains', () => {
    const html = renderToStaticMarkup(createElement(QuotaBar, { left: 92, label: '5h' }));
    expect(html).toContain('92% left');
    expect(html).toContain('5h');
    expect(html).not.toContain('data-state="bad"');
  });

  test('marks an exhausted quota as bad', () => {
    const html = renderToStaticMarkup(createElement(QuotaBar, { left: 0, label: 'Weekly' }));
    expect(html).toContain('0% left');
    expect(html).toContain('data-state="bad"');
  });

  test('renders an em dash with an unknown aria label when left is null', () => {
    const html = renderToStaticMarkup(createElement(QuotaBar, { left: null, label: '5h' }));
    expect(html).toContain('—');
    expect(html).toContain('aria-label="5h: unknown"');
    expect(html).not.toContain('% left');
  });

  test('keeps the text neutral for a low (not critical) remainder', () => {
    const html = renderToStaticMarkup(createElement(QuotaBar, { left: 30, label: '5h' }));
    expect(html).not.toContain('data-state="bad"');
    expect(html).toContain('data-quota-level="low"');
  });

  test('clamps negative values to 0 and marks them bad', () => {
    const html = renderToStaticMarkup(createElement(QuotaBar, { left: -5, label: '5h' }));
    expect(html).toContain('0% left');
    expect(html).toContain('data-state="bad"');
  });

  test('treats NaN as unknown', () => {
    const html = renderToStaticMarkup(createElement(QuotaBar, { left: NaN, label: '5h' }));
    expect(html).toContain('aria-label="5h: unknown"');
    expect(html).not.toContain('data-state="bad"');
  });

  test('clamps out-of-range values', () => {
    const html = renderToStaticMarkup(createElement(QuotaBar, { left: 140, label: '5h' }));
    expect(html).toContain('100% left');
  });

  test('shows the reset hint when provided', () => {
    const html = renderToStaticMarkup(
      createElement(QuotaBar, { left: 40, label: '5h', resetsAt: 'in 2h' })
    );
    expect(html).toContain('in 2h');
  });
});

describe('Panel', () => {
  test('renders children and an inset variant', () => {
    const plain = renderToStaticMarkup(createElement(Panel, null, 'body'));
    const inset = renderToStaticMarkup(createElement(Panel, { inset: true }, 'body'));
    expect(plain).toContain('body');
    expect(inset).not.toBe(plain);
    expect(inset).toContain('data-inset="true"');
    expect(plain).not.toContain('data-inset');
  });
});

describe('Notice', () => {
  test('renders title and action as a polite status by default', () => {
    const html = renderToStaticMarkup(
      createElement(Notice, { tone: 'attention', title: 'Sign in again', action: 'Fix' })
    );
    expect(html).toContain('Sign in again');
    expect(html).toContain('Fix');
    expect(html).toContain('data-tone="attention"');
    expect(html).toContain('role="status"');
  });

  test('urgent notices use role=alert', () => {
    const html = renderToStaticMarkup(
      createElement(Notice, { tone: 'attention', title: 'Down', urgent: true })
    );
    expect(html).toContain('role="alert"');
  });
});
