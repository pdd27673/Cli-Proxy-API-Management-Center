/**
 * 额度页纯逻辑：文件归类、tab 过滤、计数、分页。
 * React-free —— 由 tests/quotaPageLogic.test.ts 直接消费。
 */

import type { AuthFileItem } from '@/types';
import { ANTIGRAVITY_CONFIG } from './providers/antigravity/data';
import { CLAUDE_CONFIG } from './providers/claude/data';
import { CODEX_CONFIG } from './providers/codex/data';
import { DEVIN_CONFIG } from './providers/devin/data';
import { KIMI_CONFIG } from './providers/kimi/data';
import { COPILOT_CONFIG } from './providers/copilot/data';
import { GOOGLE_ULTRA_CONFIG } from './providers/googleUltra/data';
import { META_CONFIG } from './providers/meta/data';
import { PLUGIN_CONFIG } from './providers/plugin/data';
import { XAI_CONFIG } from './providers/xai/data';
import type { QuotaProviderType } from './providers/types';
import { QUOTA_TAB_ORDER, type QuotaSortMode, type QuotaTabId } from './constants';

const QUOTA_FILTER_MAP: Record<QuotaProviderType, (file: AuthFileItem) => boolean> = {
  antigravity: ANTIGRAVITY_CONFIG.filterFn,
  claude: CLAUDE_CONFIG.filterFn,
  codex: CODEX_CONFIG.filterFn,
  devin: DEVIN_CONFIG.filterFn,
  kimi: KIMI_CONFIG.filterFn,
  copilot: COPILOT_CONFIG.filterFn,
  'google-ultra': GOOGLE_ULTRA_CONFIG.filterFn,
  meta: META_CONFIG.filterFn,
  plugin: PLUGIN_CONFIG.filterFn,
  xai: XAI_CONFIG.filterFn,
};

export interface QuotaFileEntry {
  file: AuthFileItem;
  type: QuotaProviderType;
}

/** A refresh-all intent belongs to the session that requested a successful list read. */
export function canRefreshQuotaAfterList(
  requestedSession: number,
  currentSession: number,
  filesSession: number | null,
  hasError: boolean,
  disabled: boolean
): boolean {
  return (
    !disabled && !hasError && requestedSession === currentSession && filesSession === currentSession
  );
}

export const resolveQuotaProviderType = (file: AuthFileItem): QuotaProviderType | null =>
  PLUGIN_CONFIG.filterFn(file)
    ? 'plugin'
    : (QUOTA_TAB_ORDER.find((type) => QUOTA_FILTER_MAP[type](file)) ?? null);

/**
 * 把文件列表归类为额度条目：不支持额度或已停用的文件被过滤，
 * 结果按 QUOTA_TAB_ORDER 分组排列（'全部' tab 的卡片顺序即由此决定）。
 */
export function classifyQuotaFiles(files: AuthFileItem[]): QuotaFileEntry[] {
  const groups = new Map<QuotaProviderType, QuotaFileEntry[]>(
    QUOTA_TAB_ORDER.map((type) => [type, []])
  );
  for (const file of files) {
    const type = resolveQuotaProviderType(file);
    if (!type) continue;
    groups.get(type)?.push({ file, type });
  }
  return QUOTA_TAB_ORDER.flatMap((type) => groups.get(type) ?? []);
}

export function filterEntriesByTab(entries: QuotaFileEntry[], tab: QuotaTabId): QuotaFileEntry[] {
  if (tab === 'all') return entries;
  return entries.filter((entry) => entry.type === tab);
}

/** Search public account identifiers only; account may contain an API key. */
export function filterEntriesBySearch(entries: QuotaFileEntry[], search: string): QuotaFileEntry[] {
  const query = search.trim().toLowerCase();
  if (!query) return entries;
  return entries.filter(({ file }) =>
    [file.name, file.email].some(
      (value) => typeof value === 'string' && value.toLowerCase().includes(query)
    )
  );
}

/**
 * Order the grid by whichever credential recovers first.
 *
 * The instant is injected rather than read here: quota lives in the store and
 * arrives asynchronously, and keeping this function store-free is what makes
 * the ordering rules directly testable.
 *
 * Credentials with no instant — not loaded yet, failed, or reporting no
 * upcoming reset — sink to the bottom rather than sorting as "now". They keep
 * their incoming provider-grouped order, so the unloaded tail still reads like
 * the default view instead of an arbitrary shuffle. Because loading is
 * click-to-fetch, that tail is most of the list until the user asks for data.
 *
 * The original index is the final tiebreak, making stability an asserted
 * property rather than an assumption about the engine's sort.
 */
