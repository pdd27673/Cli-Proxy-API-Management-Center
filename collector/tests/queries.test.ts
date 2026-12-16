import { describe, expect, test } from "bun:test";
import { londonDayRange } from "../src/db";
import { breakdown, requests, summary, timeseries, trace } from "../src/queries";
import { freshDb, mkExec } from "./helpers";

const T = Date.parse("2026-12-15T12:00:00Z");
const range = { from: T - 3600_000, to: T + 3600_000 };
const P = (pattern: string, output: number) => ({ model_pattern: pattern, input: 0, cached_input: 0, cache_write: 0, output, effective_from: 0 });

function seeded() {
  const db = freshDb();
  db.setPrices([P("claude-opus-*", 10)]);
  db.insertExecution(mkExec({ ts: T, output_tokens: 1_000_000 }));
  db.insertExecution(mkExec({ ts: T + 1000, model: "mystery-1", provider: "other", output_tokens: 500 }));
  return db;
}

describe("summary", () => {
  test("one unpriced model keeps totals finite and is listed", () => {
    const s = summary(seeded(), range);
    expect(s.cost).toBeCloseTo(10, 10);
    expect(Number.isFinite(s.cost)).toBe(true);
    expect(s.costUnpriced).toEqual(["mystery-1"]);
    expect(s.requests).toBe(2);
    expect(s.tokens.output).toBe(1_000_500);
  });
  test("editing a price re-costs history", () => {
    const db = seeded();
    expect(summary(db, range).cost).toBeCloseTo(10, 10);
    db.setPrices([P("claude-opus-*", 20)]);
    expect(summary(db, range).cost).toBeCloseTo(20, 10);
  });
  test("failovers = traces with >=2 attempts on different auth_ids", () => {
    const db = freshDb();
    db.insertExecution(mkExec({ trace_id: "f", auth_id: "A", failed: 1, fail_status: 429, ts: T }));
    db.insertExecution(mkExec({ trace_id: "f", auth_id: "B", ts: T + 10 }));
    db.insertExecution(mkExec({ trace_id: "same", auth_id: "A", failed: 1, ts: T }));
    db.insertExecution(mkExec({ trace_id: "same", auth_id: "A", ts: T + 10 }));
    const s = summary(db, range);
    expect(s.failovers).toBe(1);
    expect(s.requests).toBe(2);
    expect(s.failed).toBe(0);
  });
  test("cache savings and failed classification", () => {
    const db = freshDb();
    db.setPrices([{ model_pattern: "claude-opus-*", input: 4, cached_input: 0.4, cache_write: 0, output: 0, effective_from: 0 }]);
    db.insertExecution(mkExec({ ts: T, input_tokens: 0, cache_read_tokens: 1_000_000 }));
    expect(summary(db, range).cacheSavings).toBeCloseTo(3.6, 10);
    db.insertExecution(mkExec({ ts: T + 5, failed: 1, fail_status: 500, trace_id: "bad" }));
    const s = summary(db, range);
    expect(s.failed).toBe(1);
    expect(s.avoidable).toEqual({ model_choice: 0, routing: 0 });
  });
});

describe("timeseries / breakdown / requests / trace", () => {
  test("DST day 2026-03-29 has 23 hourly buckets; day bucket has 1", () => {
    const [from, to] = londonDayRange("2026-03-29");
    const db = freshDb();
    expect(timeseries(db, { from, to, bucket: "hour", by: "family" }).buckets.length).toBe(23);
    expect(timeseries(db, { from, to, bucket: "day", by: "family" }).buckets.length).toBe(1);
  });
  test("timeseries groups by family", () => {
    const ts = timeseries(seeded(), { ...range, bucket: "hour", by: "family" });
    expect(ts.series.map((s) => s.key).sort()).toEqual(["claude", "other"]);
    const claude = ts.series.find((s) => s.key === "claude")!;
    expect(claude!.cost.reduce((a: number, b) => a + (b ?? 0), 0)).toBeCloseTo(10, 10);
  });
  test("breakdown by model sorted by cost", () => {
    const b = breakdown(seeded(), { ...range, by: "model" });
    expect(b.rows.map((r) => r.key)).toEqual(["claude-opus-5-5", "mystery-1"]);
    expect(b.rows[1]!.cost).toBeNull();
  });
  test("requests: filters, newest first, cursor paging, rejections included", () => {
    const db = seeded();
    db.insertRejection({ log_name: "rej1", ts: T + 2000, endpoint: "/v1/responses", model: "gpt-6-luna", status: 429, code: "model_cooldown", message: "cooling", session_id: null });
    const all = requests(db, { ...range, limit: 10 });
    expect(all.rows.map((r) => r.model)).toEqual(["gpt-6-luna", "mystery-1", "claude-opus-5-5"]);
    const p1 = requests(db, { ...range, limit: 2 });
    expect(p1.rows.length).toBe(2);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = requests(db, { ...range, limit: 2, cursor: p1.nextCursor! });
    expect(p2.rows.map((r) => r.model)).toEqual(["claude-opus-5-5"]);
    expect(requests(db, { ...range, limit: 10, status: "failed" }).rows.length).toBe(1);
    expect(requests(db, { ...range, limit: 10, q: "mystery" }).rows.length).toBe(1);
    expect(requests(db, { ...range, limit: 10, client: "claude CLI" }).rows.length).toBe(2);
  });
  test("M3: rejection messages are token-redacted at output and at storage", () => {
    const db = freshDb();
    const secret = "Bearer abc.def-SECRET sk-ant-SECRETSECRET eyJhbGciOi.eyJzdWIiOi.sigSECRET me@example.com";
    db.insertRejection({ log_name: "rs", ts: T, endpoint: null, model: "m", status: 429, code: null, message: `bad ${secret}`, session_id: null });
    const stored = db.rejectionByLogName("rs")!.message!;
    for (const bad of ["SECRET", "me@example.com"]) expect(stored).not.toContain(bad);
    const out = JSON.stringify(trace(db, "rej:rs"));
    for (const bad of ["SECRET", "me@example.com"]) expect(out).not.toContain(bad);
  });
  test("trace returns ordered attempts and class; rejection traces use rej: id", () => {
    const db = freshDb();
    db.insertExecution(mkExec({ trace_id: "tt", ts: T, failed: 1, fail_status: 500 }));
    db.insertExecution(mkExec({ trace_id: "tt", ts: T + 5, auth_id: "B" }));
    const t = trace(db, "tt")!;
    expect(t.attempts.map((a) => a.ts)).toEqual([T, T + 5]);
    expect(Object.keys(t.attempts[0]!)).not.toContain("auth_id");
    expect(Object.keys(t.attempts[0]!)).not.toContain("raw_json");
    expect(t.class).toBe("ok");
    db.insertRejection({ log_name: "rj", ts: T, endpoint: null, model: "gpt-6-luna", status: 429, code: null, message: "m", session_id: null });
    const r = trace(db, "rej:rj")!;
    expect(r.rejection?.log_name).toBe("rj");
    expect(r.attempts).toEqual([]);
    expect(trace(db, "nope")).toBeNull();
  });
});

