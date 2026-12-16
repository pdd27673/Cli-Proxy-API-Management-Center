import { describe, expect, test } from "bun:test";
import { costOf, DEFAULT_PRICES, findPrice } from "../src/pricing";
import { mkExec } from "./helpers";

const prices = [
  { model_pattern: "claude-opus-*", input: 4, cached_input: 0.2, cache_write: 5, output: 20, effective_from: 0 },
];

describe("costOf", () => {
  test("claude: input is uncached only; reads and writes separate (Opus list prices)", () => {
    const e = mkExec({ input_tokens: 50, cache_read_tokens: 200_000, cached_tokens: 200_000, cache_creation_tokens: 2000, output_tokens: 500 });
    const p = findPrice("claude-opus-5-5", 1, DEFAULT_PRICES)!;
    const want = (50 * p.input + 200_000 * p.cached_input + 2000 * p.cache_write + 500 * p.output) / 1e6;
    expect(costOf(e, DEFAULT_PRICES)).toBeCloseTo(want, 10);
    expect(want).toBeCloseTo(0.0602, 4);
  });
  test("claude: cached_tokens equal to cache creation with no reads is not billed as reads", () => {
    const e = mkExec({ input_tokens: 100, cached_tokens: 2000, cache_read_tokens: 0, cache_creation_tokens: 2000 });
    expect(costOf(e, prices)).toBeCloseTo((100 * 4 + 2000 * 5) / 1e6, 12);
  });
  test("codex: input includes cache reads", () => {
    const gp = [{ model_pattern: "gpt-*", input: 10, cached_input: 1, cache_write: 0, output: 0, effective_from: 0 }];
    const e = mkExec({ model: "gpt-6.3-astra", provider: "codex", input_tokens: 1_000_000, cached_tokens: 400_000 });
    expect(costOf(e, gp)).toBeCloseTo(6 + 0.4, 10);
  });
  test("(legacy) bills uncached input, cached, cache writes and output per 1M", () => {
    const e = mkExec({ model: "gpt-6.3-astra", provider: "codex", input_tokens: 1_000_000, cached_tokens: 400_000, cache_creation_tokens: 100_000, output_tokens: 50_000 });
    const gp = [{ model_pattern: "gpt-*", input: 4, cached_input: 0.2, cache_write: 5, output: 20, effective_from: 0 }];
    expect(costOf(e, gp)).toBeCloseTo(3.98, 10);
  });
  test("null for an unpriced model", () => {
    expect(costOf(mkExec({ model: "mystery-1", input_tokens: 5 }), prices)).toBeNull();
    expect(costOf(mkExec({ model: null }), prices)).toBeNull();
  });
  test("picks the longest pattern and the latest effective_from not after ts", () => {
    const ps = [
      ...prices,
      { ...prices[0]!, model_pattern: "claude-opus-5-5*", output: 10 },
      { ...prices[0]!, model_pattern: "claude-opus-5-5*", output: 30, effective_from: Date.parse("2026-12-20T00:00:00Z") },
    ];
    expect(findPrice("claude-opus-5-5-medium", Date.parse("2026-12-15T00:00:00Z"), ps)!.output).toBe(10);
    expect(findPrice("claude-opus-5-5", Date.parse("2026-12-21T00:00:00Z"), ps)!.output).toBe(30);
  });
  test("reasoning is not double billed by default", () => {
    const e = mkExec({ output_tokens: 1_000_000, reasoning_tokens: 500_000 });
    expect(costOf(e, prices)).toBeCloseTo(20, 10);
  });
});

describe("DEFAULT_PRICES", () => {
  test("every entry has source and checked_on and covers the families", () => {
    for (const p of DEFAULT_PRICES) {
      expect(p.source).toMatch(/^https:/);
      expect(p.checked_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
    for (const m of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2", "gpt-6.3-astra"]) {
      expect(findPrice(m, 1, DEFAULT_PRICES)).not.toBeNull();
    }
  });
});
