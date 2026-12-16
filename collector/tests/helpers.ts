import { openDb, type Db } from "../src/db";
import type { StoredExecution } from "../src/db";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function freshDb(): Db {
  return openDb(join(mkdtempSync(join(tmpdir(), "collector-q-")), "c.db"));
}

let n = 0;
export function mkExec(over: Partial<StoredExecution> = {}): StoredExecution {
  n += 1;
  return {
    execution_id: `x${n}`,
    trace_id: `t${n}`,
    ts: Date.parse("2026-12-15T12:00:00Z"),
    provider: "claude",
    auth_id: "a-claude-a11",
    auth_index: "a-claude-a11",
    model: "claude-opus-5-5",
    alias: null,
    response_model: null,
    endpoint: "/v1/messages",
    session_id: null,
    parent_session_id: null,
    user_agent: "claude-cli/2.0 (external, cli)",
    latency_ms: 100,
    ttft_ms: null,
    failed: 0,
    fail_status: null,
    fail_code: null,
    fail_body: null,
    retry_after_ms: null,
    input_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
    cached_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    reasoning_effort: null,
    service_tier: null,
    cost_details_json: null,
    raw_json: "{}",
    ...over,
  };
}
