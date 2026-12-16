import { Fragment } from 'react';
import { useTranslation } from 'react-i18next';
import { Panel } from '@/components/ui/Panel';
import type {
  CollectorChains,
  CollectorLane,
  CollectorScheduledProvider,
  CollectorSchedulerReason,
  CollectorSchedulerStatus,
} from '@/types/collector';
import { familyLabel } from '../format';
import { ChainNode } from './ChainNode';
import { FamilyIcon } from './FamilyIcon';
import styles from './FallbackChains.module.scss';

const providerForFamily = (family: CollectorLane['family']): CollectorScheduledProvider =>
  family === 'claude' ? 'claude' : 'codex';

const REASON_KEYS: Record<CollectorSchedulerReason, string> = {
  earliest_reset: 'dashboard.auto_reason_earliest_reset',
  finish_active_window: 'dashboard.auto_reason_finish_active',
  low_quota_preswitch: 'dashboard.auto_reason_low_quota',
  weekly_guard: 'dashboard.auto_reason_weekly_guard',
  weekly_balance: 'dashboard.auto_reason_weekly_balance',
  failover_out: 'dashboard.auto_reason_failover_out',
  weekly_guarded_fallback: 'dashboard.auto_reason_weekly_guard',
  low_quota_fallback: 'dashboard.auto_reason_low_quota',
  ready: 'dashboard.auto_reason_ready',
  all_out: 'dashboard.auto_reason_all_out',
  stale_quota: 'dashboard.auto_reason_waiting',
  single_account: 'dashboard.auto_reason_single',
  disabled: 'dashboard.auto_reason_off',
};

const ArrowGlyph = () => (
  <svg
    width="18"
    height="18"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.65"
    strokeLinecap="round"
    strokeLinejoin="round"
    focusable="false"
  >
    <path d="M3 12h17m-6-6 6 6-6 6" />
  </svg>
);

interface LaneProps {
  lane: CollectorLane;
  scheduler?: CollectorSchedulerStatus | null;
  busy?: boolean;
  onToggleScheduler?: (provider: CollectorScheduledProvider, enabled: boolean) => void;
}

function Lane({ lane, scheduler, busy, onToggleScheduler }: LaneProps) {
  const { t } = useTranslation();
  const family = familyLabel(lane.family);
  const warning = lane.warning && lane.warning.accountsLeft <= 1 ? lane.warning : null;
  const provider = providerForFamily(lane.family);
  const decision = scheduler?.decisions?.[provider];
  const enabled = scheduler?.config?.enabled?.[provider] ?? false;
  const lowPct = Math.round((scheduler?.config?.lowQuotaThreshold ?? 0.03) * 100);
  const weeklyPct = Math.round((scheduler?.config?.weeklyGuardThreshold ?? 0.1) * 100);
  const reasonText = decision ? t(REASON_KEYS[decision.reason] ?? 'dashboard.auto_reason_ready') : '';

  return (
    <section className={styles.lane} aria-label={t('dashboard.lane_aria', { family })}>
      <header className={styles.laneHead}>
        <h3 className={styles.family}>
          <FamilyIcon family={lane.family} />
          {family}
        </h3>
        <code className={styles.model}>{lane.model}</code>
        {scheduler && (
          <button
            type="button"
            className={styles.autoToggle}
            data-active={enabled || undefined}
            aria-pressed={enabled}
            aria-label={t('dashboard.auto_toggle_aria', {
              family,
              state: enabled ? t('dashboard.auto_on') : t('dashboard.auto_off'),
            })}
            disabled={busy || !onToggleScheduler}
            title={
              enabled
                ? t('dashboard.auto_tooltip_on', {
                    reason: reasonText,
                    low: lowPct,
                    weekly: weeklyPct,
                  })
                : t('dashboard.auto_tooltip_off')
            }
            onClick={() => onToggleScheduler?.(provider, !enabled)}
          >
            <span className={styles.autoDot} aria-hidden="true" />
            <span>{enabled ? t('dashboard.auto_on') : t('dashboard.auto_off')}</span>
          </button>
        )}
      </header>
      <ol className={styles.nodes}>
        {lane.nodes.map((node) => (
          <Fragment key={`${node.label}-${node.priority}`}>
            <ChainNode node={node} />
            <li className={styles.arrow} aria-hidden="true">
              <ArrowGlyph />
            </li>
          </Fragment>
        ))}
        <li className={styles.end}>{t('dashboard.chain_end', { status: lane.endsWith })}</li>
      </ol>
      {warning && (
        <p className={styles.note} data-warning>
          {warning.accountsLeft === 0
            ? t('dashboard.warning_none', { family })
            : warning.minutesAtPace !== null
              ? t('dashboard.warning_pace', {
                  family,
                  minutes: Math.max(1, Math.round(warning.minutesAtPace)),
                })
              : t('dashboard.warning_single', { family })}
        </p>
      )}
      {lane.narrower.map((entry) => (
        <p key={entry.model} className={styles.note}>
          {t('dashboard.narrower_line', {
            model: entry.model,
            accounts: entry.accounts.join(', '),
          })}
        </p>
      ))}
    </section>
  );
}

export interface FallbackChainsProps {
  chains: CollectorChains;
  scheduler?: CollectorSchedulerStatus | null;
  schedulerBusy?: Partial<Record<CollectorScheduledProvider, boolean>>;
  onToggleScheduler?: (provider: CollectorScheduledProvider, enabled: boolean) => void;
}

export function FallbackChains({
  chains,
  scheduler,
  schedulerBusy,
  onToggleScheduler,
}: FallbackChainsProps) {
  const { t } = useTranslation();
  return (
    <Panel className={styles.chains}>
      {chains.families.map((lane) => (
        <Lane
          key={lane.family}
          lane={lane}
          scheduler={scheduler}
          busy={schedulerBusy?.[providerForFamily(lane.family)]}
          onToggleScheduler={onToggleScheduler}
        />
      ))}
      <p className={styles.footnote}>{t('dashboard.chain_footnote')}</p>
    </Panel>
  );
}
