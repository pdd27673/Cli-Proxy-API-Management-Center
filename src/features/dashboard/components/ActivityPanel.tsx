import { useTranslation } from 'react-i18next';
import { Panel } from '@/components/ui/Panel';
import type { CollectorRequestsPage, CollectorTimeseries } from '@/types/collector';
import { CostChart } from '@/components/charts/CostChart';
import { familyLabel, formatClock } from '../format';
import { RecentRequests } from './RecentRequests';
import styles from './ActivityPanel.module.scss';

interface ActivityPanelProps {
  timeseries: CollectorTimeseries | null;
  requests: CollectorRequestsPage | null;
}

export function ActivityPanel({ timeseries, requests }: ActivityPanelProps) {
  const { t, i18n } = useTranslation();
  return (
    <div className={styles.activity}>
      <div className={styles.column}>
        <h3 className={styles.heading}>
          {t('dashboard.cost_by_hour')} <span>· {t('dashboard.today')}</span>
        </h3>
        <Panel className={styles.plot}>
          {timeseries ? (
            <CostChart
              data={timeseries}
              height={250}
              locale={i18n.language}
              familyLabel={familyLabel}
              bucketLabel={formatClock}
              ariaLabel={(total) => t('dashboard.chart_aria', { total })}
              emptyText={t('dashboard.no_data')}
            />
          ) : (
            <p className={styles.empty}>{t('dashboard.no_data')}</p>
          )}
        </Panel>
      </div>
      <div className={styles.column}>
        <h3 className={styles.heading}>{t('dashboard.recent_requests')}</h3>
        <Panel className={styles.recent}>
          <RecentRequests rows={requests?.rows ?? []} />
        </Panel>
      </div>
    </div>
  );
}
