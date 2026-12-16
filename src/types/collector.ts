/**
 * Collector service types (camelCased by the API layer in src/services/api/collector.ts).
 * Shapes mirror the live collector responses (collector/src/queries.ts, chains.ts, server.ts).
 * All timestamps are epoch milliseconds unless noted.
 */

export type CollectorGroupBy = 'family' | 'account' | 'model' | 'client';
export type CollectorFailureClass = 'ok' | 'model_choice' | 'routing' | 'genuine' | 'unknown';

export interface CollectorRange {
  from?: number;
  to?: number;
}

export interface CollectorTimeseriesQuery extends CollectorRange {
  bucket?: 'hour' | 'day';
  by?: CollectorGroupBy;
}

export interface CollectorBreakdownQuery extends CollectorRange {
  by?: CollectorGroupBy;
}

export interface CollectorRequestsQuery extends CollectorRange {
  status?: 'ok' | 'failed' | CollectorFailureClass;
  client?: string;
  account?: string;
  model?: string;
  q?: string;
  cursor?: string;
  /** Server clamps to 1..500 (default 50). */
  limit?: number;
}

export type CollectorFailuresQuery = Omit<CollectorRequestsQuery, 'status'>;

export interface CollectorTokens {
  input: number;
  output: number;
  cached?: number;
  reasoning?: number;
}

export interface CollectorSummary {
  cost: number;
  costUnpriced: string[];
  requests: number;
  failed: number;
  avoidable: { modelChoice: number; routing: number };
  failovers: number;
  tokens: Required<CollectorTokens>;
  cacheSavings: number;
}

export interface CollectorTimeseriesSeries {
  key: string;
  /** Per bucket; null when nothing priced landed in the bucket. */
  cost: Array<number | null>;
  requests: number[];
}

export interface CollectorTimeseries {
  buckets: number[];
  costUnpriced: string[];
  series: CollectorTimeseriesSeries[];
}

export interface CollectorBreakdownRow {
  /** Display name; for account groups, same-label accounts carry a " (2)" suffix. */
  key: string;
  /** Opaque stable account key (account breakdowns only); the filter value. */
  accountKey?: string;
  cost: number | null;
  requests: number;
  failed: number;
  tokens: CollectorTokens;
}

export interface CollectorBreakdown {
  rows: CollectorBreakdownRow[];
}

export interface CollectorRequestRow {
  id: string;
  ts: number;
  model: string;
  client: string;
  account: string;
  /** Opaque stable account key; the account filter value. */
  accountKey: string | null;
  attempts: number;
  status: 'ok' | 'failed';
  class: CollectorFailureClass;
  cost: number | null;
  /** `cached` is optional: the collector's /requests rows do not carry it today, so the Cached column stays hidden until they do. */
  tokens: { input: number; output: number; cached?: number };
  latencyMs: number | null;
  error: string | null;
}

export interface CollectorRequestsPage {
  rows: CollectorRequestRow[];
  nextCursor: string | null;
}

