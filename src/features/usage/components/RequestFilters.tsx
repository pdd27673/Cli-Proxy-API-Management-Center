import { useTranslation } from 'react-i18next';
import { IconSearch } from '@/components/ui/icons';
import styles from './Usage.module.scss';
import {
  hasFilters,
  NO_FILTERS,
  type FilterOption,
  type RequestFilterOptions,
  type RequestFilterValue,
} from '../filters';

const STATUSES = ['ok', 'failed', 'model_choice', 'routing', 'genuine'] as const;

interface RequestFiltersProps {
  value: RequestFilterValue;
  onChange: (value: RequestFilterValue) => void;
  options?: RequestFilterOptions;
}

/** Filter bar for RequestsTable consumers; fully controlled. */
export function RequestFilters({
  value,
  onChange,
  options = { clients: [], accounts: [], models: [] },
}: RequestFiltersProps) {
  const { t } = useTranslation();
  const set = (patch: Partial<RequestFilterValue>) => onChange({ ...value, ...patch });

  const select = (
    field: 'client' | 'account' | 'model',
    all: string,
    values: Array<string | FilterOption>
  ) => {
    const opts = values.map((v) => (typeof v === 'string' ? { value: v, label: v } : v));
    return (
    <select
      className={styles.select}
      aria-label={all}
      value={value[field]}
      onChange={(e) => set({ [field]: e.target.value })}
    >
      <option value="">{all}</option>
      {value[field] && !opts.some((o) => o.value === value[field]) && (
        <option value={value[field]}>{value[field]}</option>
      )}
      {opts.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
  };

  return (
    <div className={styles.filters}>
      <label className={styles.search}>
        <IconSearch size={16} />
        <input
          type="search"
          value={value.q}
          placeholder={t('usage.filter_search')}
          aria-label={t('usage.filter_search')}
          onChange={(e) => set({ q: e.target.value })}
        />
      </label>
      <select
        className={styles.select}
        aria-label={t('usage.filter_status_all')}
        value={value.status}
        onChange={(e) => set({ status: e.target.value })}
      >
        <option value="">{t('usage.filter_status_all')}</option>
        {STATUSES.map((s) => (
          <option key={s} value={s}>
            {t(`usage.filter_status_${s}`)}
          </option>
        ))}
      </select>
      {select('client', t('usage.filter_client_all'), options.clients)}
      {select('account', t('usage.filter_account_all'), options.accounts)}
      {select('model', t('usage.filter_model_all'), options.models)}
      {hasFilters(value) && (
        <button type="button" className={styles.linkButton} onClick={() => onChange(NO_FILTERS)}>
          {t('usage.filter_clear')}
        </button>
      )}
    </div>
  );
}
