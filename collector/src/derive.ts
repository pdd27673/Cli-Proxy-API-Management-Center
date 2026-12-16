export type ClientLabel =
  | "T3 · Codex"
  | "T3 · Claude"
  | "T3 · sub-agent"
  | "claude CLI"
  | "codex CLI"
  | "other";

export interface ClientInput {
  user_agent: string | null;
  session_id: string | null;
  parent_session_id: string | null;
  originator?: string | null;
}

export interface ClientRule {
  test: (e: ClientInput, ua: string) => boolean;
  label: ClientLabel;
}

const isT3 = (e: ClientInput, ua: string) =>
  ua.startsWith("T3 Code/") ||
  /^t3 code$/i.test(e.originator ?? "") ||
  isT3Claude(ua);

const isT3Claude = (ua: string) =>
  ua.startsWith("claude-cli/") && (ua.includes("t3-code") || ua.includes("sdk-ts"));

// First match wins.
// Verified live: T3 app-server UA, `codex exec` in a T3 terminal, and T3-launched Claude
// (`claude-cli/2.1.347 (external, t3-code, agent-sdk/0.3.321)`).
// Assumed (unverified): codex_cli_rs/ prefix and the sdk-ts entrypoint.
export const CLIENT_RULES: ClientRule[] = [
  {
    label: "T3 · sub-agent",
    test: (e, ua) => !!e.parent_session_id && e.parent_session_id !== e.session_id && isT3(e, ua),
  },
  { label: "T3 · Claude", test: (_e, ua) => isT3Claude(ua) },
  { label: "codex CLI", test: (_e, ua) => /\(codex_exec;|codex_cli/.test(ua) },
  { label: "T3 · Codex", test: (e, ua) => isT3(e, ua) },
  { label: "claude CLI", test: (_e, ua) => ua.startsWith("claude-cli/") },
];

export function clientLabel(e: ClientInput): ClientLabel {
  const ua = e.user_agent ?? "";
  for (const r of CLIENT_RULES) if (r.test(e, ua)) return r.label;
  return "other";
}

export type ModelFamily = "claude" | "gpt" | "gemini" | "other";

export function modelFamily(model: string, provider?: string): ModelFamily {
  const m = (model ?? "").toLowerCase();
  if (m.startsWith("claude")) return "claude";
  if (/^(gpt|codex)-/.test(m) || /^o[134](-|$)/.test(m)) return "gpt";
  if (m.startsWith("gemini")) return "gemini";
  const p = (provider ?? "").toLowerCase();
  if (p === "anthropic" || p === "claude") return "claude";
  if (p === "openai" || p === "codex") return "gpt";
  if (p === "antigravity" && m.includes("gemini")) return "gemini";
  return "other";
}

const PROVIDER_NAMES: Record<string, string> = {
  claude: "Claude",
  anthropic: "Claude",
  codex: "Codex",
  openai: "Codex",
  antigravity: "Antigravity",
};

function titleCase(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s;
}

export function accountLabel(c: { provider: string; email?: string; label?: string }): string {
  const key = (c.provider ?? "").toLowerCase();
  const name = PROVIDER_NAMES[key] ?? titleCase(c.provider ?? "");
  if (key === "antigravity") return "Antigravity";
  const label = c.label?.trim();
  // Idempotent: a label already produced by accountLabel keeps its provider prefix.
  if (label && !label.includes("@") && (label === name || label.startsWith(`${name} `))) return label;
  if (label && !label.includes("@")) return `${name} ${label}`;
  const addr = c.email?.trim() || label;
  if (!addr) return name;
  const at = addr.lastIndexOf("@");
  const local = at >= 0 ? addr.slice(0, at) : addr;
  const domain = at >= 0 ? addr.slice(at + 1).toLowerCase() : "";
  if (domain === "gmail.com") return `${name} gmail`;
  return `${name} ${local.slice(0, 3)}…`;
}
