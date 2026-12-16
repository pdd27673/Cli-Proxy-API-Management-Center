export interface RequestFilterValue {
  status: string;
  client: string;
  account: string;
  model: string;
  q: string;
}

export interface FilterOption {
  value: string;
  label: string;
}

export interface RequestFilterOptions {
  clients: string[];
  /** Keyed by the opaque account key, so same-label accounts stay distinct. */
  accounts: FilterOption[];
  models: string[];
}

export const NO_FILTERS: RequestFilterValue = {
  status: '',
  client: '',
  account: '',
  model: '',
  q: '',
};

export const hasFilters = (value: RequestFilterValue): boolean =>
  Object.values(value).some((v) => v !== '');
