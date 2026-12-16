import type { Price, StoredExecution } from './db';
import { modelFamily, type ModelFamily } from './derive';

/** Default list prices are editable estimates; `source` and `checked_on` record provenance. */
export interface DefaultPrice extends Price {
  source: string;
  checked_on: string;
}

const CLAUDE_SRC = 'https://platform.claude.com/docs/en/about-claude/pricing';
const OPENAI_SRC = 'https://developers.openai.com/api/docs/pricing';
const CHECKED = '2026-12-16';

const c = (model_pattern: string, input: number, cache_write: number, cached_input: number, output: number): DefaultPrice => ({
  model_pattern, input, cached_input, cache_write, output, effective_from: 0, source: CLAUDE_SRC, checked_on: CHECKED,
});
// OpenAI has no cache-write charge: cache_write 0.
const g = (model_pattern: string, input: number, cached_input: number, output: number): DefaultPrice => ({
  model_pattern, input, cached_input, cache_write: 0, output, effective_from: 0, source: OPENAI_SRC, checked_on: CHECKED,
});

/**
 * USD per 1M tokens, standard tier, short context. Anthropic: 5m cache-write price. Only models whose
 * list price was confirmed are listed; anything else stays unpriced (cost null).
 * Patterns are matched longest-prefix first, so a family wildcard never overrides a specific entry.
 */
export const DEFAULT_PRICES: DefaultPrice[] = [
  // Claude Opus 5.5 (older Opus 5 was $5/$25; the wildcard uses the current model)
  c('claude-opus-*', 4, 5, 0.2, 20),
  // Claude Sonnet 5.5
  c('claude-sonnet-*', 2, 2.5, 0.1, 10),
  // Claude Haiku 5.5, prompts up to 100k tokens (over 100k is $0.50 / $2.50 output)
  c('claude-haiku-*', 0.1, 0.125, 0.01, 0.5),
  // Claude Fable 5.2 (5 and 5.1 were $10 in / $50 out)
  c('claude-fable-*', 8, 10, 0.2, 40),
  g('gpt-6.3-astra*', 8, 0.4, 40),
  g('gpt-6.2-astra*', 8, 0.4, 40),
  g('gpt-6-astra*', 10, 1, 50),
  g('gpt-6.2-sol*', 2, 0.1, 10),
  g('gpt-6.1-sol*', 2, 0.1, 10),
  g('gpt-6-sol*', 2, 0.2, 10),
  g('gpt-6.1-terra*', 1, 0.05, 5),
  g('gpt-6-luna*', 0.1, 0.01, 0.5),
  g('gpt-5.6-sol*', 5, 0.5, 30),
  g('gpt-5.6-terra*', 2, 0.2, 12),
  g('gpt-5.6-luna*', 0.2, 0.02, 1.2),
  g('gpt-5.5', 5, 0.5, 30),
  g('gpt-5.4', 2.5, 0.25, 15),
  g('gpt-5.4-mini', 0.75, 0.075, 4.5),
  g('gpt-5.4-nano', 0.2, 0.02, 1.25),
  g('gpt-5.3-codex*', 1.75, 0.175, 14),
  g('gpt-5.2', 1.75, 0.175, 14),
  g('gpt-5.1', 1.25, 0.125, 10),
];

/** Whether reasoning tokens are billed on top of output_tokens (true only if output excludes them). */
export const REASONING_BILLED_SEPARATELY: Record<ModelFamily, boolean> = {
  claude: false,
  gpt: false,
  gemini: false,
  other: false,
};

const stripMeta = ({ model_pattern, input, cached_input, cache_write, output, effective_from }: DefaultPrice): Price => ({
  model_pattern, input, cached_input, cache_write, output, effective_from,
});
export const defaultPriceRows = (): Price[] => DEFAULT_PRICES.map(stripMeta);

/** Longest matching pattern wins; among equals, the latest effective_from at or before ts. */
export function findPrice(model: string, ts: number, prices: Price[]): Price | null {
  let best: Price | null = null;
  let bestLen = -1;
  for (const p of prices) {
    if (p.effective_from > ts) continue;
    const star = p.model_pattern.endsWith('*');
    const base = star ? p.model_pattern.slice(0, -1) : p.model_pattern;
    if (star ? !model.startsWith(base) : model !== base) continue;
    const len = base.length + (star ? 0 : 0.5);
    if (len > bestLen || (len === bestLen && best && p.effective_from > best.effective_from)) {
      best = p;
      bestLen = len;
    }
  }
  return best;
}

/**
 * Cache-read tokens. Claude reports cached_tokens unreliably (the proxy overwrites it with the
 * cache-creation count when there are no reads), so only cache_read_tokens counts there.
 */
export function cacheReadsOf(e: StoredExecution): number {
  if (modelFamily(e.model ?? '', e.provider ?? undefined) === 'claude') return Math.max(e.cache_read_tokens, 0);
  return Math.max(e.cache_read_tokens || e.cached_tokens, 0);
}

export function costOf(e: StoredExecution, prices: Price[]): number | null {
  if (!e.model) return null;
  const p = findPrice(e.model, e.ts, prices);
  if (!p) return null;
  const family = modelFamily(e.model, e.provider ?? undefined);
  const reads = cacheReadsOf(e);
  // Claude: input_tokens is uncached only. Others: input_tokens includes cache reads.
  const uncached = family === 'claude' ? e.input_tokens : Math.max(e.input_tokens - reads, 0);
  const cacheReads = family === 'claude' ? reads : Math.min(reads, e.input_tokens);
  let output = e.output_tokens;
  if (REASONING_BILLED_SEPARATELY[family]) output += e.reasoning_tokens;
  return (uncached * p.input + cacheReads * p.cached_input + e.cache_creation_tokens * p.cache_write + output * p.output) / 1e6;
}

/** USD saved by cache hits versus billing them at the full input price. */
export function cacheSavingsOf(e: StoredExecution, prices: Price[]): number {
  if (!e.model) return 0;
  const p = findPrice(e.model, e.ts, prices);
  if (!p) return 0;
  const family = modelFamily(e.model, e.provider ?? undefined);
  const reads = cacheReadsOf(e);
  const n = family === 'claude' ? reads : Math.min(reads, e.input_tokens);
  return (n * (p.input - p.cached_input)) / 1e6;
}
