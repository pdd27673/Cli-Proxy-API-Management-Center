import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Notice } from '@/components/ui/Notice';
import { Panel } from '@/components/ui/Panel';
import { CollectorStateNotice } from '@/features/dashboard/components/CollectorStateNotice';
import { useHeaderRefresh } from '@/hooks/useHeaderRefresh';
import type { CollectorHealth, CollectorRequestRow } from '@/types/collector';
import { Breakdowns } from './components/Breakdowns';
import { CostChart } from '@/components/charts/CostChart';
import { familyLabel } from '@/features/dashboard/format';
import { PeriodPicker, type CustomDates } from './components/PeriodPicker';
import { PriceEditorDialog } from './components/PriceEditorDialog';
import { RequestFilters } from './components/RequestFilters';
import type { RequestFilterOptions, RequestFilterValue } from './filters';
import { RequestsTable, type RequestsTableProps } from './components/RequestsTable';
import { formatUsd } from '@/utils/money';
import { attentionLevel, successRateLevel } from '@/utils/attention';
import { formatBucket, formatCompact, formatCount, formatPercent, successRate } from './format';
import { useUsage } from './hooks/useUsage';
import type { PeriodBucket, PeriodKind } from './periods';
import { unpricedModels, type UsageData } from './usageData';
import styles from './components/Usage.module.scss';

export interface UsageViewProps {
  period: PeriodKind;
  custom: CustomDates;
  bucket: PeriodBucket;
  maxDate?: string;
  onPeriodChange: (period: PeriodKind) => void;
  onCustomChange: (custom: CustomDates) => void;
  onEditPrices: () => void;
  loading: boolean;
  /** Set when every section failed to load. */
  error: string | null;
  health?: CollectorHealth | null;
  /** The custom From/To is empty or reversed: figures are hidden until it is fixed. */
  invalidRange?: boolean;
  data: UsageData;
  requests: Pick<
    RequestsTableProps,
    'rows' | 'loading' | 'error' | 'onRetry' | 'onSelect' | 'onLoadMore' | 'hasMore'
  >;
  filters: {
    value: RequestFilterValue;
    onChange: (value: RequestFilterValue) => void;
    options?: RequestFilterOptions;
  };
}

function Metric({
  label,
  value,
  hint,
  hintLevel,
}: {
  label: string;
  value: string;
  hint: string;
  hintLevel?: 'low' | 'critical';
}) {
  return (
    <div className={styles.metric}>
      <dt>{label}</dt>
      <dd>{value}</dd>
      <small data-attention={hintLevel}>{hint}</small>
    </div>
  );
}

