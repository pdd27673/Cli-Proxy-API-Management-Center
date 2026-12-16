import { Link } from 'react-router-dom';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { IconRefreshCw } from '@/components/ui/icons';
import { useHeaderRefresh } from '@/hooks/useHeaderRefresh';
import { ActivityPanel } from './components/ActivityPanel';
import { AntigravityLimits } from './components/AntigravityLimits';
import { AttentionNotice } from './components/AttentionNotice';
import { BypassThreadsNotice } from './components/BypassThreadsNotice';
import { BypassThreadsDialog } from './components/BypassThreadsDialog';
import { CollectorStateNotice } from './components/CollectorStateNotice';
import { FallbackChains } from './components/FallbackChains';
import { HeadlineMetrics } from './components/HeadlineMetrics';
import { useCollectorDashboard } from './hooks/useCollectorDashboard';
import styles from './DashboardPage.module.scss';

export function DashboardPage() {
  const { t } = useTranslation();
  const {
    health,
    today,
    week,
    chains,
    scheduler,
    timeseries,
    requests,
    threads,
    loading,
    connected,
    schedulerBusy,
    refreshingQuotas,
    toggleScheduler,
    refreshAllQuotas,
    loadFullThreads,
    refresh,
  } = useCollectorDashboard();
  useHeaderRefresh(refresh, connected);
  const [bypass, setBypass] = useState({ open: false, n: 0 });

  const absent = health?.available === false;
  const pending = loading && !health;

  return (
    <div className={styles.page}>
      {absent && <CollectorStateNotice health={health} />}
      {!absent && <AttentionNotice summary={today} chains={chains} />}
      {!absent && (
        <BypassThreadsNotice
          threads={threads}
          onReview={() => {
            void loadFullThreads();
            setBypass((b) => ({ open: true, n: b.n + 1 }));
          }}
        />
      )}
      {!absent && (
        <BypassThreadsDialog
          key={bypass.n}
          open={bypass.open}
          threads={threads}
          onClose={() => setBypass((b) => ({ ...b, open: false }))}
          onSwitched={async () => {
            await Promise.all([loadFullThreads(), refresh()]);
          }}
        />
      )}
      {health?.available && health.degraded && <CollectorStateNotice health={health} />}

      {!absent && <HeadlineMetrics today={today} week={week} />}

      {!absent && (
        <section className={styles.section}>
          <div className={styles.titleRow}>
            <h2 className={styles.title}>{t('dashboard.chains_title')}</h2>
            {chains && (
              <button
                type="button"
                className={styles.refreshBtn}
                disabled={refreshingQuotas}
                onClick={() => void refreshAllQuotas()}
                aria-label={t('dashboard.chains_refresh_aria')}
              >
                <IconRefreshCw size={12} className={refreshingQuotas ? styles.spin : undefined} />
                <span>
                  {refreshingQuotas
                    ? t('dashboard.antigravity_refreshing')
                    : t('dashboard.antigravity_refresh')}
                </span>
              </button>
            )}
          </div>
          {chains ? (
            <div className={styles.stack}>
              <FallbackChains
                chains={chains}
                scheduler={scheduler}
                schedulerBusy={schedulerBusy}
                onToggleScheduler={toggleScheduler}
              />
              <AntigravityLimits antigravity={chains.antigravity} />
            </div>
          ) : (
            !pending && <p className={styles.quiet}>{t('dashboard.no_data')}</p>
          )}
        </section>
      )}

      {!absent && (
        <section className={styles.section}>
          <div className={styles.titleRow}>
            <h2 className={styles.title}>{t('dashboard.activity_title')}</h2>
            <Link className={styles.textLink} to="/usage">
              {t('top_nav.usage')}
            </Link>
          </div>
          <ActivityPanel timeseries={timeseries} requests={requests} />
        </section>
      )}
    </div>
  );
}