export function sortQuotaEntries(
  entries: QuotaFileEntry[],
  mode: QuotaSortMode,
  resolveNextRecoveryMs: (entry: QuotaFileEntry) => number | null
): QuotaFileEntry[] {
  if (mode !== 'soonest') return [...entries];

  // Decorate once — resolving pokes at provider-shaped state per entry.
  return entries
    .map((entry, index) => ({ entry, index, atMs: resolveNextRecoveryMs(entry) }))
    .sort((a, b) => {
      if (a.atMs === null && b.atMs === null) return a.index - b.index;
      if (a.atMs === null) return 1;
      if (b.atMs === null) return -1;
      return a.atMs - b.atMs || a.index - b.index;
    })
    .map((decorated) => decorated.entry);
}

export function buildTabCounts(entries: QuotaFileEntry[]): Record<string, number> {
  const counts: Record<string, number> = { all: entries.length };
  for (const type of QUOTA_TAB_ORDER) {
    counts[type] = 0;
  }
  for (const entry of entries) {
    counts[entry.type] += 1;
  }
  return counts;
}

export const isQuotaRefreshDisabled = (
  canRefresh: boolean,
  loading: boolean,
  resetting: boolean
): boolean => !canRefresh || loading || resetting;

export interface QuotaPagination<T> {
  pageItems: T[];
  currentPage: number;
  totalPages: number;
}

/** 页码越界时收敛到有效区间（列表缩短后停留在最后一页而不是空页）。 */
export function paginate<T>(items: T[], page: number, pageSize: number): QuotaPagination<T> {
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const currentPage = Math.min(Math.max(1, page), totalPages);
  const start = (currentPage - 1) * pageSize;
  return {
    pageItems: items.slice(start, start + pageSize),
    currentPage,
    totalPages,
  };
}

/**
 * Providers whose quota is only ever read on an explicit user action. Antigravity
 * is limits-only (not routed), and probing it automatically risks the protected
 * Google account, so it is excluded from every automatic load path.
 */
export const MANUAL_ONLY_QUOTA_TYPES: ReadonlySet<QuotaProviderType> = new Set(['antigravity']);

export const selectAutoLoadTargets = (entries: QuotaFileEntry[]): QuotaFileEntry[] =>
  entries.filter((entry) => !MANUAL_ONLY_QUOTA_TYPES.has(entry.type));

export type QuotaFamilyId = 'claude' | 'gpt' | 'antigravity';

export interface QuotaFamilyRow {
  entry: QuotaFileEntry;
  /** 1-based position in the family's fallback order (all credentials, not just this page). */
  position: number;
  priority: number;
  /** 0 = preferred tier; each lower distinct priority is the next fallback. */
  tierIndex: number;
}

export interface QuotaFamily {
  id: QuotaFamilyId;
  rows: QuotaFamilyRow[];
}

const FAMILY_BY_TYPE: Partial<Record<QuotaProviderType, QuotaFamilyId>> = {
  claude: 'claude',
  codex: 'gpt',
  antigravity: 'antigravity',
};
const FAMILY_ORDER: QuotaFamilyId[] = ['claude', 'gpt', 'antigravity'];

export const quotaFamilyOf = (type: QuotaProviderType): QuotaFamilyId | null =>
  FAMILY_BY_TYPE[type] ?? null;

const priorityOf = (file: AuthFileItem): number =>
  typeof file.priority === 'number' && Number.isFinite(file.priority) ? file.priority : 0;

/**
 * Group entries into Claude, GPT and Antigravity families. Position and tier come
 * from the whole family (`all`) ordered by priority desc, so numbers stay stable
 * when pagination or search shows only part of it; `visible` picks the rows shown.
 * `keepOrder` keeps the incoming order of `visible` (used by "soonest recovery").
 */
export function buildQuotaFamilies(
  all: QuotaFileEntry[],
  visible: QuotaFileEntry[],
  keepOrder = false
): QuotaFamily[] {
  const families: QuotaFamily[] = [];
  for (const id of FAMILY_ORDER) {
    const members = all.filter((entry) => quotaFamilyOf(entry.type) === id);
    const ranked = members
      .map((entry, index) => ({ entry, index, priority: priorityOf(entry.file) }))
      .sort((a, b) => b.priority - a.priority || a.index - b.index);
    const tiers = [...new Set(ranked.map((item) => item.priority))];
    const info = new Map<AuthFileItem, QuotaFamilyRow>();
    ranked.forEach((item, index) =>
      info.set(item.entry.file, {
        entry: item.entry,
        position: index + 1,
        priority: item.priority,
        tierIndex: tiers.indexOf(item.priority),
      })
    );
    const shown = visible.filter((entry) => quotaFamilyOf(entry.type) === id);
    const rows = shown
      .map((entry) => info.get(entry.file))
      .filter((row): row is QuotaFamilyRow => row !== undefined);
    if (!keepOrder) rows.sort((a, b) => a.position - b.position);
    if (rows.length > 0) families.push({ id, rows });
  }
  return families;
}
