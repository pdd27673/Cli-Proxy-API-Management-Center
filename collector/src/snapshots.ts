import type { CredentialSnap, Snapshot } from './db';
import type { ProxyApi } from './proxyApi';
import { accountLabel } from './derive';
import { accountIdsFor, pruneQuotaCache, type QuotaCache } from './quota';

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));

/** retry_at as epoch ms from ISO string / epoch s / epoch ms; null if unusable. */
export function parseRetryAt(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  if (typeof v === 'string' && v.trim() !== '') {
    if (!Number.isNaN(Number(v))) return parseRetryAt(Number(v));
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

function accountIdFromJwt(jwt: string): string {
  try {
    const part = jwt.split('.')[1];
    if (!part) return '';
    const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as unknown;
    const auth = isRec(payload) ? payload['https://api.openai.com/auth'] : null;
    return isRec(auth) ? str(auth.chatgpt_account_id) : '';
  } catch {
    return '';
  }
}

/** Mirrors the panel's resolveCodexChatgptAccountId; returns only the account id. */
export function resolveChatgptAccountId(f: Rec): string {
  const idTok = (o: unknown) => (isRec(o) ? o.id_token : undefined);
  const objs = [f, isRec(f.metadata) ? f.metadata : null, isRec(f.attributes) ? f.attributes : null];
  for (const o of objs) {
    const t = idTok(o);
    if (isRec(t)) {
      const id = str(t.chatgpt_account_id ?? t.chatgptAccountId).trim();
      if (id) return id;
    }
  }
  for (const o of objs) {
    if (!o) continue;
    const id = str(o.chatgpt_account_id ?? o.chatgptAccountId).trim();
    if (id) return id;
  }
  for (const o of objs) {
    const t = idTok(o);
    if (typeof t === 'string') {
      const id = accountIdFromJwt(t);
      if (id) return id;
    }
  }
  return '';
}

function modelIds(res: unknown): string[] {
  const list = Array.isArray(res) ? res : isRec(res) && Array.isArray(res.models) ? res.models : [];
  const ids: string[] = [];
  for (const m of list) {
    const id = typeof m === 'string' ? m : isRec(m) ? str(m.id ?? m.name) : '';
    if (id) ids.push(id);
  }
  return ids;
}

/** Keeps only a short machine code (e.g. invalid_grant); free text is dropped, never stored. */
const statusCode = (v: unknown): string => {
  const t = str(v).trim().toLowerCase();
  return /^[a-z][a-z_]{0,39}$/.test(t) ? t : '';
};

/**
 * Antigravity is never polled upstream; this only reads what the proxy already reports passively
 * on the credential (`quota` and `model_quotas` entries carrying a remaining fraction), each
 * stamped with its own `observed_at`. Entries without a usable fraction or timestamp are ignored.
 */
export function passiveQuota(f: Rec): CredentialSnap['quota'] {
  const out: CredentialSnap['quota'] = [];
  const read = (window: string, v: unknown) => {
    if (!isRec(v)) return;
    const frac = Number(v.remaining_fraction ?? v.remainingFraction);
    const observed = parseRetryAt(v.observed_at);
    if (v.remaining_fraction == null && v.remainingFraction == null) return;
    if (!Number.isFinite(frac) || observed === null) return;
    const reset = parseRetryAt(v.reset_time ?? v.resetTime ?? v.resets_at);
    out.push({
      window,
      left: Math.min(1, Math.max(0, frac)),
      resets_at: reset === null ? null : Math.floor(reset / 1000),
      observed_at: observed,
    });
  };
  read('quota', f.quota);
  if (isRec(f.model_quotas)) {
    for (const [model, v] of Object.entries(f.model_quotas)) read(statusCode(model) || model.slice(0, 80), v);
  }
  return out;
}

const MODEL_CACHE_TTL_MS = 10 * 60_000;
const modelsByCache = new WeakMap<QuotaCache, Map<string, { models: string[]; updatedAt: string; fetchedAt: number }>>();
function modelsFor(cache: QuotaCache) {
  let m = modelsByCache.get(cache);
  if (!m) modelsByCache.set(cache, (m = new Map()));
  return m;
}

/** Builds a snapshot from the proxy's credential list. Copies only the fields CredentialSnap needs. */
export async function takeSnapshot(
  api: ProxyApi,
  quotaCache: QuotaCache,
  now: () => number = Date.now
): Promise<Snapshot> {
  const list = await api.get<{ files?: unknown[] }>('/credentials');
  const credentials: CredentialSnap[] = [];
  const modelCache = modelsFor(quotaCache);
  const t = now();
  for (const f of Array.isArray(list?.files) ? list.files : []) {
    if (!isRec(f)) continue;
    const id = str(f.id);
    const authIndex = str(f.auth_index);
    if (!authIndex) continue;
    const provider = str(f.provider);
    const updatedAt = str(f.updated_at ?? f.modtime);
    const cached = modelCache.get(authIndex);
    let models: string[];
    if (cached && cached.updatedAt === updatedAt && t - cached.fetchedAt < MODEL_CACHE_TTL_MS) {
      models = cached.models;
    } else {
      try {
        models = modelIds(await api.get(`/credentials/models?name=${encodeURIComponent(id)}`));
        modelCache.set(authIndex, { models, updatedAt, fetchedAt: t });
      } catch {
        models = cached?.models ?? [];
      }
    }
    const cooldowns: CredentialSnap['cooldowns'] = [];
    for (const cd of Array.isArray(f.cooldowns) ? f.cooldowns : []) {
      if (!isRec(cd)) continue;
      const retry = parseRetryAt(cd.retry_at);
      if (retry === null) continue;
      const status = Number(cd.http_status);
      cooldowns.push({
        model_key: str(cd.model_key),
        retry_at: retry,
        reason: statusCode(cd.reason),
        ...(Number.isInteger(status) && status >= 100 && status < 600 ? { http_status: status } : {}),
        scope: statusCode(cd.scope),
      });
    }
    const acct = resolveChatgptAccountId(f);
    if (acct) accountIdsFor(quotaCache).set(authIndex, acct);
    credentials.push({
      auth_index: authIndex,
      auth_id: id,
      provider,
      label: accountLabel({ provider, email: str(f.email) || undefined, label: str(f.label) || undefined }),
      priority: typeof f.priority === 'number' ? f.priority : Number(f.priority) || 0,
      status: str(f.status),
      unavailable: f.unavailable === true,
      disabled: f.disabled === true,
      account_type: statusCode(f.account_type),
      runtime_only: f.runtime_only === true,
      quota_blocked: f.quota_blocked === true,
      recovery_stage: str(f.recovery_stage),
      status_message: statusCode(f.status_message),
      access_token_expires_at: parseRetryAt(f.access_token_expires_at ?? f.expired),
      requires_sign_in: f.requires_sign_in === true,
      cooldowns,
      models,
      quota: provider.toLowerCase() === 'antigravity' ? passiveQuota(f) : (quotaCache.get(authIndex) ?? []),
    });
  }
  pruneQuotaCache(quotaCache, credentials);
  const activeIdx = new Set(credentials.map((c) => c.auth_index));
  for (const k of [...modelCache.keys()]) if (!activeIdx.has(k)) modelCache.delete(k);
  return { ts: now(), credentials };
}
