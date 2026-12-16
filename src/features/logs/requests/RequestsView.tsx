import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Panel } from '@/components/ui/Panel';
import { CollectorStateNotice } from '@/features/dashboard/components/CollectorStateNotice';
import { RequestFilters } from '@/features/usage/components/RequestFilters';
import { RequestsTable, type RequestsTableProps } from '@/features/usage/components/RequestsTable';
import type { RequestFilterOptions, RequestFilterValue } from '@/features/usage/filters';
import type { CollectorHealth } from '@/types/collector';
import { TraceDetail, type TraceDetailProps } from './TraceDetail';
import styles from './Requests.module.scss';

export interface RequestsViewProps extends Pick<
  RequestsTableProps,
  'rows' | 'loading' | 'error' | 'onRetry' | 'onLoadMore' | 'hasMore' | 'onSelect'
> {
  health: CollectorHealth | null;
  filters: {
    value: RequestFilterValue;
    onChange: (value: RequestFilterValue) => void;
    options?: RequestFilterOptions;
  };
  selectedId: string | null;
  /** Null when nothing is selected. */
  detail: Omit<TraceDetailProps, 'headingRef'> | null;
}

/** Requests tab body: filters and list beside the selected request's trace. */
export function RequestsView({ health, filters, selectedId, detail, ...table }: RequestsViewProps) {
  const { t } = useTranslation();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(false);
  const absent = health?.available === false;
  const open = selectedId !== null && detail !== null;

  // Opening a request moves focus to its heading; closing returns it to the list.
  useEffect(() => {
    if (open) headingRef.current?.focus();
    else if (wasOpen.current) listRef.current?.focus();
    wasOpen.current = open;
  }, [open, selectedId]);

  return (
    <div className={styles.view}>
      <p className={styles.subtitle}>{t('logs.req_requests_subtitle')}</p>
      <CollectorStateNotice health={health} />
      {!absent && (
        <>
          <RequestFilters {...filters} />
          <div className={styles.grid} data-detail-open={open || undefined}>
            <div className={styles.list} ref={listRef} tabIndex={-1}>
              <Panel className={styles.tablePanel}>
                <RequestsTable {...table} selectedId={selectedId} />
              </Panel>
            </div>
            <div className={styles.detailPane} aria-live="polite">
              {detail ? (
                <TraceDetail {...detail} headingRef={headingRef} />
              ) : (
                <Panel className={styles.detailEmpty}>
                  <h3>{t('logs.req_detail_title')}</h3>
                  <p>{t('logs.req_detail_empty')}</p>
                </Panel>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
