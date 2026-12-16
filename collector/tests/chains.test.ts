import { describe, expect, test } from "bun:test";
import { chains } from "../src/chains";
import type { CredentialSnap, Snapshot } from "../src/db";
import fixture from "./fixtures/incident-2026-12-15.json";
import { freshDb, mkExec } from "./helpers";

const ms = (iso: string) => Date.parse(iso);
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
const snap: Snapshot = { ts: ms(fixture.snapshot_2028.ts), credentials: fixture.snapshot_2028.credentials.map(toCred) };
const now = snap.ts;

function dbWithTraffic() {
  const db = freshDb();
  db.insertExecution(mkExec({ ts: now - 3600_000, model: "claude-opus-5-5" }));
  db.insertExecution(mkExec({ ts: now - 3000_000, model: "claude-opus-5-5" }));
  db.insertExecution(mkExec({ ts: now - 2000_000, model: "claude-opus-5-5-medium", provider: "antigravity" }));
  db.insertExecution(mkExec({ ts: now - 2000_000, model: "gpt-6.3-astra", provider: "codex", auth_id: "a-codex-b22" }));
  db.insertExecution(mkExec({ ts: now - 1000_000, model: "gpt-6.3-astra", provider: "codex", auth_id: "a-codex-b22" }));
  return db;
}

const lane = (c: ReturnType<typeof chains>, f: string) => c.families.find((x) => x.family === f)!;

describe("chains on the incident fixture", () => {
  const c = chains(snap, dbWithTraffic(), now);
  test("only claude and gpt lanes; models from most-requested 24h", () => {
    expect(c.families.map((f) => f.family)).toEqual(["claude", "gpt"]);
    expect(lane(c, "claude").model).toBe("claude-opus-5-5");
    expect(lane(c, "gpt").model).toBe("gpt-6.3-astra");
    expect(lane(c, "claude").endsWith).toBe(429);
  });
  test("claude: a11 serving then gmail next", () => {
    const n = lane(c, "claude").nodes;
    expect(n.map((x) => x.state)).toEqual(["serving", "next"]);
    expect(n[0]!.label).toContain("a11");
    expect(n[1]!.label).toContain("gmail");
    expect(lane(c, "claude").allOut).toBe(false);
    expect(lane(c, "claude").earliestReset).toBeNull();
  });
  test("gpt: b22 serving, codex gmail out until 00:35", () => {
    const n = lane(c, "gpt").nodes;
    expect(n[0]!.state).toBe("serving");
    expect(n[0]!.label).toContain("b22");
    expect(n[1]!.state).toBe("out");
    expect(n[1]!.outUntil).toBe(ms("2026-12-16T00:35:00Z"));
  });
  test("narrower lists opus-medium (antigravity only); antigravity never in a lane", () => {
    const nar = lane(c, "claude").narrower;
    expect(nar).toEqual([{ model: "claude-opus-5-5-medium", accounts: ["Antigravity"] }]);
    for (const f of c.families) for (const n of f.nodes) expect(n.label).not.toContain("Antigravity");
  });
  test("antigravity limits object", () => {
    expect(c.antigravity.note).toBe("Gemini via T3 · not routed");
    expect(Array.isArray(c.antigravity.quota)).toBe(true);
  });
  test("warning appears when <=1 account left", () => {
    expect(lane(c, "claude").warning).toBeNull();
    expect(lane(c, "gpt").warning).toEqual({ accountsLeft: 1, minutesAtPace: null });
  });
});

