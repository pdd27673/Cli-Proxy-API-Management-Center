import { describe, expect, test } from "bun:test";
import { classifyTrace } from "../src/classify";
import type { CredentialSnap, Rejection, Snapshot, StoredExecution } from "../src/db";
import fixture from "./fixtures/incident-2026-12-15.json";

const ms = (iso: string) => Date.parse(iso);

// ---- fixture adapters (tests only) ----
function toExec(a: any, trace_id: string): StoredExecution {
  const snapCred = fixture.snapshot_2028.credentials.find((c) => c.auth_index === "a-" + a.auth_label);
  return {
    execution_id: a.execution_id,
    trace_id,
    ts: ms(a.ts),
    provider: a.provider,
    auth_id: snapCred?.auth_index ?? "a-" + a.auth_label,
    auth_index: "a-" + a.auth_label,
    model: a.model,
    alias: null,
    response_model: null,
    endpoint: null,
    session_id: null,
    parent_session_id: null,
    user_agent: null,
    latency_ms: null,
    ttft_ms: null,
    failed: a.failed ? 1 : 0,
    fail_status: a.fail?.status_code ?? null,
    fail_code: null,
    fail_body: a.fail?.message ?? a.fail?.body ?? null,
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
  };
}

function toCred(c: any): CredentialSnap {
  return {
    auth_index: c.auth_index,
    auth_id: c.auth_index,
    provider: c.provider,
    label: c.label,
    priority: c.priority,
    status: c.status,
    unavailable: c.unavailable,
    cooldowns: c.cooldowns.map((cd: any) => ({ model_key: cd.model_key, retry_at: ms(cd.retry_at) })),
    models: c.models,
    quota: c.quota.map((q: any) => ({ ...q, observed_at: ms(q.observed_at) })),
  };
}

const snap2028: Snapshot = { ts: ms(fixture.snapshot_2028.ts), credentials: fixture.snapshot_2028.credentials.map(toCred) };
const trace = (id: string) => {
  const t: any = fixture.traces.find((x) => x.trace_id === id);
  return { model: t.model as string, attempts: t.attempts.map((a: any) => toExec(a, id)) as StoredExecution[] };
};

/** Clone the snapshot at a new time with quota observed just before it. */
function snapAt(iso: string, edit: (c: CredentialSnap) => void): Snapshot {
  const ts = ms(iso);
  const credentials = snap2028.credentials.map((c) => ({
    ...c,
    cooldowns: [...c.cooldowns],
    quota: c.quota.map((q) => ({ ...q, observed_at: ts - 60_000 })),
  }));
  credentials.forEach(edit);
  return { ts, credentials };
}

