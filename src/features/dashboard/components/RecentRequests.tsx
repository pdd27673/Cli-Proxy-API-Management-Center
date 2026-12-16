import { useTranslation } from 'react-i18next';
import type { CollectorRequestRow } from '@/types/collector';
import { formatUsd } from '@/utils/money';
import { formatCount } from '@/features/usage/format';
import { formatWhenSeconds } from '@/utils/when';
import styles from './ActivityPanel.module.scss';

export function RecentRequests({ rows }: { rows: CollectorRequestRow[] }) {
  const { t, i18n } = useTranslation();
  if (rows.length === 0) return <p className={styles.empty}>{t('dashboard.no_data')}</p>;
  return (
    <div
      className={styles.scroll}
      tabIndex={0}
      role="region"
      aria-label={t('dashboard.recent_requests')}
    >
      <table className={styles.table}>
        <thead>
          <tr>
            <th scope="col">{t('dashboard.col_time')}</th>
            <th scope="col">{t('usage.col_client')}</th>
            <th scope="col">{t('dashboard.col_model')}</th>
            <th scope="col">{t('dashboard.col_account')}</th>
            <th scope="col" className={styles.num}>
              {t('dashboard.col_tokens')}
            </th>
            <th scope="col" className={styles.num}>
              {t('dashboard.col_cost')}
            </th>
            <th scope="col">{t('dashboard.col_status')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <td className={styles.time}>{formatWhenSeconds(row.ts, i18n.language)}</td>
              <td>{row.client}</td>
              <td>{row.model}</td>
              <td>{row.account}</td>
              <td className={`${styles.num} ${styles.tokens}`}>
                {formatCount(row.tokens.input + row.tokens.output, i18n.language)}
              </td>
              <td className={styles.num}>{formatUsd(row.cost, i18n.language)}</td>
              <td data-bad={row.status === 'failed' || undefined} className={styles.status}>
                {row.status === 'failed' ? t('dashboard.status_failed') : t('dashboard.status_ok')}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