describe("allOut and forecast", () => {
  const t0 = now;
  const outSnap = (): Snapshot => {
    const s: Snapshot = JSON.parse(JSON.stringify(snap));
    s.ts = t0;
    for (const cr of s.credentials.filter((x) => x.provider === "claude")) {
      cr.quota = [{ window: "5h", left: 0, resets_at: null, observed_at: t0 }];
    }
    const [a, b] = s.credentials.filter((x) => x.provider === "claude");
    a!.quota[0]!.resets_at = Math.floor((t0 + 5 * 60_000) / 1000);
    b!.quota[0]!.resets_at = Math.floor((t0 + 8 * 60_000) / 1000);
    return s;
  };
  test("earliestReset is the earlier of t+5 and t+8", () => {
    const l = lane(chains(outSnap(), dbWithTraffic(), t0), "claude");
    expect(l.allOut).toBe(true);
    expect(l.earliestReset!.at).toBe(Math.floor((t0 + 5 * 60_000) / 1000) * 1000);
    expect(l.earliestReset!.account).toContain("a11");
    expect(l.nodes.every((n) => n.state === "out")).toBe(true);
    expect(l.warning).toEqual({ accountsLeft: 0, minutesAtPace: null });
  });
  test("minutesAtPace from the serving account's 5h burn over 30 min", () => {
    const db = dbWithTraffic();
    const at = (min: number, left: number): Snapshot => {
      const s: Snapshot = JSON.parse(JSON.stringify(snap));
      s.ts = t0 - min * 60_000;
      for (const cr of s.credentials) cr.quota.forEach((q) => (q.observed_at = s.ts));
      s.credentials.find((x) => x.auth_index === "a-claude-gmail")!.cooldowns = [{ model_key: "claude-opus-5-5", retry_at: t0 + 3600_000 }];
      s.credentials.find((x) => x.auth_index === "a-claude-a11")!.quota[0]!.left = left;
      return s;
    };
    for (const [m, l] of [[30, 0.9], [20, 0.8], [10, 0.7]] as const) db.insertSnapshot(at(m, l));
    const cur = at(0, 0.6);
    db.insertSnapshot(cur);
    // 0.3 consumed in 30 min => 0.01/min; 0.6 left => 60 min
    const l = lane(chains(cur, db, t0), "claude");
    expect(l.nodes.map((n) => n.state)).toEqual(["serving", "out"]);
    expect(l.warning!.accountsLeft).toBe(1);
    expect(l.warning!.minutesAtPace).toBeCloseTo(60, 5);
  });
});

describe("I2: earliestReset uses each account's actual back-time", () => {
  test("A 5h out +1h but weekly out +5d, B cooling +2h -> B at +2h", () => {
    const t0 = now;
    const s: Snapshot = JSON.parse(JSON.stringify(snap));
    s.ts = t0;
    const [a, b] = s.credentials.filter((x) => x.provider === "claude");
    a!.cooldowns = [];
    a!.quota = [
      { window: "5h", left: 0, resets_at: Math.floor((t0 + 3600_000) / 1000), observed_at: t0 },
      { window: "weekly", left: 0, resets_at: Math.floor((t0 + 5 * 86_400_000) / 1000), observed_at: t0 },
    ];
    b!.quota = [];
    b!.cooldowns = [{ model_key: "claude-opus-5-5", retry_at: t0 + 2 * 3600_000 }];
    const l = lane(chains(s, dbWithTraffic(), t0), "claude");
    expect(l.allOut).toBe(true);
    expect(l.earliestReset!.at).toBe(t0 + 2 * 3600_000);
    expect(l.earliestReset!.account).toBe(chains(s, dbWithTraffic(), t0).families[0]!.nodes.find((n) => n.outUntil === t0 + 2 * 3600_000)!.label);
  });
});

describe("outUntil with cooldown and exhausted quota", () => {
  test("takes the later of cooldown retry_at and quota reset", () => {
    const s: Snapshot = JSON.parse(JSON.stringify(snap));
    const cg = s.credentials.find((x) => x.auth_index === "a-codex-gmail")!;
    cg.quota[0]!.resets_at = Math.floor((now + 9 * 3600_000) / 1000);
    const n = lane(chains(s, dbWithTraffic(), now), "gpt").nodes[1]!;
    expect(n.outUntil).toBe(Math.floor((now + 9 * 3600_000) / 1000) * 1000);
  });
});

describe("chains account labels", () => {
  test("no doubled provider word", () => {
    const pre = { ...snap, credentials: snap.credentials.map((x) => ({ ...x, label: x.auth_id.includes("gmail") ? `${x.provider === "codex" ? "Codex" : "Claude"} gmail` : x.label })) };
    const c = chains(pre, dbWithTraffic(), now);
    const labels = c.families.flatMap((f) => f.nodes.map((n) => n.label));
    expect(labels.length).toBeGreaterThan(0);
    for (const l of labels) expect(l).not.toMatch(/^(Claude|Codex) \1/);
    expect(labels).toContain("Claude gmail");
  });
});