describe("timeseries unpriced", () => {
  test("all-unpriced bucket/series is null; mixed sums priced and lists unpriced", () => {
    const db = seeded();
    const ts = timeseries(db, { ...range, bucket: "hour", by: "family" });
    expect(ts.series.find((s) => s.key === "other")!.cost.every((c) => c === null)).toBe(true);
    expect(ts.costUnpriced).toEqual(["mystery-1"]);
    db.insertExecution(mkExec({ ts: T + 2, model: "mystery-1", provider: "claude", output_tokens: 5 }));
    const m = timeseries(db, { ...range, bucket: "hour", by: "model" });
    expect(m.series.find((s) => s.key === "claude-opus-5-5")!.cost.some((c) => c === 10)).toBe(true);
  });
});

describe("account labels from already-labelled snapshots", () => {
  test("requests does not double the provider word", () => {
    const db = freshDb();
    db.insertExecution(mkExec({ ts: T, auth_id: "a1", auth_index: "i1" }));
    db.insertSnapshot({
      ts: T,
      credentials: [{
        auth_index: "i1", auth_id: "a1", provider: "claude", label: "Claude gmail", priority: 0, status: "active",
        unavailable: false, cooldowns: [], models: [], quota: [],
      }],
    });
    expect(requests(db, { ...range, limit: 10 }).rows[0]!.account).toBe("Claude gmail");
  });
});

describe("M6: same-label accounts stay distinct", () => {
  const mk = () => {
    const db = freshDb();
    const cred = (i: string) => ({
      auth_index: i, auth_id: i + ".json", provider: "codex", label: "Codex gmail", priority: 0, status: "active",
      unavailable: false, cooldowns: [], models: [], quota: [],
    });
    db.insertSnapshot({ ts: T, credentials: [cred("i1"), cred("i2")] });
    db.insertExecution(mkExec({ ts: T, provider: "codex", auth_id: "i1.json", auth_index: "i1", model: "gpt-6" , output_tokens: 1 }));
    db.insertExecution(mkExec({ ts: T + 1, provider: "codex", auth_id: "i2.json", auth_index: "i2", model: "gpt-6", output_tokens: 1 }));
    db.insertExecution(mkExec({ ts: T + 2, provider: "codex", auth_id: "i2.json", auth_index: "i2", model: "gpt-6", output_tokens: 1 }));
    return db;
  };
  test("breakdown by account keeps two rows, keyed by account_key, with a suffix on the collision", () => {
    const b = breakdown(mk(), { ...range, by: "account" });
    expect(b.rows.length).toBe(2);
    expect(b.rows.map((r) => r.key).sort()).toEqual(["Codex gmail", "Codex gmail (2)"]);
    expect(new Set(b.rows.map((r) => r.account_key)).size).toBe(2);
    expect(b.rows.every((r) => /^[0-9a-f]{12}$/.test(r.account_key!))).toBe(true);
  });
  test("timeseries by account keeps two series", () => {
    const t = timeseries(mk(), { ...range, bucket: "hour", by: "account" });
    expect(t.series.length).toBe(2);
  });
  test("requests carry account_key, filter by it, and labels match the breakdown", () => {
    const db = mk();
    const all = requests(db, { ...range, limit: 10 });
    const keys = new Set(all.rows.map((r) => r.account_key));
    expect(keys.size).toBe(2);
    const key = all.rows.find((r) => r.account.endsWith("(2)"))!.account_key!;
    const only = requests(db, { ...range, limit: 10, account: key });
    expect(only.rows.length).toBe(all.rows.filter((r) => r.account_key === key).length);
    expect(only.rows.every((r) => r.account_key === key)).toBe(true);
    const b = breakdown(db, { ...range, by: "account" });
    expect(b.rows.find((r) => r.account_key === key)!.key).toBe(only.rows[0]!.account);
  });
});