describe("classifyTrace", () => {
  test("20:28 and 20:57 opus-medium traces (antigravity only, cooling) are model_choice", () => {
    expect(classifyTrace(trace("tr-2028"), snap2028)).toBe("model_choice");
    // the nearest snapshot to 20:57 must itself be recent (snapshot age at failure <= 10 min)
    expect(classifyTrace(trace("tr-2057"), snapAt("2026-12-15T20:55:00Z", () => {}))).toBe("model_choice");
    expect(classifyTrace(trace("tr-2057"), snap2028)).toBe("unknown");
  });

  test("00:18 codex pair: genuine from attempt evidence, even though snapshot shows b22 quota", () => {
    expect(classifyTrace(trace("tr-0018"), snap2028)).toBe("genuine");
  });

  test("tr-2028 stays model_choice with the antigravity cooldown removed (attempt evidence)", () => {
    const snap = snapAt("2026-12-15T20:28:30Z", (c) => {
      c.cooldowns = [];
    });
    expect(classifyTrace(trace("tr-2028"), snap)).toBe("model_choice");
  });

  test("covering credential with quota that was not attempted is routing", () => {
    const attempts = [toExec({ execution_id: "x1", ts: "2026-12-15T20:28:40Z", provider: "claude", auth_label: "claude-a11", model: "claude-opus-5-5", failed: true, fail: { status_code: 429 } }, "tr-x")];
    expect(classifyTrace({ model: "claude-opus-5-5", attempts }, snap2028)).toBe("routing");
  });

  test("only covering credential antigravity, no quota reading, non-quota failure is unknown", () => {
    const snap = snapAt("2026-12-15T20:28:30Z", (c) => {
      c.cooldowns = [];
    });
    const t = trace("tr-2028");
    t.attempts = t.attempts.map((x) => ({ ...x, fail_status: 500, fail_body: "internal error" }));
    expect(classifyTrace(t, snap)).toBe("unknown");
  });

  test("stale quota makes a credential unknown", () => {
    const snap = snapAt("2026-12-15T20:28:30Z", (c) => {
      for (const q of c.quota) q.observed_at = ms("2026-12-15T20:28:30Z") - 3_600_000;
    });
    const rejection: Rejection = { log_name: "l", ts: ms("2026-12-15T20:28:30Z"), endpoint: "/v1/messages", model: "claude-opus-5-5", status: 429, code: "x", message: null, session_id: null };
    expect(classifyTrace({ model: "claude-opus-5-5", attempts: [], rejection }, snap)).toBe("unknown");
  });

  test("snapshot older than 10 minutes at failure time makes quota unknown", () => {
    const rejection: Rejection = { log_name: "l", ts: snap2028.ts + 11 * 60_000, endpoint: "/v1/messages", model: "claude-opus-5-5", status: 429, code: "x", message: null, session_id: null };
    expect(classifyTrace({ model: "claude-opus-5-5", attempts: [], rejection }, snap2028)).toBe("unknown");
  });

  const claudeCooldownCase = (retryOffsetMs: number) => {
    const snap = snapAt("2026-12-15T20:28:30Z", (c) => {
      if (c.label.startsWith("claude")) c.cooldowns = [{ model_key: "claude-opus-5-5", retry_at: ms("2026-12-15T20:28:30Z") + retryOffsetMs }];
    });
    const rejection: Rejection = { log_name: "l", ts: ms("2026-12-15T20:28:30Z") + 5_000, endpoint: "/v1/messages", model: "claude-opus-5-5", status: 429, code: "x", message: null, session_id: null };
    return classifyTrace({ model: "claude-opus-5-5", attempts: [], rejection }, snap);
  };

  test("cooldown ending after snapshot but before the failure does not count (routing)", () => {
    expect(claudeCooldownCase(2_000)).toBe("routing");
  });

  test("cooldown still active at the failure time blocks routing", () => {
    expect(claudeCooldownCase(60_000)).not.toBe("routing");
  });

  test("covering credential with fresh quota whose attempt failed with 500 is unknown", () => {
    const snap = snapAt("2026-12-15T20:28:30Z", (c) => {
      if (c.label === "claude-gmail") c.cooldowns = [{ model_key: "claude-opus-5-5", retry_at: ms("2026-12-15T20:28:30Z") + 3_600_000 }];
    });
    const attempts = [toExec({ execution_id: "x2", ts: "2026-12-15T20:28:40Z", provider: "claude", auth_label: "claude-a11", model: "claude-opus-5-5", failed: true, fail: { status_code: 500, message: "internal error" } }, "tr-y")];
    expect(classifyTrace({ model: "claude-opus-5-5", attempts }, snap)).toBe("unknown");
  });

  test("500 whose body mentions rate_limit is not quota evidence", () => {
    const t = trace("tr-0018");
    t.attempts = t.attempts.map((x) => ({ ...x, fail_status: 500, fail_body: "upstream rate_limit proxy glitch" }));
    expect(classifyTrace(t, snap2028)).toBe("unknown");
  });

  test("credential-wide cooldown on a covering credential prevents false routing", () => {
    const snap = snapAt("2026-12-15T20:28:30Z", (c) => {
      if (c.label === "claude-gmail" || c.label === "claude-a11") c.cooldowns = [{ model_key: "", retry_at: ms("2026-12-15T20:28:30Z") + 3_600_000 }];
    });
    const rejection: Rejection = { log_name: "l", ts: ms("2026-12-15T20:28:30Z"), endpoint: "/v1/messages", model: "claude-opus-5-5", status: 429, code: "x", message: null, session_id: null };
    expect(classifyTrace({ model: "claude-opus-5-5", attempts: [], rejection }, snap)).not.toBe("routing");
  });

  test("only same-family alternative credential-wide cooling is genuine, not model_choice", () => {
    const snap = snapAt("2026-12-15T20:28:30Z", (c) => {
      if (c.label.startsWith("claude")) c.cooldowns = [{ model_key: "", retry_at: ms("2026-12-15T20:28:30Z") + 3_600_000 }];
    });
    expect(classifyTrace(trace("tr-2028"), snap)).toBe("genuine");
  });

  test("alternative with unknown quota yields unknown", () => {
    const snap = snapAt("2026-12-15T20:28:30Z", (c) => {
      if (c.label.startsWith("claude")) c.quota = [];
    });
    expect(classifyTrace(trace("tr-2028"), snap)).toBe("unknown");
  });

  test("successful trace is ok", () => {
    const t = trace("tr-0018");
    t.attempts[1] = { ...t.attempts[1], failed: 0 };
    expect(classifyTrace(t, snap2028)).toBe("ok");
  });

  test("zero-attempt rejection: routing when a covering credential had quota", () => {
    const rejection: Rejection = { log_name: "l", ts: snap2028.ts, endpoint: "/v1/messages", model: "claude-opus-5-5", status: 429, code: "x", message: null, session_id: null };
    expect(classifyTrace({ model: "claude-opus-5-5", attempts: [], rejection }, snap2028)).toBe("routing");
  });

  test("zero-attempt rejection: genuine when everything covering is out and no family has quota", () => {
    const snap = snapAt("2026-12-15T00:10:00Z", (c) => {
      c.cooldowns = [];
      if (c.provider === "codex") for (const q of c.quota) if (q.window === "5h") q.left = 0;
    });
    const rejection: Rejection = { log_name: "l", ts: snap.ts, endpoint: "/v1/responses", model: "gpt-6-luna", status: 429, code: "model_cooldown", message: null, session_id: null };
    expect(classifyTrace({ model: "gpt-6-luna", attempts: [], rejection }, snap)).toBe("genuine");
  });
});

