import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Notice } from '@/components/ui/Notice';
import type { CollectorCodexThreads } from '@/types/collector';
import styles from './Notices.module.scss';

/** P2: Codex threads that skip the proxy. Review only; the switch is a confirmed manual action. */
export function BypassThreadsNotice({
  threads,
  onReview,
}: {
  threads: CollectorCodexThreads | null;
  onReview?: () => void;
}) {
  const { t } = useTranslation();
  if (!threads || threads.total <= 0) return null;
  return (
    <Notice
      tone="warning"
      title={t('dashboard.notice_bypass', { count: threads.total })}
      action={
        onReview ? (
          <button type="button" className={styles.textLink} onClick={onReview}>
            {t('dashboard.notice_review')}
          </button>
        ) : (
          <Link className={styles.textLink} to="/usage">
            {t('dashboard.notice_review')}
          </Link>
        )
      }
    />
  );
}
