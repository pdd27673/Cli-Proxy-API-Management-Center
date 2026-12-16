export interface StoredExecution {
  execution_id: string;
  trace_id: string | null;
  /** epoch ms */
  ts: number;
  provider: string | null;
  auth_id: string | null;
  auth_index: string | null;
  model: string | null;
  alias: string | null;
  response_model: string | null;
  endpoint: string | null;
  session_id: string | null;
  parent_session_id: string | null;
  user_agent: string | null;
  latency_ms: number | null;
  ttft_ms: number | null;
  /** 0 or 1 */
  failed: number;
  fail_status: number | null;
  fail_code: string | null;
  fail_body: string | null;
  retry_after_ms: number | null;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cached_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  reasoning_effort: string | null;
  service_tier: string | null;
  cost_details_json: string | null;
  raw_json: string;
}

/** Keys removed at any depth, so they never reach columns or raw_json. */
const FORBIDDEN_KEYS = new Set([
  'api_key',
  'access_token_sha256',
  'client_ip',
  'resolved_client_ip',
  'x_forwarded_for',
  'response_headers',
]);

export const FAIL_BODY_MAX_BYTES = 2048;

const TOKEN_PATTERNS: RegExp[] = [
  /eyJ[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){1,2}/g, // JWT-like
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /sk-[A-Za-z0-9_-]{8,}/g,
];

export function redactTokens(s: string): string {
  let out = s;
  for (const re of TOKEN_PATTERNS) out = out.replace(re, '[redacted]');
  return out;
}

const EMAIL_RE = /[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[A-Za-z]{2,}/g;

/** Replaces email-shaped strings; error text must not carry account identities. */
export function redactEmails(s: string): string {
  return s.replace(EMAIL_RE, '[email]');
}

/** Redact first, then truncate on a UTF-8 boundary, so a cut can never leave a partial secret. */
export function scrubFailBody(body: string): string {
  const redacted = redactEmails(redactTokens(body));
  const bytes = new TextEncoder().encode(redacted);
  if (bytes.length <= FAIL_BODY_MAX_BYTES) return redacted;
  // fatal:false drops a trailing partial sequence as U+FFFD; trim it off.
  const cut = new TextDecoder('utf-8').decode(bytes.subarray(0, FAIL_BODY_MAX_BYTES));
  return cut.replace(/�+$/, '');
}

function strip(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(strip);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      if (!FORBIDDEN_KEYS.has(k)) out[k] = strip(val);
    }
    return out;
  }
  return v;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;
const int0 = (v: unknown): number => num(v) ?? 0;

/** Returns null when the record is unusable (not an object, no execution_id, bad timestamp). */
export function scrubRecord(raw: unknown): StoredExecution | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const clean = strip(raw) as Record<string, unknown>;

  const executionId = str(clean.execution_id);
  if (!executionId) return null;
  const ts = typeof clean.timestamp === 'string' ? Date.parse(clean.timestamp) : NaN;
  if (!Number.isFinite(ts)) return null;

  const tokens = (clean.tokens && typeof clean.tokens === 'object' ? clean.tokens : {}) as Record<
    string,
    unknown
  >;
  const fail = (clean.fail && typeof clean.fail === 'object' ? clean.fail : {}) as Record<
    string,
    unknown
  >;

  let failBody: string | null = null;
  if (typeof fail.body === 'string' && fail.body !== '') {
    failBody = scrubFailBody(fail.body);
    fail.body = failBody; // keep raw_json consistent with the scrubbed column
  }
  const retryNs = num(fail.retry_after_ns);

  const cost = clean.cost_details;
  return {
    execution_id: executionId,
    trace_id: str(clean.trace_id),
    ts,
    provider: str(clean.provider),
    auth_id: str(clean.auth_id),
    auth_index: str(clean.auth_index),
    model: str(clean.model),
    alias: str(clean.alias),
    response_model: str(clean.response_model),
    endpoint: str(clean.endpoint),
    session_id: str(clean.session_id),
    parent_session_id: str(clean.parent_session_id),
    user_agent: cleanHeader(str(clean.user_agent)),
    latency_ms: num(clean.latency_ms),
    ttft_ms: num(clean.ttft_ms),
    failed: clean.failed === true ? 1 : 0,
    fail_status: num(fail.status_code),
    fail_code: str(fail.code),
    fail_body: failBody,
    retry_after_ms: retryNs === null ? null : Math.round(retryNs / 1e6),
    input_tokens: int0(tokens.input_tokens),
    output_tokens: int0(tokens.output_tokens),
    reasoning_tokens: int0(tokens.reasoning_tokens),
    cached_tokens: int0(tokens.cached_tokens),
    cache_read_tokens: int0(tokens.cache_read_tokens),
    cache_creation_tokens: int0(tokens.cache_creation_tokens),
    reasoning_effort: str(clean.reasoning_effort),
    service_tier: str(clean.service_tier),
    cost_details_json: cost && typeof cost === 'object' ? JSON.stringify(cost) : null,
    raw_json: JSON.stringify(clean),
  };
}

/** Removes ASCII control characters (0x00-0x1f, 0x7f). */
export function stripControlChars(v: string): string {
  let out = '';
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c >= 0x20 && c !== 0x7f) out += v[i];
  }
  return out;
}

/** True if the string contains any ASCII control character (0x00-0x1f, 0x7f). */
export function hasControlChars(v: string): boolean {
  return stripControlChars(v) !== v;
}

/** Strips control chars and caps length (200) for stored client-identifying header values. */
export function cleanHeader(v: string | null): string | null {
  if (v === null) return null;
  const out = stripControlChars(v).slice(0, 200);
  return out === '' ? null : out;
}
