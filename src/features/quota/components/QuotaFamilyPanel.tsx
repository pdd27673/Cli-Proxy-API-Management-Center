/**
 * One family (Claude, GPT, Antigravity limits only) as a calm panel: a title row,
 * then each credential with its fallback position, tier and priority above its card.
 */

import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { IconLock } from '@/components/ui/icons';
import { StackedColumns, type StackedColumnsProps } from '@/components/ui/StackedColumns';
import { getQuotaCacheKey } from '@/utils/quota/identity';
import type { QuotaFamily, QuotaFamilyRow } from '../logic';
import styles from './QuotaFamilyPanel.module.scss';

type Props = {
  family: QuotaFamily;
  /** Layout props forwarded to StackedColumns so the layout switch keeps working. */
  grid: Pick<StackedColumnsProps, 'minColumnWidth' | 'gap'>;
  stacked: boolean;
  gridClassName?: string;
  renderCard: (row: QuotaFamilyRow, index: number) => ReactNode;
  isSettled: (row: QuotaFamilyRow) => boolean;
};

const FAMILY_NAME: Record<string, string> = { claude: 'Claude', gpt: 'GPT' };

export function QuotaFamilyPanel({
  family,
  grid,
  stacked,
  gridClassName,
  renderCard,
  isSettled,
}: Props) {
  const { t } = useTranslation();
  const limitsOnly = family.id === 'antigravity';
  const title = limitsOnly
    ? t('quota_management.antigravity_family')
    : (FAMILY_NAME[family.id] ?? family.id);

  return (
    <section className={styles.panel} aria-label={title}>
      <h2 className={styles.title}>
        {title}
        {limitsOnly && <IconLock size={14} className={styles.lock} aria-hidden="true" />}
      </h2>
      <StackedColumns
        stacked={stacked}
        className={gridClassName}
        {...grid}
        items={family.rows.map((row, index) => ({
          key: `${row.entry.type}:${getQuotaCacheKey(row.entry.file)}`,
          settled: isSettled(row),
          node: (
            <div className={styles.item}>
              <div className={styles.meta}>
                <span
                  className={styles.position}
                  aria-label={t('quota_management.position_label', { position: row.position })}
                >
                  {row.position}
                </span>
                {!limitsOnly && (
                  <>
                    <span className={styles.tier}>
                      {row.tierIndex === 0
                        ? t('routing.tier_primary')
                        : t('routing.tier_backup', { index: row.tierIndex })}
                    </span>
                    <span className={styles.priority}>
                      {t('routing.tier_priority', { priority: row.priority })}
                    </span>
                  </>
                )}
              </div>
              {renderCard(row, index)}
            </div>
          ),
        }))}
      />
    </section>
  );
}
