import { useTranslation } from 'react-i18next';
import type { CollectorBreakdown } from '@/types/collector';
import { formatUsd } from '@/utils/money';
import styles from './Usage.module.scss';

interface BreakdownsProps {
  account: CollectorBreakdown | null;
  model: CollectorBreakdown | null;
  client: CollectorBreakdown | null;
}

function Group({ title, data }: { title: string; data: CollectorBreakdown | null }) {
  const { t, i18n } = useTranslation();
  const rows = data?.rows ?? [];
  const max = Math.max(...rows.map((r) => r.cost ?? 0), 0);
  return (
    <div>
      <h3>{title}</h3>
      {rows.length === 0 ? (
        <p className={styles.quiet}>{data ? t('usage.group_empty') : t('dashboard.no_data')}</p>
      ) : (
        <ul className={styles.shares}>
          {rows.map((row) => {
            const width = max > 0 && row.cost !== null ? (row.cost / max) * 100 : 0;
            return (
              <li key={row.key} className={styles.share}>
                <span className={styles.shareName} title={row.key}>
                  {row.key}
                </span>
                <span className={styles.track} aria-hidden="true">
                  <i style={{ width: `${width}%` }} />
                </span>
                <span className={styles.shareFigures}>
                  <b>{formatUsd(row.cost, i18n.language)}</b>
                  <small>{t('usage.requests_count', { count: row.requests })}</small>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** Cost and request counts by account, model and client. */
export function Breakdowns({ account, model, client }: BreakdownsProps) {
  const { t } = useTranslation();
  return (
    <div className={styles.breakdowns}>
      <Group title={t('usage.by_account')} data={account} />
      <Group title={t('usage.by_model')} data={model} />
      <Group title={t('usage.by_client')} data={client} />
    </div>
  );
}
