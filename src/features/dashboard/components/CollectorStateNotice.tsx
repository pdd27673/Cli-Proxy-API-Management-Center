import { useTranslation } from 'react-i18next';
import { Notice } from '@/components/ui/Notice';
import type { CollectorHealth } from '@/types/collector';
import { collectorPanelUrl } from '../format';
import styles from './Notices.module.scss';

interface CollectorStateNoticeProps {
  health: CollectorHealth | null;
}

/** Calm, non-alarming states for an absent or unauthenticated collector. */
export function CollectorStateNotice({ health }: CollectorStateNoticeProps) {
  const { t } = useTranslation();
  if (!health) return null;
  if (!health.available && health.keyMismatch) {
    return <Notice tone="warning" title={t('dashboard.collector_key_mismatch')} />;
  }
  if (!health.available) {
    return (
      <p className={styles.quiet} role="status">
        <a className={styles.textLink} href={collectorPanelUrl()}>
          {t('dashboard.collector_missing')}
        </a>
      </p>
    );
  }
  if (health.degraded) {
    return <Notice tone="warning" title={t('dashboard.collector_auth_failed')} />;
  }
  return null;
}