export interface CollectorTraceAttempt {
  executionId: string;
  traceId: string | null;
  ts: number;
  provider: string | null;
  /** Masked display label; raw credential ids never leave the collector. */
  account: string;
  /** Opaque stable key, matches CollectorCooldownReset.accountKey. */
  accountKey: string | null;
  model: string | null;
  alias: string | null;
  endpoint: string | null;
  latencyMs: number | null;
  ttftMs: number | null;
  /** 0 or 1 */
  failed: number;
  failStatus: number | null;
  failCode: string | null;
  failBody: string | null;
  retryAfterMs: number | null;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export interface CollectorRejection {
  logName: string;
  ts: number;
  endpoint: string | null;
  model: string | null;
  status: number | null;
  code: string | null;
  message: string | null;
}

export interface CollectorTrace {
  attempts: CollectorTraceAttempt[];
  rejection?: CollectorRejection;
  class: CollectorFailureClass;
  skippedForCoverage: string[];
}

export interface CollectorQuotaOut {
  window: string;
  /** Fraction remaining, 0..1, as the collector reports it. Use `leftPercent` for display. */
  left: number | null;
  /** `left` x 100, added by the API layer (normalizeChains); null when unknown. */
  leftPercent: number | null;
  resetsAt: number | null;
  observedAt: number;
  group?: string;
}

export interface CollectorChainNode {
  label: string;
  priority: number;
  state: 'serving' | 'next' | 'out' | 'standby';
  outUntil: number | null;
  quota: CollectorQuotaOut[];
}

export interface CollectorLane {
  family: 'claude' | 'gpt';
  model: string;
  nodes: CollectorChainNode[];
  endsWith: number;
  narrower: Array<{ model: string; accounts: string[] }>;
  allOut: boolean;
  earliestReset: { at: number; account: string } | null;
  warning: { accountsLeft: number; minutesAtPace: number | null } | null;
}

export interface CollectorChains {
  families: CollectorLane[];
  antigravity: { quota: CollectorQuotaOut[]; observedAt: number | null; note: string };
}

export interface CollectorPrice {
  /** Supports a trailing `*`. USD per 1M tokens. */
  modelPattern: string;
  input: number;
  cachedInput: number;
  cacheWrite: number;
  output: number;
  effectiveFrom: number;
}

export interface CollectorCodexThread {
  id: string;
  title: string;
  cwd: string;
  modelProvider: string;
  /** Epoch seconds (Codex database convention). */
  updatedAt: number;
}

export interface CollectorCodexThreads {
  total: number;
  byProvider: Record<string, number>;
  threads: CollectorCodexThread[];
}

export interface CollectorCodexSwitchResult {
  backup: string;
  changed: number;
}

export interface CollectorCooldownReset {
  ts: number;
  /** Masked display label. */
  account: string;
  accountKey: string | null;
  modelKey: string | null;
  note: string | null;
  reason: string | null;
  left: number | null;
}

export type CollectorScheduledProvider = 'claude' | 'codex';

export type CollectorSchedulerReason =
  | 'earliest_reset'
  | 'finish_active_window'
  | 'low_quota_preswitch'
  | 'weekly_guard'
  | 'weekly_balance'
  | 'failover_out'
  | 'weekly_guarded_fallback'
  | 'low_quota_fallback'
  | 'ready'
  | 'all_out'
  | 'stale_quota'
  | 'single_account'
  | 'disabled';

export interface CollectorSchedulerConfig {
  enabled: Record<CollectorScheduledProvider, boolean>;
  lowQuotaThreshold: number;
  weeklyGuardThreshold: number;
}

export interface CollectorSchedulerDecision {
  enabled: boolean;
  primary: string | null;
  reason: CollectorSchedulerReason;
  evaluatedAt: number | null;
}

export interface CollectorPriorityChange {
  ts: number;
  family: string;
  account: string;
  accountKey: string | null;
  oldPriority: number;
  newPriority: number;
  reason: string;
}

export interface CollectorSchedulerStatus {
  config: CollectorSchedulerConfig;
  decisions: Record<CollectorScheduledProvider, CollectorSchedulerDecision>;
  recentChanges: CollectorPriorityChange[];
}

export interface CollectorIngestStatus {
  state: string;
  lastRecordTs?: number | null;
  backlogDrained?: number;
  badMessages?: number;
  badReasons?: Record<string, number>;
  ignoredMessages?: number;
  dbErrors?: number;
}

export type CollectorHealth =
  /** `keyMismatch`: the collector answered 401 (its management key differs from the panel's). */
  | { available: false; keyMismatch?: boolean }
  | {
      available: true;
      degraded?: boolean;
      ingest: CollectorIngestStatus;
      lastRecordTs?: number | null;
      rejectionsPolledAt?: number | null;
      snapshotAt?: number | null;
    };
