import { useTranslation } from 'react-i18next';
import { customRangeError, PERIOD_KINDS, type PeriodKind } from '../periods';
import styles from './Usage.module.scss';

export interface CustomDates {
  /** `YYYY-MM-DD` values from the date inputs. */
  from: string;
  to: string;
}

interface PeriodPickerProps {
  period: PeriodKind;
  custom: CustomDates;
  onPeriodChange: (period: PeriodKind) => void;
  onCustomChange: (custom: CustomDates) => void;
  /** Latest selectable day (`YYYY-MM-DD`). */
  max?: string;
}

export function PeriodPicker({
  period,
  custom,
  onPeriodChange,
  onCustomChange,
  max,
}: PeriodPickerProps) {
  const { t } = useTranslation();
  const rangeError = period === 'custom' ? customRangeError(custom.from, custom.to) : null;
  return (
    <div className={styles.pickerWrap}>
      <div className={styles.picker} role="group" aria-label={t('usage.period_aria')}>
        {PERIOD_KINDS.map((kind) => (
          <button
            key={kind}
            type="button"
            aria-pressed={period === kind}
            onClick={() => onPeriodChange(kind)}
          >
            {t(`usage.period_${kind}`)}
          </button>
        ))}
      </div>
      {period === 'custom' && (
        <div className={styles.dates}>
          <label>
            {t('usage.custom_from')}
            <input
              type="date"
              value={custom.from}
              max={custom.to || max}
              onChange={(e) => onCustomChange({ ...custom, from: e.target.value })}
            />
          </label>
          <label>
            {t('usage.custom_to')}
            <input
              type="date"
              value={custom.to}
              min={custom.from || undefined}
              max={max}
              onChange={(e) => onCustomChange({ ...custom, to: e.target.value })}
            />
          </label>
        </div>
      )}
      {rangeError && (
        <p className={styles.formError} role="alert">
          {t(`usage.custom_error_${rangeError}`)}
        </p>
      )}
    </div>
  );
}