/** The page body, free of data fetching so it renders statically in tests. */
export function UsageView(props: UsageViewProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const { data, bucket } = props;
  const { summary } = data;
  const absent = props.health?.available === false || props.invalidRange === true;
  const unpriced = unpricedModels(data);
  const failedAll = props.error !== null && !summary && !absent;

  return (
    <div className={styles.page}>
      <div className={styles.head}>
        <div>
          <h1>{t('top_nav.usage')}</h1>
          <p>{t('usage.subtitle')}</p>
        </div>
        <PeriodPicker
          period={props.period}
          custom={props.custom}
          max={props.maxDate}
          onPeriodChange={props.onPeriodChange}
          onCustomChange={props.onCustomChange}
        />
      </div>

      {props.health && <CollectorStateNotice health={props.health} />}

      {failedAll && <Notice tone="attention" urgent title={t('usage.load_error')} />}

      {!absent && !failedAll && (
        <>
          <Panel className={styles.metrics}>
            <dl className={styles.metricList} aria-label={t('usage.metrics_aria')}>
              <Metric
                label={t('usage.metric_cost')}
                value={formatUsd(summary?.cost, locale)}
                hint={t('usage.metric_cost_hint')}
              />
              <Metric
                label={t('usage.metric_requests')}
                value={summary ? formatCount(summary.requests, locale) : '—'}
                hintLevel={
                  summary ? attentionLevel(successRateLevel(successRate(summary))) : undefined
                }
                hint={
                  summary && summary.requests > 0
                    ? t('usage.metric_success', {
                        rate: formatPercent(successRate(summary), locale),
                      })
                    : t('usage.metric_requests_none')
                }
              />
              <Metric
                label={t('usage.metric_tokens')}
                value={
                  summary
                    ? formatCompact(summary.tokens.input + summary.tokens.output, locale)
                    : '—'
                }
                hint={
                  summary
                    ? t('usage.metric_tokens_hint', {
                        input: formatCompact(summary.tokens.input, locale),
                        output: formatCompact(summary.tokens.output, locale),
                      })
                    : ''
                }
              />
              <Metric
                label={t('usage.metric_savings')}
                value={formatUsd(summary?.cacheSavings, locale)}
                hint={t('usage.metric_savings_hint')}
              />
            </dl>
          </Panel>

          <section className={styles.section}>
            <h2>{t(bucket === 'hour' ? 'usage.cost_by_hour' : 'usage.cost_by_day')}</h2>
            <Panel className={styles.plot} aria-busy={props.loading || undefined}>
              {data.timeseries ? (
                <CostChart
                  data={data.timeseries}
                  locale={locale}
                  axisLabels
                  height={192}
                  familyLabel={familyLabel}
                  bucketLabel={(ts) => formatBucket(ts, bucket, locale)}
                  ariaLabel={(total) => t('usage.chart_aria', { total })}
                  emptyText={t('usage.chart_empty')}
                />
              ) : (
                <p className={styles.empty}>
                  {props.loading ? t('common.loading') : t('dashboard.no_data')}
                </p>
              )}
              <div className={styles.cacheNote}>
                <p>
                  {summary && summary.cacheSavings > 0 && (
                    <b>
                      {t('usage.cache_saved', {
                        amount: formatUsd(summary.cacheSavings, locale),
                      })}{' '}
                    </b>
                  )}
                  {t('usage.prices_apply_all')}
                </p>
                <button type="button" className={styles.linkButton} onClick={props.onEditPrices}>
                  {t('usage.edit_prices')}
                </button>
              </div>
            </Panel>
            {unpriced.length > 0 && (
              <p className={styles.quiet} role="status">
                {t('usage.unpriced', { count: unpriced.length })} ·{' '}
                <button type="button" className={styles.linkButton} onClick={props.onEditPrices}>
                  {t('usage.unpriced_edit')}
                </button>
              </p>
            )}
          </section>

          <section className={styles.section}>
            <div className={styles.titleRow}>
              <h2>{t('usage.breakdown_title')}</h2>
              <span className={styles.quiet}>{t('usage.breakdown_hint')}</span>
            </div>
            <Panel className={styles.breakdownPanel}>
              <Breakdowns account={data.account} model={data.model} client={data.client} />
            </Panel>
          </section>
        </>
      )}

      {!absent && (
        <section className={styles.section}>
          <h2>{t('usage.requests_title')}</h2>
          <RequestFilters {...props.filters} />
          <Panel className={styles.tablePanel}>
            <RequestsTable {...props.requests} />
          </Panel>
        </section>
      )}
    </div>
  );
}

export function UsagePage() {
  const usage = useUsage();
  const [pricesOpen, setPricesOpen] = useState(false);
  useHeaderRefresh(usage.refresh, usage.connected);

  const names = (rows: { key: string }[] | undefined) => rows?.map((r) => r.key) ?? [];
  const options: RequestFilterOptions = {
    clients: names(usage.data.client?.rows),
    accounts: (usage.data.account?.rows ?? []).flatMap((r) =>
      r.accountKey ? [{ value: r.accountKey, label: r.key }] : []
    ),
    models: names(usage.data.model?.rows),
  };

  return (
    <>
      <UsageView
        period={usage.period}
        custom={usage.custom}
        bucket={usage.bucket}
        maxDate={usage.maxDate}
        onPeriodChange={usage.setPeriod}
        onCustomChange={usage.setCustom}
        onEditPrices={() => setPricesOpen(true)}
        loading={usage.loading}
        error={usage.error}
        health={usage.health}
        invalidRange={usage.invalidRange}
        data={usage.data}
        requests={{
          rows: usage.rows as CollectorRequestRow[],
          loading: usage.rowsLoading,
          error: usage.rowsError,
          hasMore: usage.hasMore,
          onLoadMore: usage.loadMore,
          onRetry: usage.retryRows,
        }}
        filters={{ value: usage.filters, onChange: usage.setFilters, options }}
      />
      <PriceEditorDialog
        open={pricesOpen}
        suggest={unpricedModels(usage.data)}
        loadPrices={usage.loadPrices}
        onSave={usage.savePrices}
        onClose={() => setPricesOpen(false)}
      />
    </>
  );
}
