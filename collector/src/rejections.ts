import type { Db, Rejection } from './db';
import type { ProxyApi } from './proxyApi';
import { cleanHeader, redactEmails, redactTokens } from './scrub';

const MAX_BODY_CHARS = 2_000_000;
const MESSAGE_MAX_CHARS = 500;

export const REJECTION_POLL_MS = 15000;

const ERRORS_PATH = '/observability/logs/errors';

function header(text: string, name: string): string | null {
  const m = new RegExp(`^${name}:[ \\t]*(.+?)[ \\t]*$`, 'im').exec(text);
  return m ? m[1]! : null;
}

/** Section text between a `=== NAME ===` marker and the next marker (or end). */
function section(text: string, name: string): string | null {
  const m = new RegExp(`^=== ${name} ===[ \\t]*\\r?\\n`, 'm').exec(text);
  if (!m) return null;
  const rest = text.slice(m.index + m[0].length);
  const next = /^=== [A-Z][A-Z0-9 ]* ===[ \t]*$/m.exec(rest);
  return next ? rest.slice(0, next.index) : rest;
}

function scrubMessage(m: string): string {
  const red = redactEmails(redactTokens(m));
  return red.length > MESSAGE_MAX_CHARS ? red.slice(0, MESSAGE_MAX_CHARS) : red;
}

/**
 * Parses a zero-attempt rejection log. Reads only header lines, the request body's top-level
 * "model" string, and the final RESPONSE error object. Returns null if upstream attempts exist.
 */
export function parseErrorLog(name: string, text: string): Rejection | null {
  if (/^=== API REQUEST/m.test(text)) return null;

  const info = section(text, 'REQUEST INFO') ?? '';
  const endpoint = header(info, 'URL');
  const tsRaw = header(info, 'Timestamp');
  const ts = tsRaw ? Date.parse(tsRaw) : NaN;

  const headers = section(text, 'HEADERS') ?? '';
  let session = header(headers, 'Session-Id');
  if (!session) {
    const meta = header(headers, 'X-Codex-Turn-Metadata');
    const m = meta ? /"session_id"\s*:\s*"([^"]+)"/.exec(meta) : null;
    session = m ? m[1]! : null;
  }

  const resp = section(text, 'RESPONSE') ?? '';
  const statusM = /^Status:[ \t]*(\d+)/m.exec(resp);
  const status = statusM ? Number(statusM[1]) : null;
  let code: string | null = null;
  let message: string | null = null;
  const bodyIdx = resp.search(/^Body:[ \t]*\r?$/m);
  if (bodyIdx >= 0) {
    const json = resp.slice(resp.indexOf('\n', bodyIdx) + 1).trim();
    try {
      const err = (JSON.parse(json) as { error?: Record<string, unknown> }).error;
      if (err && typeof err === 'object') {
        const c = err.code ?? err.type;
        code = typeof c === 'string' ? c : null;
        message = typeof err.message === 'string' ? err.message : null;
      }
    } catch {
      // unparseable body: keep status only
    }
  }

  let model: string | null = null;
  const body = section(text, 'REQUEST BODY');
  if (body && body.length <= MAX_BODY_CHARS) {
    try {
      const obj: unknown = JSON.parse(body);
      const m = obj && typeof obj === 'object' ? (obj as { model?: unknown }).model : undefined;
      if (typeof m === 'string' && m) model = m;
    } catch {
      // not valid JSON: fall back to the error message
    }
  }
  if (!model && message) {
    const mm = /for model (\S+)/.exec(message) ?? /model (\S+) are cooling down/.exec(message);
    if (mm) model = mm[1]!;
  }

  return {
    log_name: name,
    ts: Number.isNaN(ts) ? 0 : ts,
    endpoint,
    model,
    status,
    code,
    message: message === null ? null : scrubMessage(message),
    session_id: session,
    user_agent: cleanHeader(header(headers, 'User-Agent')),
    originator: cleanHeader(header(headers, 'Originator')),
  };
}

const skipped = new WeakMap<Db, Set<string>>();
const WARN_EVERY_MS = 3_600_000;
const lastWarn = new WeakMap<Db, Map<string, number>>();

/** Fetches unseen error logs and stores zero-attempt rejections. Returns the number newly inserted. */
export async function pollRejections(api: ProxyApi, db: Db, now: () => number = Date.now): Promise<number> {
  const list = await api.get<{ files?: { name: string }[] }>(ERRORS_PATH);
  let skip = skipped.get(db);
  if (!skip) skipped.set(db, (skip = new Set()));
  let inserted = 0;
  for (const f of list.files ?? []) {
    if (skip.has(f.name) || db.hasRejection(f.name)) continue;
    try {
      const text = await api.getText(`${ERRORS_PATH}/${encodeURIComponent(f.name)}`);
      const r = parseErrorLog(f.name, text);
      if (!r) {
        skip.add(f.name);
        continue;
      }
      if (db.insertRejection(r)) inserted++;
    } catch (e) {
      // Isolate per file; retried next poll. Message only (never the request headers/key).
      // Rate-limited per log name so a permanently failing log is not re-warned every poll.
      let warned = lastWarn.get(db);
      if (!warned) lastWarn.set(db, (warned = new Map()));
      const t = now();
      if (t - (warned.get(f.name) ?? -Infinity) >= WARN_EVERY_MS) {
        warned.set(f.name, t);
        console.warn(`rejections: skipping ${f.name}: ${e instanceof Error ? e.message : 'error'}`);
      }
    }
  }
  return inserted;
}
