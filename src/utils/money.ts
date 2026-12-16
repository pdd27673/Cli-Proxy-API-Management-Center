/** USD amount in the UI language: 2 decimals under $100, none above. A dash when unknown. */
export const formatUsd = (value: number | null | undefined, locale = 'en'): string => {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const digits = Math.abs(value) < 100 ? 2 : 0;
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: 'USD',
    currencyDisplay: 'narrowSymbol',
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value);
};
