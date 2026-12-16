import { useTranslation } from 'react-i18next';
import { Panel } from '@/components/ui/Panel';
import type {
  CollectorCooldownReset,
  CollectorFailureClass,
  CollectorRequestRow,
  CollectorTrace,
} from '@/types/collector';
import { formatUsd } from '@/utils/money';
import { formatWhen } from '@/utils/when';
import styles from './Requests.module.scss';

/** Cooldown clears this close to the request (either side) are shown as relevant. */
const RESET_WINDOW_MS = 60 * 60 * 1000;

/** Auto-cleared cooldowns (P1) on accounts this trace touched, close in time to it. */
export const resetsForTrace = (
  trace: CollectorTrace,
  resets: CollectorCooldownReset[],
  requestTs: number
): CollectorCooldownReset[] => {
  const keys = new Set(
    trace.attempts.map((a) => a.accountKey).filter((k): k is string => k !== null)
  );
  if (keys.size === 0) return [];
  return resets.filter(
    (r) =>
      Math.abs(r.ts - requestTs) <= RESET_WINDOW_MS &&
      r.accountKey !== null &&
      keys.has(r.accountKey)
  );
};

const CLASS_KEY: Record<Exclude<CollectorFailureClass, 'ok'>, string> = {
  model_choice: 'model_choice',
  routing: 'routing',
  genuine: 'genuine',
  unknown: 'unknown',
};

export interface TraceDetailProps {
  row: CollectorRequestRow;
  trace: CollectorTrace | null;
  loading: boolean;
  error: string | null;
  resets: CollectorCooldownReset[];
  onRetry?: () => void;
  onBack?: () => void;
  /** Receives focus when a request is opened. */
  headingRef?: React.Ref<HTMLHeadingElement>;
}

const Fact = ({ label, value }: { label: string; value: string }) => (
  <div className={styles.fact}>
    <dt>{label}</dt>
    <dd>{value}</dd>
  </div>
);

