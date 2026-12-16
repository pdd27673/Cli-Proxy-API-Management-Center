import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Notice } from '@/components/ui/Notice';
import type { CollectorChains, CollectorSummary } from '@/types/collector';
import { familyLabel, formatWhen, lanesAllOut } from '../format';
import styles from './Notices.module.scss';

interface AttentionNoticeProps {
  summary: CollectorSummary | null;
  chains: CollectorChains | null;
}

/** Avoidable failures, and (P3-interim) when a lane is out, the earliest reset to wake it. */
export function AttentionNotice({ summary, chains }: AttentionNoticeProps) {
  const { t, i18n } = useTranslation();
  const avoidable = summary ? summary.avoidable.modelChoice + summary.avoidable.routing : 0;
  const outLanes = chains ? lanesAllOut(chains.families) : [];
  if (avoidable === 0 && outLanes.length === 0) return null;

  return (
    <div className={styles.stack}>
      {avoidable > 0 && summary && (
        <Notice
          tone="attention"
          title={
            <>
              <strong>{t('dashboard.notice_avoidable', { count: avoidable })}</strong>
              <span className={styles.detail}>
                {t('dashboard.notice_avoidable_split', {
                  modelChoice: summary.avoidable.modelChoice,
                  routing: summary.avoidable.routing,
                })}
              </span>
            </>
          }
          action={
            <Link className={styles.textLink} to="/logs">
              {t('dashboard.notice_view_failures')}
            </Link>
          }
        />
      )}
      {outLanes.map((lane) => (
        <Notice
          key={lane.family}
          tone="attention"
          title={
            lane.earliestReset
              ? t('dashboard.notice_back', {
                  family: familyLabel(lane.family),
                  time: formatWhen(lane.earliestReset.at, i18n.language),
                  account: lane.earliestReset.account,
                })
              : t('dashboard.notice_all_out', { family: familyLabel(lane.family) })
          }
        />
      ))}
    </div>
  );
}
