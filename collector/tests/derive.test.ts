import { describe, expect, test } from "bun:test";
import { accountLabel, clientLabel, modelFamily } from "../src/derive";

const T3_APP = "T3 Code/0.177.4 (Mac OS 27.3.0; arm64) unknown (T3 Code; 0.1.16)";
const T3_EXEC = "T3 Code/0.177.4 (Mac OS 27.3.0; arm64) unknown (codex_exec; 0.177.4)";

const T3_CLAUDE = "claude-cli/2.1.347 (external, t3-code, agent-sdk/0.3.321)";

type C = Parameters<typeof clientLabel>[0];
const ev = (o: Partial<C>): C => ({
  user_agent: null,
  session_id: "s1",
  parent_session_id: null,
  ...o,
});

describe("clientLabel", () => {
  const rows: [string, Partial<C>, string][] = [
    ["T3 app-server codex", { user_agent: T3_APP, originator: "T3 Code" }, "T3 · Codex"],
    ["T3 app-server codex, UA only", { user_agent: T3_APP }, "T3 · Codex"],
    ["originator only", { originator: "T3 Code" }, "T3 · Codex"],
    ["codex exec inside T3 terminal", { user_agent: T3_EXEC }, "codex CLI"],
    ["plain codex_cli_rs", { user_agent: "codex_cli_rs/0.50.0 (Mac OS; arm64) iTerm" }, "codex CLI"],
    ["codex_exec plain", { user_agent: "foo (codex_exec; 1.0)" }, "codex CLI"],
    ["live T3 claude", { user_agent: T3_CLAUDE }, "T3 · Claude"],
    ["live T3 claude with parent", { user_agent: T3_CLAUDE, session_id: "a", parent_session_id: "b" }, "T3 · sub-agent"],
    ["live T3 claude same parent", { user_agent: T3_CLAUDE, session_id: "a", parent_session_id: "a" }, "T3 · Claude"],
    ["claude (external, cli) stays claude CLI", { user_agent: "claude-cli/2.1.347 (external, cli)" }, "claude CLI"],
    ["T3 claude sdk-ts", { user_agent: "claude-cli/2.1.0 (external, sdk-ts)" }, "T3 · Claude"],
    ["claude sdk-cli (claude -p)", { user_agent: "claude-cli/2.1.0 (external, sdk-cli)" }, "claude CLI"],
    ["claude other entrypoint", { user_agent: "claude-cli/2.1.0 (external, sdk-py)" }, "claude CLI"],
    ["aws sdk is other", { user_agent: "aws-sdk-js/3.600.0" }, "other"],
    [
      "aws sdk with parent is other",
      { user_agent: "aws-sdk-js/3.600.0", session_id: "a", parent_session_id: "b" },
      "other",
    ],
    ["plain claude", { user_agent: "claude-cli/2.1.0 (external, cli)" }, "claude CLI"],
    [
      "sub-agent wins on T3 UA",
      { user_agent: T3_APP, session_id: "a", parent_session_id: "b" },
      "T3 · sub-agent",
    ],
    [
      "sub-agent on T3 claude",
      { user_agent: "claude-cli/2.1.0 (external, sdk-ts)", session_id: "a", parent_session_id: "b" },
      "T3 · sub-agent",
    ],
    [
      "parent == session is not a sub-agent",
      { user_agent: T3_APP, session_id: "a", parent_session_id: "a" },
      "T3 · Codex",
    ],
    ["empty parent is not a sub-agent", { user_agent: T3_APP, parent_session_id: "" }, "T3 · Codex"],
    ["curl", { user_agent: "curl/8.7.1" }, "other"],
    ["unknown", { user_agent: "Mozilla/5.0" }, "other"],
    ["null UA", { user_agent: null }, "other"],
    ["empty UA", { user_agent: "" }, "other"],
  ];
  for (const [name, input, want] of rows) {
    test(name, () => expect(clientLabel(ev(input))).toBe(want as ReturnType<typeof clientLabel>));
  }
});

describe("modelFamily", () => {
  const rows: [string, string | undefined, string][] = [
    ["claude-opus-4-5", undefined, "claude"],
    ["gpt-5.1-codex", undefined, "gpt"],
    ["o3-mini", undefined, "gpt"],
    ["o1", undefined, "gpt"],
    ["o4-mini", undefined, "gpt"],
    ["codex-mini-latest", undefined, "gpt"],
    ["gemini-2.5-pro", undefined, "gemini"],
    ["mystery", undefined, "other"],
    ["", undefined, "other"],
    ["mystery", "anthropic", "claude"],
    ["mystery", "claude", "claude"],
    ["mystery", "openai", "gpt"],
    ["mystery", "codex", "gpt"],
    ["gemini-3-pro", "antigravity", "gemini"],
    ["mystery", "antigravity", "other"],
    ["claude-sonnet-4", "openai", "claude"],
  ];
  for (const [m, p, want] of rows) {
    test(`${m || "(empty)"} / ${p ?? "-"}`, () => expect(modelFamily(m, p)).toBe(want as ReturnType<typeof modelFamily>));
  }
});

describe("accountLabel", () => {
  const rows: [Parameters<typeof accountLabel>[0], string][] = [
    [{ provider: "claude", email: "a11abc@example.net" }, "Claude a11…"],
    [{ provider: "codex", email: "b22xyz@example.org" }, "Codex b22…"],
    [{ provider: "claude", email: "someone@gmail.com" }, "Claude gmail"],
    [{ provider: "codex", email: "Someone@GMAIL.com" }, "Codex gmail"],
    [{ provider: "antigravity", email: "someone@gmail.com" }, "Antigravity"],
    [{ provider: "antigravity" }, "Antigravity"],
    [{ provider: "claude", label: "work" }, "Claude work"],
    [{ provider: "claude", label: "a@b.com", email: "a11abc@x.com" }, "Claude a11…"],
    [{ provider: "claude", label: "a@b.com" }, "Claude a…"],
    [{ provider: "claude" }, "Claude"],
    [{ provider: "codex", email: "ab@x.com" }, "Codex ab…"],
    [{ provider: "claude", label: "Claude gmail" }, "Claude gmail"],
    [{ provider: "claude", label: "Claude a11…" }, "Claude a11…"],
    [{ provider: "codex", label: "Codex b22…" }, "Codex b22…"],
    [{ provider: "codex", label: "Codex gmail" }, "Codex gmail"],
  ];
  test("prefixed label bearing an email is still masked", () => {
    const got = accountLabel({ provider: "claude", label: "Claude a@b.com" });
    expect(got).not.toContain("@");
    expect(got).not.toContain("a@b.com");
  });
  for (const [input, want] of rows) {
    test(JSON.stringify(input), () => {
      const got = accountLabel(input);
      expect(got).toBe(want);
      if (input.email) expect(got).not.toContain(input.email);
      expect(got).not.toContain("@");
    });
  }
});
