import type { CollectorPrice } from '@/types/collector';

export type RateField = 'input' | 'cachedInput' | 'cacheWrite' | 'output';
export const RATE_FIELDS: RateField[] = ['input', 'cachedInput', 'cacheWrite', 'output'];

export interface DraftRow {
  id: number;
  pattern: string;
  effectiveFrom: number;
  input: string;
  cachedInput: string;
  cacheWrite: string;
  output: string;
}

export const toDraft = (price: CollectorPrice, id: number): DraftRow => ({
  id,
  pattern: price.modelPattern,
  effectiveFrom: price.effectiveFrom,
  input: String(price.input),
  cachedInput: String(price.cachedInput),
  cacheWrite: String(price.cacheWrite),
  output: String(price.output),
});

export const parseRate = (value: string): number | null => {
  if (value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

/** Valid prices from the draft, or null when any row is incomplete. */
export const draftToPrices = (rows: DraftRow[]): CollectorPrice[] | null => {
  if (rows.length === 0) return null;
  const out: CollectorPrice[] = [];
  for (const row of rows) {
    const pattern = row.pattern.trim();
    const input = parseRate(row.input);
    const cachedInput = parseRate(row.cachedInput);
    const cacheWrite = parseRate(row.cacheWrite);
    const output = parseRate(row.output);
    if (
      !pattern ||
      input === null ||
      cachedInput === null ||
      cacheWrite === null ||
      output === null
    ) {
      return null;
    }
    out.push({
      modelPattern: pattern,
      input,
      cachedInput,
      cacheWrite,
      output,
      effectiveFrom: row.effectiveFrom,
    });
  }
  return out;
};

export type DraftError = 'empty' | 'incomplete' | 'duplicate';

/** Prices to save, or why the draft can't be saved. Duplicate patterns are case-insensitive. */
export const validateDraft = (
  rows: DraftRow[]
): { prices: CollectorPrice[]; error: null } | { prices: null; error: DraftError } => {
  if (rows.length === 0) return { prices: null, error: 'empty' };
  const seen = new Set<string>();
  for (const row of rows) {
    const key = row.pattern.trim().toLowerCase();
    if (!key) continue;
    if (seen.has(key)) return { prices: null, error: 'duplicate' };
    seen.add(key);
  }
  const prices = draftToPrices(rows);
  return prices ? { prices, error: null } : { prices: null, error: 'incomplete' };
};