describe("I5: credential state is honoured", () => {
  const T = "2026-12-15T20:28:30Z";
  const attempts = () => [toExec({ execution_id: "x1", ts: "2026-12-15T20:28:40Z", provider: "claude", auth_label: "claude-a11", model: "claude-opus-5-5", failed: true, fail: { status_code: 429 } }, "tr-x")];
  const withGmail = (edit: (c: CredentialSnap) => void) =>
    snapAt(T, (c) => {
      if (c.label === "claude-gmail") edit(c);
    });
  const covering = (edit: (c: CredentialSnap) => void) => classifyTrace({ model: "claude-opus-5-5", attempts: attempts() }, withGmail(edit));

  test("baseline: the other covering credential with quota is routing", () => {
    expect(covering(() => {})).toBe("routing");
  });
  test("disabled covering credential is out", () => {
    expect(covering((c) => { c.disabled = true; })).not.toBe("routing");
  });
  test("live quota_blocked shape (window not reset) is out", () => {
    expect(covering((c) => {
      c.status = "error"; c.quota_blocked = true; c.recovery_stage = "quota_blocked"; c.unavailable = true;
      c.cooldowns = [];
    })).not.toBe("routing");
  });
  test("requires_sign_in is out even with quota readings", () => {
    expect(covering((c) => { c.status = "error"; c.unavailable = true; c.status_message = "requires_sign_in"; })).not.toBe("routing");
  });
  test("a quota_blocked credential whose window has since reset is not held out by the stale flag", () => {
    expect(covering((c) => {
      c.status = "error"; c.quota_blocked = true; c.recovery_stage = "quota_blocked"; c.unavailable = true;
      c.quota = [{ window: "5h", left: 0, resets_at: Math.floor(ms(T) / 1000) - 120, observed_at: ms(T) - 60_000 }];
    })).toBe("unknown");
  });
  test("alternatives that are disabled or requires_sign_in do not make model_choice", () => {
    for (const edit of [
      (c: CredentialSnap) => { c.disabled = true; },
      (c: CredentialSnap) => { c.status = "error"; c.unavailable = true; c.status_message = "requires_sign_in"; },
      (c: CredentialSnap) => { c.status = "error"; c.unavailable = true; c.quota_blocked = true; c.recovery_stage = "quota_blocked"; },
    ]) {
      const snap = snapAt(T, (c) => { if (c.label.startsWith("claude")) edit(c); });
      expect(classifyTrace(trace("tr-2028"), snap)).toBe("genuine");
    }
  });
});

describe("I6: non-routed antigravity is not an alternative", () => {
  test("incident traces with no antigravity quota: all routed claude out -> genuine, not unknown", () => {
    const T = "2026-12-15T20:28:30Z";
    const attempts = [toExec({ execution_id: "x1", ts: "2026-12-15T20:28:40Z", provider: "claude", auth_label: "claude-a11", model: "claude-opus-5-5", failed: true, fail: { status_code: 429 } }, "t1"), toExec({ execution_id: "x2", ts: "2026-12-15T20:28:41Z", provider: "claude", auth_label: "claude-gmail", model: "claude-opus-5-5", failed: true, fail: { status_code: 429 } }, "t1")];
    const snap = snapAt(T, () => {});
    expect(snap.credentials.find((c) => c.provider === "antigravity")!.quota).toEqual([]);
    expect(classifyTrace({ model: "claude-opus-5-5", attempts }, snap)).toBe("genuine");
  });
  test("model_choice incident still resolves with antigravity covering and no reading", () => {
    expect(classifyTrace(trace("tr-2028"), snap2028)).toBe("model_choice");
  });
});