/** One selected request: how it was routed, attempt by attempt, with the real error text. */
export function TraceDetail({
  row,
  trace,
  loading,
  error,
  resets,
  onRetry,
  onBack,
  headingRef,
}: TraceDetailProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const num = (n: number) => new Intl.NumberFormat(locale).format(n);
  const ms = (n: number | null) => (n === null ? '—' : `${num(n)} ms`);

  const cls = trace?.class ?? row.class;
  const failed = row.status === 'failed';
  const attempts = trace?.attempts ?? [];
  const totals = attempts.reduce(
    (sum, a) => ({
      input: sum.input + a.inputTokens,
      output: sum.output + a.outputTokens,
      cached: sum.cached + (a.cacheReadTokens || a.cachedTokens),
      reasoning: sum.reasoning + a.reasoningTokens,
    }),
    { input: 0, output: 0, cached: 0, reasoning: 0 }
  );
  const rejection = trace?.rejection;
  const shownResets = trace ? resetsForTrace(trace, resets, row.ts) : [];

  const resetGroups = new Map<string, { ts: number; account: string; models: string[] }>();
  for (const r of shownResets) {
    const key = `${r.ts}|${r.accountKey}`;
    const group = resetGroups.get(key) ?? { ts: r.ts, account: r.account, models: [] };
    if (r.modelKey) group.models.push(r.modelKey);
    resetGroups.set(key, group);
  }

  return (
    <Panel className={styles.detail} aria-busy={loading || undefined}>
      <div className={styles.detailHead}>
        {onBack && (
          <button type="button" className={styles.back} onClick={onBack}>
            {t('logs.req_detail_back')}
          </button>
        )}
        <h3 ref={headingRef} tabIndex={-1}>
          {row.model}
        </h3>
        <p className={styles.sub}>
          {formatWhen(row.ts, locale)} · {row.client} · {row.account}
        </p>
        <p className={styles.statusLine} data-bad={failed || undefined}>
          {failed ? t('logs.req_status_failed') : t('logs.req_status_ok')}
          {cls !== 'ok' && (
            <>
              {' · '}
              <span className={styles.classLabel}>
                {t('logs.req_class_label')}: {t(`logs.req_class_${CLASS_KEY[cls]}`)}
              </span>
            </>
          )}
        </p>
        {failed && cls !== 'ok' && (
          <p className={styles.hint}>{t(`logs.req_hint_${CLASS_KEY[cls]}`)}</p>
        )}
      </div>

      {loading && !trace && (
        <p className={styles.state} role="status">
          {t('common.loading')}
        </p>
      )}

      {error && !trace && (
        <p className={styles.state} role="alert">
          {t('logs.req_detail_error')}{' '}
          {onRetry && (
            <button type="button" className={styles.linkButton} onClick={onRetry}>
              {t('logs.req_detail_retry')}
            </button>
          )}
        </p>
      )}

      {trace && (
        <>
          <section className={styles.block}>
            <h4>{t('logs.req_attempts_title')}</h4>
            {attempts.length === 0 ? (
              <p className={styles.noAttempt}>
                <b>{t('logs.req_no_attempt')}</b>
                {rejection?.code && (
                  <>
                    {' · '}
                    <code>{t('logs.req_no_attempt_code', { code: rejection.code })}</code>
                  </>
                )}
              </p>
            ) : (
              <ol className={styles.attempts}>
                {attempts.map((a, i) => (
                  <li key={a.executionId || i} data-bad={a.failed ? true : undefined}>
                    <div className={styles.attemptLine}>
                      <span className={styles.account}>{a.account || a.provider || '—'}</span>
                      <span>
                        {a.failed
                          ? a.failStatus !== null
                            ? t('logs.req_attempt_http', { status: a.failStatus })
                            : t('logs.req_attempt_failed')
                          : t('logs.req_attempt_ok')}
                      </span>
                      <span>{ms(a.latencyMs)}</span>
                    </div>
                    {a.failed && a.failBody && <pre className={styles.errorText}>{a.failBody}</pre>}
                  </li>
                ))}
              </ol>
            )}
            {trace.skippedForCoverage.length > 0 && (
              <p className={styles.skipped}>
                {t('logs.req_skipped_coverage', { accounts: trace.skippedForCoverage.join(', ') })}
              </p>
            )}
          </section>

          {(rejection?.message || (attempts.length === 0 && row.error)) && (
            <section className={styles.block}>
              <h4>{t('logs.req_error_title')}</h4>
              <pre className={styles.errorText}>{rejection?.message ?? row.error}</pre>
            </section>
          )}

          <section className={styles.block}>
            <h4>{t('logs.req_tokens_title')}</h4>
            <dl className={styles.facts}>
              <Fact label={t('logs.req_tok_input')} value={num(totals.input)} />
              <Fact label={t('logs.req_tok_output')} value={num(totals.output)} />
              <Fact label={t('logs.req_tok_cached')} value={num(totals.cached)} />
              <Fact label={t('logs.req_tok_reasoning')} value={num(totals.reasoning)} />
              <Fact label={t('logs.req_latency')} value={ms(row.latencyMs)} />
              <Fact label={t('dashboard.col_cost')} value={formatUsd(row.cost, locale)} />
            </dl>
          </section>

          {resetGroups.size > 0 && (
            <section className={styles.block}>
              <h4>{t('logs.req_resets_title')}</h4>
              <p className={styles.hint}>{t('logs.req_resets_hint')}</p>
              <ul className={styles.resets}>
                {[...resetGroups.values()].map((g) => (
                  <li key={`${g.ts}-${g.account}-${g.models.join()}`}>
                    <span className={styles.account}>{g.account}</span> · {formatWhen(g.ts, locale)}{' '}
                    ·{' '}
                    {g.models.length > 0
                      ? t('logs.req_reset_models', { models: g.models.join(', ') })
                      : t('logs.req_reset_all_models')}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </Panel>
  );
}
