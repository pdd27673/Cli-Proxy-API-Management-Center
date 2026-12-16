import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Modal } from '@/components/ui/Modal';
import type { CollectorPrice } from '@/types/collector';
import {
  validateDraft,
  parseRate,
  RATE_FIELDS,
  toDraft,
  type DraftRow,
  type RateField,
} from '../priceDraft';
import styles from './Usage.module.scss';

const FIELD_LABEL: Record<RateField, string> = {
  input: 'usage.prices_input',
  cachedInput: 'usage.prices_cached',
  cacheWrite: 'usage.prices_cache_write',
  output: 'usage.prices_output',
};

interface PriceEditorFormProps {
  prices: CollectorPrice[];
  /** Models seen without a price; offered as one-tap additions. */
  suggest: string[];
  saving: boolean;
  error: string | null;
  onSave: (prices: CollectorPrice[]) => void;
  onCancel: () => void;
}

export function PriceEditorForm({
  prices,
  suggest,
  saving,
  error,
  onSave,
  onCancel,
}: PriceEditorFormProps) {
  const { t } = useTranslation();
  const formId = useId();
  const [nextId, setNextId] = useState(prices.length);
  const [rows, setRows] = useState<DraftRow[]>(() => prices.map(toDraft));
  const [showInvalid, setShowInvalid] = useState(false);

  const addRow = (pattern = '') => {
    setRows((current) => [
      ...current,
      {
        id: nextId,
        pattern,
        effectiveFrom: 0,
        input: '',
        cachedInput: '',
        cacheWrite: '',
        output: '',
      },
    ]);
    setNextId(nextId + 1);
  };
  const patch = (id: number, change: Partial<DraftRow>) =>
    setRows((current) => current.map((r) => (r.id === id ? { ...r, ...change } : r)));

  const present = new Set(rows.map((r) => r.pattern.trim()));
  const missing = suggest.filter((m) => !present.has(m));

  const draftError = validateDraft(rows).error;

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const result = validateDraft(rows);
    if (!result.prices) {
      setShowInvalid(true);
      return;
    }
    onSave(result.prices);
  };

  return (
    <form id={formId} className={styles.priceForm} onSubmit={submit} noValidate>
      <p className={styles.priceIntro}>{t('usage.prices_desc')}</p>
      {missing.length > 0 && (
        <div className={styles.suggest}>
          <span>{t('usage.prices_unpriced')}</span>
          {missing.map((model) => (
            <button key={model} type="button" className={styles.chip} onClick={() => addRow(model)}>
              + {model}
            </button>
          ))}
        </div>
      )}
      <div className={styles.scroll}>
        <table className={styles.priceTable}>
          <thead>
            <tr>
              <th scope="col">{t('dashboard.col_model')}</th>
              {RATE_FIELDS.map((f) => (
                <th key={f} scope="col" className={styles.num}>
                  {t(FIELD_LABEL[f])}
                </th>
              ))}
              <th scope="col">
                <span className="visually-hidden">{t('usage.prices_remove_col')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td>
                  <input
                    type="text"
                    className={styles.patternInput}
                    value={row.pattern}
                    placeholder={t('usage.prices_pattern_placeholder')}
                    aria-label={t('usage.prices_model_aria')}
                    aria-invalid={showInvalid && !row.pattern.trim() ? true : undefined}
                    onChange={(e) => patch(row.id, { pattern: e.target.value })}
                  />
                </td>
                {RATE_FIELDS.map((field) => (
                  <td key={field} className={styles.num}>
                    <input
                      type="number"
                      inputMode="decimal"
                      step="0.01"
                      min="0"
                      className={styles.rateInput}
                      value={row[field]}
                      aria-label={t('usage.prices_field_aria', {
                        model: row.pattern || t('usage.prices_new'),
                        field: t(FIELD_LABEL[field]),
                      })}
                      aria-invalid={
                        showInvalid && parseRate(row[field]) === null ? true : undefined
                      }
                      onChange={(e) => patch(row.id, { [field]: e.target.value })}
                    />
                  </td>
                ))}
                <td>
                  <button
                    type="button"
                    className={styles.linkButton}
                    aria-label={t('usage.prices_remove', {
                      model: row.pattern || t('usage.prices_new'),
                    })}
                    onClick={() => setRows((current) => current.filter((r) => r.id !== row.id))}
                  >
                    ×
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button type="button" className={styles.linkButton} onClick={() => addRow()}>
        + {t('usage.prices_add')}
      </button>
      {showInvalid && draftError && (
        <p className={styles.formError} role="alert">
          {t(`usage.prices_error_${draftError}`)}
        </p>
      )}
      {error && (
        <p className={styles.formError} role="alert">
          {error}
        </p>
      )}
      <div className={styles.dialogActions}>
        <button type="button" className={styles.button} onClick={onCancel} disabled={saving}>
          {t('common.cancel')}
        </button>
        <button type="submit" className={`${styles.button} ${styles.primary}`} disabled={saving}>
          {saving ? t('common.loading') : t('usage.prices_save')}
        </button>
      </div>
    </form>
  );
}

interface PriceEditorDialogProps {
  open: boolean;
  suggest: string[];
  loadPrices: () => Promise<CollectorPrice[]>;
  /** Saves and refetches; rejects to keep the dialog open with an error. */
  onSave: (prices: CollectorPrice[]) => Promise<void>;
  onClose: () => void;
}

export function PriceEditorDialog({
  open,
  suggest,
  loadPrices,
  onSave,
  onClose,
}: PriceEditorDialogProps) {
  const { t } = useTranslation();
  const [prices, setPrices] = useState<CollectorPrice[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setPrices(null);
      setLoadError(false);
      setSaveError(null);
    });
    loadPrices().then(
      (loaded) => !cancelled && setPrices(loaded),
      () => !cancelled && setLoadError(true)
    );
    return () => {
      cancelled = true;
    };
  }, [open, loadPrices]);

  const save = async (next: CollectorPrice[]) => {
    setSaving(true);
    setSaveError(null);
    try {
      await onSave(next);
      onClose();
    } catch {
      setSaveError(t('usage.prices_save_error'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      title={t('usage.prices_title')}
      onClose={onClose}
      width={720}
      closeDisabled={saving}
    >
      {loadError ? (
        <p className={styles.formError} role="alert">
          {t('usage.prices_load_error')}
        </p>
      ) : prices === null ? (
        <p className={styles.quiet} role="status">
          {t('common.loading')}
        </p>
      ) : (
        <PriceEditorForm
          prices={prices}
          suggest={suggest}
          saving={saving}
          error={saveError}
          onSave={(next) => void save(next)}
          onCancel={onClose}
        />
      )}
    </Modal>
  );
}
