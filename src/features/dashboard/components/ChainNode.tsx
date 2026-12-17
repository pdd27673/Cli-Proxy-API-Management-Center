import { useTranslation } from 'react-i18next';
import { Panel } from '@/components/ui/Panel';
import { quotaLevel } from '@/utils/attention';
import type { CollectorChainNode, CollectorQuotaOut } from '@/types/collector';
import { formatWhen } from '../format';
import styles from './FallbackChains.module.scss';

const findWindow = (quota: CollectorQuotaOut[], window: string) =>
  quota.find((q) => q.window.toLowerCase() === window);

/** One "5h [bar] 92% left" reading with its visible reset time below the bar. */
function Reading({
  label,
  left,
  resetsAt,
}: {
  label: string;
  left: number | null;
  resetsAt?: string;
}) {
  const { t } = useTranslation();
  const known = left !== null && Number.isFinite(left);
  const percent = known ? Math.round(Math.min(100, Math.max(0, left))) : 0;
  const level = quotaLevel(known ? left : null);
  const text = known ? t('common.quota_left', { percent }) : '—';
  const aria = known
    ? resetsAt
      ? `${label}: ${text}, ${resetsAt}`
      : `${label}: ${text}`
    : t('common.quota_unknown', { label });
  return (
    <div className={styles.reading} role="img" title={resetsAt} aria-label={aria}>
      <span className={styles.window}>{label}</span>
      <span className={styles.track} aria-hidden="true" data-quota-level={level}>
        <span className={styles.fill} style={{ width: `${percent}%` }} />
      </span>
      <span className={styles.value} data-bad={level === 'critical' || undefined}>
        {text}
      </span>
      {resetsAt && <span className={styles.reset}>{resetsAt}</span>}
    </div>
  );
}

export function ChainNode({ node }: { node: CollectorChainNode }) {
  const { t, i18n } = useTranslation();
  const serving = node.state === 'serving';
  const out = node.state === 'out';
  const stateText = out
    ? node.outUntil
      ? t('dashboard.state_out_until', { time: formatWhen(node.outUntil, i18n.language) })
      : t('dashboard.state_out')
    : t(`dashboard.state_${node.state}`);

  const body = (
    <>
      <div className={styles.nodeHead}>
        <span className={styles.nodeName}>{node.label}</span>
        <span
          className={styles.state}
          data-serving={serving || undefined}
          data-bad={out || undefined}
        >
          {stateText}
        </span>
      </div>
      {(['5h', 'weekly'] as const).map((window) => {
        const reading = findWindow(node.quota, window);
        if (!reading && node.quota.length === 0) return null;
        return (
          <Reading
            key={window}
            label={window === '5h' ? t('dashboard.window_5h') : t('dashboard.window_weekly')}
            left={reading?.leftPercent ?? null}
            resetsAt={
              reading?.resetsAt
                ? t('dashboard.resets_at', { time: formatWhen(reading.resetsAt, i18n.language) })
                : undefined
            }
          />
        );
      })}
    </>
  );

  return (
    <li className={styles.node} data-state={node.state}>
      {serving ? (
        <Panel inset className={styles.nodeInset}>
          {body}
        </Panel>
      ) : (
        <div className={styles.nodePlain}>{body}</div>
      )}
    </li>
  );
}
