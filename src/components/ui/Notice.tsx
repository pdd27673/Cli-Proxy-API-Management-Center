import type { ReactNode } from 'react';
import styles from './Notice.module.scss';

interface NoticeProps {
  /** attention: something failed (red accent); warning: degraded but working (amber accent). */
  tone: 'attention' | 'warning';
  title: ReactNode;
  action?: ReactNode;
  /** Announce assertively (role="alert") instead of politely (role="status"). */
  urgent?: boolean;
}

export function Notice({ tone, title, action, urgent = false }: NoticeProps) {
  return (
    <div
      className={`${styles.notice} ${styles[tone]}`}
      data-tone={tone}
      role={urgent ? 'alert' : 'status'}
    >
      <div className={styles.title}>{title}</div>
      {action && <div className={styles.action}>{action}</div>}
    </div>
  );
}
