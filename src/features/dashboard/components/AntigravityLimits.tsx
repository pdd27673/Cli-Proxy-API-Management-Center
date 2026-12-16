import { useTranslation } from 'react-i18next';
import { Panel } from '@/components/ui/Panel';
import { QuotaBar } from '@/components/ui/QuotaBar';
import { IconLock } from '@/components/ui/icons';
import type { CollectorChains, CollectorQuotaOut } from '@/types/collector';
import { formatAge, formatWhen, nowMs } from '../format';
import styles from './AntigravityLimits.module.scss';

const groupQuota = (quota: CollectorQuotaOut[]) => {
  const groups = new Map<string, CollectorQuotaOut[]>();
  for (const reading of quota) {
    const key = reading.group ?? '';
    groups.set(key, [...(groups.get(key) ?? []), reading]);
  }
  return [...groups.entries()];
};

/** Limits only: Antigravity is not routed and never auto-polled; refreshed only via the dashboard Refresh action. */
export function AntigravityLimits({
  antigravity,
  now,
}: {
  antigravity: CollectorChains['antigravity'];
  now?: number;
}) {
  const { t, i18n } = useTranslation();
  const groups = groupQuota(antigravity.quota);

  return (
    <Panel className={styles.row} aria-label={t('dashboard.antigravity_title')}>
      <div className={styles.head}>
        <h3 className={styles.title}>{t('dashboard.antigravity_title')}</h3>
        <span className={styles.meta}>
          <IconLock size={13} />
          {t('dashboard.antigravity_protected')}
        </span>
        <span className={styles.meta}>{t('dashboard.antigravity_not_routed')}</span>
        <span className={styles.meta}>
          {antigravity.observedAt
            ? t('dashboard.antigravity_reading', {
                age: formatAge(antigravity.observedAt, now ?? nowMs(), i18n.language),
              })
            : t('dashboard.antigravity_no_reading')}
        </span>
      </div>
      {groups.length > 0 && (
        <div className={styles.groups}>
          {groups.map(([group, readings]) => (
            <div key={group} className={styles.group}>
              {group && <span className={styles.groupName}>{group}</span>}
              {readings.map((reading) => (
                <QuotaBar
                  key={reading.window}
                  label={
                    reading.window.toLowerCase() === '5h'
                      ? t('dashboard.window_5h')
                      : t('dashboard.window_weekly')
                  }
                  left={reading.leftPercent}
                  resetsAt={
                    reading.resetsAt
                      ? t('dashboard.resets_at', {
                          time: formatWhen(reading.resetsAt, i18n.language),
                        })
                      : undefined
                  }
                />
              ))}
            </div>
          ))}
        </div>
      )}
    </Panel>
  );
}
