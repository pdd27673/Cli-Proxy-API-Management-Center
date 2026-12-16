import { useTranslation } from 'react-i18next';
import type { CollectorRequestRow } from '@/types/collector';
import { formatWhenSeconds, nowMs } from '@/utils/when';
import { formatUsd } from '@/utils/money';
import { formatCount } from '../format';
import styles from './Usage.module.scss';

export interface RequestsTableProps {
  rows: CollectorRequestRow[];
  loading: boolean;
  /** A message when the load failed; the table then offers `onRetry`. */
  error: string | null;
  /** When set, the time cell becomes a button that selects the row. */
  onSelect?: (row: CollectorRequestRow) => void;
  /** Currently selected row id, for `aria-current`. */
  selectedId?: string | null;
  onRetry?: () => void;
  hasMore?: boolean;
  onLoadMore?: () => void;
  /** Overrides the default empty message. */
  emptyText?: string;
}

/** Reusable request list (Usage and Logs pages). Costs of unpriced models render as a dash. */
export function RequestsTable({
  rows,
  loading,
  error,
  onSelect,
  selectedId,
  onRetry,
  hasMore = false,
  onLoadMore,
  emptyText,
}: RequestsTableProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;

  if (error && rows.length === 0) {
    return (
      <div className={styles.tableState} role="alert">
        <span>{t('usage.requests_error')}</span>
        {onRetry && (
          <button type="button" className={styles.linkButton} onClick={onRetry}>
            {t('usage.retry')}
          </button>
        )}
      </div>
    );
  }
  if (rows.length === 0) {
    return (
      <p className={styles.tableState} role="status">
        {loading ? t('common.loading') : (emptyText ?? t('usage.requests_empty'))}
      </p>
    );
  }

  const now = nowMs();
  const showCached = rows.some((row) => typeof row.tokens.cached === 'number');
  return (
    <div>
      <div
        className={styles.scroll}
        tabIndex={0}
        role="region"
        aria-label={t('usage.requests_title')}
        aria-busy={loading || undefined}
      >
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">{t('dashboard.col_time')}</th>
              <th scope="col">{t('usage.col_client')}</th>
              <th scope="col">{t('dashboard.col_model')}</th>
              <th scope="col">{t('dashboard.col_account')}</th>
              <th scope="col" className={styles.num}>
                {t('usage.col_input')}
              </th>
              {showCached && (
                <th scope="col" className={styles.num}>
                  {t('usage.col_cached')}
                </th>
              )}
              <th scope="col" className={styles.num}>
                {t('usage.col_output')}
              </th>
              <th scope="col">{t('dashboard.col_status')}</th>
              <th scope="col" className={styles.num}>
                {t('dashboard.col_cost')}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const when = formatWhenSeconds(row.ts, locale, now);
              return (
                <tr key={row.id} data-selected={row.id === selectedId || undefined}>
                  <td className={styles.time}>
                    {onSelect ? (
                      <button
                        type="button"
                        className={styles.rowButton}
                        aria-current={row.id === selectedId ? 'true' : undefined}
                        onClick={() => onSelect(row)}
                      >
                        {when}
                      </button>
                    ) : (
                      when
                    )}
                  </td>
                  <td>{row.client}</td>
                  <td>{row.model}</td>
                  <td>{row.account}</td>
                  <td className={styles.num}>{formatCount(row.tokens.input, locale)}</td>
                  {showCached && (
                    <td className={styles.num}>
                      {typeof row.tokens.cached === 'number'
                        ? formatCount(row.tokens.cached, locale)
                        : '—'}
                    </td>
                  )}
                  <td className={styles.num}>{formatCount(row.tokens.output, locale)}</td>
                  <td data-bad={row.status === 'failed' || undefined} className={styles.status}>
                    {row.status === 'failed'
                      ? t('dashboard.status_failed')
                      : t('dashboard.status_ok')}
                  </td>
                  <td className={styles.num}>{formatUsd(row.cost, locale)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {error && (
        <p className={styles.tableState} role="alert">
          {t('usage.requests_error')}
          {onRetry && (
            <button type="button" className={styles.linkButton} onClick={onRetry}>
              {t('usage.retry')}
            </button>
          )}
        </p>
      )}
      {hasMore && onLoadMore && (
        <div className={styles.more}>
          <button
            type="button"
            className={styles.linkButton}
            disabled={loading}
            onClick={onLoadMore}
          >
            {t('usage.load_more')}
          </button>
        </div>
      )}
    </div>
  );
}