describe("quota windows whose reset has passed", () => {
  const claudeAt = (mut: (cr: CredentialSnap) => void, t = now): Snapshot => {
    const s: Snapshot = JSON.parse(JSON.stringify(snap));
    s.ts = t;
    for (const cr of s.credentials.filter((x) => x.provider === "claude")) {
      cr.cooldowns = [];
      cr.unavailable = false;
      cr.quota = [{ window: "5h", left: 0, resets_at: Math.floor((t - 2 * 60_000) / 1000), observed_at: t - 5 * 60_000 }];
      mut(cr);
    }
    return s;
  };
  test("an exhausted 5h window whose resets_at has passed is not out", () => {
    const l = lane(chains(claudeAt(() => {}), dbWithTraffic(), now), "claude");
    expect(l.nodes.map((n) => n.state)).toEqual(["serving", "next"]);
    expect(l.allOut).toBe(false);
  });
  test("the lane's only out reason being a past reset is not allOut, even when the proxy flags unavailable", () => {
    const l = lane(chains(claudeAt((cr) => { cr.unavailable = true; }), dbWithTraffic(), now), "claude");
    expect(l.allOut).toBe(false);
    expect(l.nodes.every((n) => n.state !== "out")).toBe(true);
  });
  test("an expired exhausted window is reported as unknown, never 0 left", () => {
    const l = lane(chains(claudeAt(() => {}), dbWithTraffic(), now), "claude");
    expect(l.nodes[0]!.quota[0]!.left).toBeNull();
  });
  test("a fresh unexpired 5h at 0 is never serving", () => {
    const s = claudeAt((cr) => { cr.quota[0]!.resets_at = Math.floor((now + 60 * 60_000) / 1000); cr.quota[0]!.observed_at = now; });
    const l = lane(chains(s, dbWithTraffic(), now), "claude");
    expect(l.nodes.map((n) => n.state)).toEqual(["out", "out"]);
    expect(l.allOut).toBe(true);
  });
  test("real proxy shapes: only a quota-only block is lifted by a past reset", () => {
    const run = (mut: (cr: CredentialSnap) => void) =>
      lane(chains(claudeAt((cr) => { cr.unavailable = true; mut(cr); }), dbWithTraffic(), now), "claude");
    const quotaBlocked = (cr: CredentialSnap) => { cr.status = "error"; cr.quota_blocked = true; cr.recovery_stage = "quota_blocked"; cr.disabled = false; };
    expect(run(quotaBlocked).allOut).toBe(false);
    expect(run((cr) => { quotaBlocked(cr); cr.status_message = "cooldown"; }).allOut).toBe(false);
    expect(run((cr) => { quotaBlocked(cr); cr.status_message = "invalid_grant"; }).allOut).toBe(true);
    expect(run((cr) => { quotaBlocked(cr); cr.disabled = true; }).allOut).toBe(true);
    expect(run((cr) => { quotaBlocked(cr); cr.status = "disabled"; }).allOut).toBe(true);
    expect(run((cr) => { cr.status = "error"; cr.quota_blocked = false; cr.recovery_stage = "requires_sign_in"; }).allOut).toBe(true);
    expect(run((cr) => { cr.status = "error"; cr.status_message = "unauthorized"; }).allOut).toBe(true);
    expect(run((cr) => { cr.status = "active"; cr.recovery_stage = "renewal_verified"; cr.quota_blocked = false; }).allOut).toBe(false);
    expect(run((cr) => { cr.status = "active"; cr.disabled = true; }).allOut).toBe(true);
  });
});

describe("R-final-2: lanes evaluate per-model windows for their own model", () => {
  const build = (): Snapshot => {
    const s: Snapshot = JSON.parse(JSON.stringify(snap));
    const a = s.credentials.find((x) => x.auth_index === "a-claude-a11")!;
    a.models = ["claude-opus-5-5", "claude-sonnet-5-5"];
    a.cooldowns = [];
    a.quota = [
      { window: "5h", left: 0.8, resets_at: null, observed_at: now },
      { window: "weekly", left: 0.5, resets_at: null, observed_at: now },
      { window: "weekly:opus", left: 0, resets_at: Math.floor((now + 3600_000) / 1000), observed_at: now },
    ];
    return s;
  };
  const claudeLane = (model: string) => {
    const db = freshDb();
    db.insertExecution(mkExec({ ts: now - 1000, model }));
    return lane(chains(build(), db, now), "claude");
  };
  test("Opus lane shows a as out, Sonnet lane does not", () => {
    const opus = claudeLane("claude-opus-5-5");
    expect(opus.nodes.find((n) => n.label.includes("a11"))!.state).toBe("out");
    const sonnet = claudeLane("claude-sonnet-5-5");
    expect(sonnet.model).toBe("claude-sonnet-5-5");
    expect(sonnet.nodes.find((n) => n.label.includes("a11"))!.state).not.toBe("out");
  });
});
