import { describe, expect, test } from 'bun:test';
import { attentionLevel, failureRateLevel, quotaLevel, successRateLevel } from '@/utils/attention';

describe('quotaLevel', () => {
  test('buckets by percent left', () => {
    expect(quotaLevel(100)).toBe('ok');
    expect(quotaLevel(50.1)).toBe('ok');
    expect(quotaLevel(50)).toBe('low');
    expect(quotaLevel(20)).toBe('low');
    expect(quotaLevel(19.9)).toBe('critical');
    expect(quotaLevel(0)).toBe('critical');
  });
  test('unknown is never coloured', () => {
    expect(quotaLevel(null)).toBe('unknown');
    expect(quotaLevel(undefined)).toBe('unknown');
    expect(quotaLevel(Number.NaN)).toBe('unknown');
  });
});

describe('rate levels', () => {
  test('success rate thresholds', () => {
    expect(successRateLevel(1)).toBe('ok');
    expect(successRateLevel(0.98)).toBe('ok');
    expect(successRateLevel(0.979)).toBe('low');
    expect(successRateLevel(0.9)).toBe('low');
    expect(successRateLevel(0.899)).toBe('critical');
    expect(successRateLevel(null)).toBe('ok');
  });
  test('failure rate mirrors success rate', () => {
    expect(failureRateLevel(0)).toBe('ok');
    expect(failureRateLevel(0.05)).toBe('low');
    expect(failureRateLevel(0.2)).toBe('critical');
  });
  test('attentionLevel hides ok and unknown', () => {
    expect(attentionLevel('ok')).toBeUndefined();
    expect(attentionLevel('unknown')).toBeUndefined();
    expect(attentionLevel('low')).toBe('low');
    expect(attentionLevel('critical')).toBe('critical');
  });
});

describe('attention markup', () => {
  const render = async () => {
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { default: i18n } = await import('@/i18n');
    await i18n.changeLanguage('en');
    const { QuotaBar } = await import('@/components/ui/QuotaBar');
    const { Notice } = await import('@/components/ui/Notice');
    const bar = (left: number | null) =>
      renderToStaticMarkup(createElement(QuotaBar, { left, label: '5h' }));
    return { bar, Notice, createElement, renderToStaticMarkup };
  };

  test('QuotaBar tags its track with the level and reddens only critical text', async () => {
    const { bar } = await render();
    expect(bar(80)).toContain('data-quota-level="ok"');
    expect(bar(35)).toContain('data-quota-level="low"');
    expect(bar(10)).toContain('data-quota-level="critical"');
    expect(bar(10)).toContain('data-state="bad"');
    expect(bar(35)).not.toContain('data-state="bad"');
    expect(bar(null)).toContain('data-quota-level="unknown"');
  });

  test('warning notices carry their own tone', async () => {
    const { Notice, createElement, renderToStaticMarkup } = await render();
    const html = renderToStaticMarkup(createElement(Notice, { tone: 'warning', title: 'x' }));
    expect(html).toContain('data-tone="warning"');
  });
});