describe("quota windows past their reset", () => {
  test("exhausted window with resets_at before the failure is not 'out' (unknown, not genuine)", () => {
    const snap = snapAt("2026-12-15T20:28:30Z", (c) => {
      c.cooldowns = [];
      for (const q of c.quota) { q.left = 0; q.resets_at = Math.floor((ms("2026-12-15T20:28:30Z") - 120_000) / 1000); }
    });
    const rejection: Rejection = { log_name: "l", ts: snap.ts, endpoint: "/v1/messages", model: "claude-opus-5-5", status: 429, code: "x", message: null, session_id: null };
    // all windows expired -> unknown quota, not out
    expect(classifyTrace({ model: "claude-opus-5-5", attempts: [], rejection }, snap)).toBe("unknown");
  });
});

describe("model_cooldown rejections", () => {
  const msg = "All credentials for model claude-opus-5-5 are cooling down via provider claude (last error: usage limit)";
  const rej = (ts: number): Rejection => ({ log_name: "l", ts, endpoint: "/v1/messages", model: "claude-opus-5-5", status: 429, code: "model_cooldown", message: msg, session_id: null });
  test("out-of-date snapshot showing quota is not routing: model_cooldown proves all covering were cooling", () => {
    const r = rej(snap2028.ts);
    const res = classifyTrace({ model: "claude-opus-5-5", attempts: [], rejection: r }, snap2028);
    // Antigravity has no reading and is not routed, so it is no alternative: genuine, not unknown.
    expect(res).toBe("genuine");
  });
  test("genuine when no same-family non-covering credential has fresh quota", () => {
    const snap = snapAt("2026-12-15T20:28:30Z", (c) => {
      c.cooldowns = [];
      if (c.models.includes("claude-opus-5-5")) for (const q of c.quota) q.left = 0.5;
      else if (c.provider === "antigravity") c.quota = [{ window: "5h", left: 0, resets_at: null, observed_at: ms("2026-12-15T20:28:30Z") - 60_000 }];
    });
    expect(classifyTrace({ model: "claude-opus-5-5", attempts: [], rejection: rej(snap.ts) }, snap)).toBe("genuine");
  });
  test("model_choice when a same-family non-covering credential has fresh quota", () => {
    const snap = snapAt("2026-12-15T20:28:30Z", (c) => {
      c.cooldowns = [];
      if (c.models.includes("claude-opus-5-5")) for (const q of c.quota) q.left = 0.5;
      else if (c.provider === "antigravity") c.quota = [{ window: "5h", left: 0.9, resets_at: null, observed_at: ms("2026-12-15T20:28:30Z") - 60_000 }];
    });
    expect(classifyTrace({ model: "claude-opus-5-5", attempts: [], rejection: rej(snap.ts) }, snap)).toBe("model_choice");
  });
  test("a plain 429 without model_cooldown still reads routing from the snapshot", () => {
    const r: Rejection = { ...rej(snap2028.ts), code: "x", message: null };
    expect(classifyTrace({ model: "claude-opus-5-5", attempts: [], rejection: r }, snap2028)).toBe("routing");
  });
});

describe("R-final-2: per-model weekly windows apply only to their model", () => {
  const T = "2026-12-15T20:28:30Z";
  const obs = ms(T) - 60_000;
  const mkSnap = () =>
    snapAt(T, (c) => {
      if (c.label === "claude-a11") {
        c.models = ["claude-opus-5-5", "claude-sonnet-5-5"];
        c.quota = [
          { window: "5h", left: 0.8, resets_at: null, observed_at: obs },
          { window: "weekly", left: 0.5, resets_at: null, observed_at: obs },
          { window: "weekly:opus", left: 0, resets_at: null, observed_at: obs },
        ];
      }
    });
  test("a Sonnet 429 on b with a having quota for Sonnet is routing", () => {
    const attempts = [toExec({ execution_id: "s1", ts: "2026-12-15T20:28:40Z", provider: "claude", auth_label: "claude-gmail", model: "claude-sonnet-5-5", failed: true, fail: { status_code: 429 } }, "tr-s")];
    expect(classifyTrace({ model: "claude-sonnet-5-5", attempts }, mkSnap())).toBe("routing");
  });
  test("the same 429 on Opus is not routing (a's Opus window is exhausted)", () => {
    const attempts = [toExec({ execution_id: "s2", ts: "2026-12-15T20:28:40Z", provider: "claude", auth_label: "claude-gmail", model: "claude-opus-5-5", failed: true, fail: { status_code: 429 } }, "tr-o")];
    expect(classifyTrace({ model: "claude-opus-5-5", attempts }, mkSnap())).not.toBe("routing");
  });
});
