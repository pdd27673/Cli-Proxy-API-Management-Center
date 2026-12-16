import { useEffect, useReducer, useRef, type Dispatch } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { collectorApi } from '@/services/api/collector';
import type { CollectorCodexThreads } from '@/types/collector';
import { formatWhen } from '@/utils/when';
import {
  canConfirm,
  confirmSwitch,
  initialSwitchState,
  switchReducer,
  type SwitchAction,
  type SwitchState,
} from './bypassSwitch';
import styles from './BypassThreadsDialog.module.scss';

interface BodyProps {
  threads: CollectorCodexThreads;
  state: SwitchState;
  locale: string;
  dispatch: Dispatch<SwitchAction>;
}

export function BypassThreadsBody({ threads, state, locale, dispatch }: BodyProps) {
  const { t } = useTranslation();
  const allRef = useRef<HTMLInputElement | null>(null);
  const resultRef = useRef<HTMLDivElement | null>(null);
  const ids = threads.threads.map((th) => th.id);
  const count = ids.filter((id) => state.selected.has(id)).length;
  const all = ids.length > 0 && count === ids.length;
  const some = count > 0 && !all;
  const busy = state.phase === 'submitting';

  useEffect(() => {
    if (allRef.current) allRef.current.indeterminate = some;
  });

  useEffect(() => {
    if (state.phase === 'done' || state.phase === 'error') resultRef.current?.focus();
  }, [state.phase]);

  const providers = Object.entries(threads.byProvider);

  return (
    <div className={styles.body}>
      <p className={styles.note}>{t('dashboard.bypass_intro')}</p>
      <p className={styles.note}>{t('dashboard.bypass_confirm_note')}</p>

      {state.phase === 'done' && state.result && (
        <div ref={resultRef} className={styles.success} role="status" tabIndex={-1}>
          <div>
            {t('dashboard.bypass_changed')}: <strong>{state.result.changed}</strong>
          </div>
          {state.requested > 0 && state.result.changed !== state.requested && (
            <div>
              {t('dashboard.bypass_partial', {
                changed: state.result.changed,
                count: state.requested,
              })}
            </div>
          )}
          <div>
            {t('dashboard.bypass_backup')}:{' '}
            <code className={styles.path}>{state.result.backup}</code>
          </div>
        </div>
      )}
      {state.phase === 'error' && (
        <div ref={resultRef} className={styles.error} role="alert" tabIndex={-1}>
          <strong>{t('dashboard.bypass_failed')}</strong> {state.error}
        </div>
      )}

      {providers.length > 0 && (
        <ul className={styles.providers} aria-label={t('dashboard.bypass_providers')}>
          {providers.map(([provider, n]) => (
            <li key={provider} className={styles.chip}>
              <span>{provider}</span> <span className={styles.chipCount}>{n}</span>
            </li>
          ))}
        </ul>
      )}

      {ids.length === 0 ? (
        <p className={styles.empty}>{t('dashboard.bypass_empty')}</p>
      ) : (
        <>
          <label className={styles.selectAll}>
            <input
              ref={allRef}
              type="checkbox"
              checked={all}
              disabled={busy}
              onChange={(e) =>
                dispatch(e.target.checked ? { type: 'selectAll', ids } : { type: 'clear' })
              }
            />
            <span>{t('dashboard.bypass_select_all', { count: ids.length })}</span>
            <span className={styles.selected}>{t('dashboard.bypass_selected', { count })}</span>
          </label>
          <ul className={styles.list}>
            {threads.threads.map((th) => {
              const title = th.title.trim() || t('dashboard.bypass_untitled');
              return (
                <li key={th.id}>
                  <label className={styles.row}>
                    <input
                      type="checkbox"
                      checked={state.selected.has(th.id)}
                      disabled={busy}
                      onChange={() => dispatch({ type: 'toggle', id: th.id })}
                      aria-label={t('dashboard.bypass_select_thread', { title })}
                    />
                    <span className={styles.text}>
                      <span className={styles.title} title={title}>
                        {title}
                      </span>
                      <span className={styles.meta}>
                        <span className={styles.cwd} title={th.cwd}>
                          {th.cwd}
                        </span>
                        <span>{th.modelProvider}</span>
                        <span>{formatWhen(th.updatedAt * 1000, locale)}</span>
                      </span>
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}

interface FooterProps {
  state: SwitchState;
  onCancel: () => void;
  onConfirm: () => void;
}

export function BypassThreadsFooter({ state, onCancel, onConfirm }: FooterProps) {
  const { t } = useTranslation();
  if (state.phase === 'done') {
    return (
      <Button variant="secondary" onClick={onCancel}>
        {t('common.close')}
      </Button>
    );
  }
  return (
    <>
      <Button variant="secondary" onClick={onCancel} disabled={state.phase === 'submitting'}>
        {t('common.cancel')}
      </Button>
      <Button
        onClick={onConfirm}
        disabled={!canConfirm(state)}
        loading={state.phase === 'submitting'}
      >
        {t('dashboard.bypass_switch', { count: state.selected.size })}
      </Button>
    </>
  );
}

interface DialogProps {
  open: boolean;
  threads: CollectorCodexThreads | null;
  onClose: () => void;
  /** Re-fetches the threads so the dashboard notice count updates. */
  onSwitched: () => Promise<unknown> | void;
}

/** Mount with a fresh `key` per opening so selection and results start clean. */
export function BypassThreadsDialog({ open, threads, onClose, onSwitched }: DialogProps) {
  const { t, i18n } = useTranslation();
  const [state, dispatch] = useReducer(switchReducer, initialSwitchState);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  // Selection only counts threads still present after a refresh.
  const present = new Set(threads?.threads.map((th) => th.id));
  const effective: SwitchState = {
    ...state,
    selected: new Set([...state.selected].filter((id) => present.has(id))),
  };

  const confirm = () =>
    confirmSwitch({
      api: collectorApi,
      selected: effective.selected,
      refresh: onSwitched,
      dispatch,
      isCurrent: () => live.current,
    });

  const view = threads ?? { total: 0, byProvider: {}, threads: [] };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('dashboard.bypass_title')}
      width={640}
      closeDisabled={state.phase === 'submitting'}
      footer={
        <BypassThreadsFooter
          state={effective}
          onCancel={onClose}
          onConfirm={() => void confirm()}
        />
      }
    >
      <BypassThreadsBody
        threads={view}
        state={effective}
        locale={i18n.language}
        dispatch={dispatch}
      />
    </Modal>
  );
}
