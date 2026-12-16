import { useTranslation } from 'react-i18next';
import { quotaLevel } from '@/utils/attention';
import styles from './QuotaBar.module.scss';

interface QuotaBarProps {
  /** Percent of quota remaining; null when unknown. */
  left: number | null;
  label: string;
  resetsAt?: string;
}

export function QuotaBar({ left, label, resetsAt }: QuotaBarProps) {
  const { t } = useTranslation();
  const known = left !== null && Number.isFinite(left);
  const percent = known ? Math.round(Math.min(100, Math.max(0, left))) : 0;
  const level = quotaLevel(known ? left : null);
  const critical = level === 'critical';
  const text = known ? t('common.quota_left', { percent }) : '—';

  return (
    <div
      className={styles.root}
      role="img"
      aria-label={known ? `${label}: ${text}` : t('common.quota_unknown', { label })}
    >
      <div className={styles.head}>
        <span className={styles.label}>{label}</span>
        <span
          className={[styles.value, critical ? styles.bad : ''].filter(Boolean).join(' ')}
          data-state={critical ? 'bad' : undefined}
        >
          {text}
        </span>
      </div>
      <span className={styles.track} aria-hidden="true" data-quota-level={level}>
        <span className={styles.fill} style={{ width: `${percent}%` }} />
      </span>
      {resetsAt && <span className={styles.reset}>{resetsAt}</span>}
    </div>
  );
}
