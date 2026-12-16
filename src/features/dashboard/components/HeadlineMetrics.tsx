import { useTranslation } from 'react-i18next';
import { Panel } from '@/components/ui/Panel';
import type { CollectorSummary } from '@/types/collector';
import { formatUsd } from '@/utils/money';
import styles from './HeadlineMetrics.module.scss';

interface HeadlineMetricsProps {
  today: CollectorSummary | null;
  week: CollectorSummary | null;
}

export function HeadlineMetrics({ today, week }: HeadlineMetricsProps) {
  const { t, i18n } = useTranslation();
  const avoidable = today ? today.avoidable.modelChoice + today.avoidable.routing : 0;
  const number = (value: number | undefined) => (value === undefined ? '—' : String(value));

  return (
    <Panel className={styles.metrics}>
      <dl className={styles.list} aria-label={t('dashboard.metrics_aria')}>
        <div className={styles.metric}>
          <dt>{t('dashboard.metric_today')}</dt>
          <dd>{formatUsd(today?.cost, i18n.language)}</dd>
          <small>
            {today && today.cacheSavings > 0
              ? t('dashboard.metric_cache_saved', {
                  amount: formatUsd(today.cacheSavings, i18n.language),
                })
              : t('dashboard.metric_api_prices')}
          </small>
        </div>
        <div className={styles.metric}>
          <dt>{t('dashboard.metric_week')}</dt>
          <dd>{formatUsd(week?.cost, i18n.language)}</dd>
          <small>{t('dashboard.metric_api_prices')}</small>
        </div>
        <div className={styles.metric}>
          <dt>{t('dashboard.metric_failed')}</dt>
          <dd data-attention={today && today.failed > 0 ? 'critical' : undefined}>
            {number(today?.failed)}
          </dd>
          <small data-attention={avoidable > 0 ? 'critical' : undefined}>
            {today
              ? avoidable > 0
                ? t('dashboard.metric_failed_split', {
                    total: avoidable,
                    modelChoice: today.avoidable.modelChoice,
                    routing: today.avoidable.routing,
                  })
                : t('dashboard.metric_failed_none')
              : ''}
          </small>
        </div>
        <div className={styles.metric}>
          <dt>{t('dashboard.metric_failovers')}</dt>
          <dd>{number(today?.failovers)}</dd>
          <small>{t('dashboard.metric_failovers_hint')}</small>
        </div>
      </dl>
    </Panel>
  );
}
