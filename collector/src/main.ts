import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { refreshAntigravityQuota } from './antigravityPassive';
import { chains, type Chains } from './chains';
import { maybeClearCooldowns } from './cooldownGuard';
import { validateConfig, readManagementKey } from './config';
import { openDb, type StoredExecution } from './db';
import { clientLabel } from './derive';
import { startIngest } from './ingest';
import { maybeSchedulePriorities } from './priorityScheduler';
import { ProxyApi } from './proxyApi';
import { maybeRefreshExpiredTokens, type RefreshGuardState } from './refreshGuard';
import { defaultPriceRows } from './pricing';
import {
  QUOTA_POLL_INTERVAL_MS,
  SNAPSHOT_INTERVAL_MS,
  pollQuota,
  quotaLowRepollDue,
  quotaRepollDue,
  type QuotaCache,
} from './quota';
import { REJECTION_POLL_MS, pollRejections } from './rejections';
import { createHandler, startServer, type Status } from './server';
import { dailyRunner, rollupDays } from './days';
import { takeSnapshot } from './snapshots';

const FAILURE_SNAPSHOT_DEBOUNCE_MS = 5_000;

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : 'error');

async function main() {
  const cfg = validateConfig(process.env);
  let key: string | null = null;
  try {
    key = readManagementKey(cfg.secretsFile);
  } catch (e) {
    // Stay up (no KeepAlive restart loop): serve UI + forwarder, report auth_failed, run no jobs.
    log(`management key unavailable: ${errMsg(e).replace(/ in .*$/, '')}`);
  }
  mkdirSync(dirname(cfg.dbPath), { recursive: true });
  const db = openDb(cfg.dbPath);
  if (db.prices().length === 0) db.setPrices(defaultPriceRows());

  const status: Status = { ingest: null, rejectionsPolledAt: null, snapshotAt: null };
  let stopJobs: () => void = () => {};
  let triggerSnapshot: (() => Promise<void>) | undefined;
  let triggerAntigravityRefresh: (() => Promise<Chains['antigravity']>) | undefined;
  let triggerQuotasRefresh: (() => Promise<Chains>) | undefined;
  if (key) {
    const started = startJobs(key);
    stopJobs = started.stop;
    triggerSnapshot = started.runSnapshot;
    triggerAntigravityRefresh = started.refreshAntigravity;
    triggerQuotasRefresh = started.refreshAllQuotas;
  } else {
    status.ingest = { state: 'auth_failed', lastRecordTs: null, backlogDrained: 0, badMessages: 0, badReasons: {}, ignoredMessages: 0, dbErrors: 0 };
  }
  return finish(stopJobs, triggerSnapshot, triggerAntigravityRefresh, triggerQuotasRefresh);

  function startJobs(key: string): {
    stop: () => void;
    runSnapshot: () => Promise<void>;
    refreshAntigravity: () => Promise<Chains['antigravity']>;
    refreshAllQuotas: () => Promise<Chains>;
  } {
  const api = new ProxyApi(cfg.proxyBase, key);
  const quotaCache: QuotaCache = new Map();
  const refreshState: RefreshGuardState = new Map();

  // --- snapshot job (also runs the refresh guard, cooldown guard and smart priority scheduler) ---
  let snapshotRunning = false;
  let failTimer: ReturnType<typeof setTimeout> | null = null;
  const snapshotJob = async () => {
    if (snapshotRunning) return;
    snapshotRunning = true;
    try {
      let snap = await takeSnapshot(api, quotaCache);
      const refreshed = await maybeRefreshExpiredTokens(api, snap, refreshState, log);
      if (refreshed.some((r) => r.ok)) {
        snap = await takeSnapshot(api, quotaCache);
      }
      await maybeClearCooldowns(api, db, snap);
      await maybeSchedulePriorities(api, db, snap);
      db.insertSnapshot(snap);
      status.snapshotAt = snap.ts;
    } catch (e) {
      log(`snapshot failed: ${errMsg(e)}`);
    } finally {
      snapshotRunning = false;
    }
  };
  const snapshotSoon = () => {
    if (failTimer) return;
    failTimer = setTimeout(() => {
      failTimer = null;
      void snapshotJob();
    }, FAILURE_SNAPSHOT_DEBOUNCE_MS);
  };

  // Failed executions trigger a (debounced) extra snapshot.
  const watched = {
    ...db,
    insertExecution(e: StoredExecution) {
      const inserted = db.insertExecution(e);
      if (inserted && e.failed) snapshotSoon();
      return inserted;
    },
  };

  const ingest = startIngest({
    host: cfg.proxyHost,
    port: cfg.proxyPort,
    key,
    db: watched,
    onState: (s) => {
      status.ingest = s;
    },
  });

  const rejectionsJob = async () => {
    try {
      await pollRejections(api, db);
      status.rejectionsPolledAt = Date.now();
    } catch (e) {
      log(`rejections poll failed: ${errMsg(e)}`);
    }
  };

  let quotaRunning = false;
  let lastQuotaPollAt = 0;
  const quotaJob = async () => {
    if (quotaRunning) return;
    quotaRunning = true;
    lastQuotaPollAt = Date.now();
    try {
      const snap = await takeSnapshot(api, quotaCache);
      await pollQuota(api, snap.credentials, quotaCache);
    } catch (e) {
      log(`quota poll failed: ${errMsg(e)}`);
    } finally {
      quotaRunning = false;
    }
    void snapshotJob();
  };

  // Daily jobs: roll up the last 7 London days through yesterday (idempotent, so a missed
  // night or DST shift is caught up); prune once per local day after 00:05.
  const rollupAll = () => {
    for (const day of rollupDays(Date.now())) {
      try {
        db.rollupDay(day, (e) => clientLabel(e));
      } catch (e) {
        log(`rollup ${day} failed: ${errMsg(e)}`);
      }
    }
  };
  const daily = dailyRunner(() => {
    rollupAll();
    try {
      db.prune(Date.now(), cfg.retentionDays);
    } catch (e) {
      log(`prune failed: ${errMsg(e)}`);
    }
  });

  const timers = [
    setInterval(() => void rejectionsJob(), REJECTION_POLL_MS),
    setInterval(() => void snapshotJob(), SNAPSHOT_INTERVAL_MS),
    setInterval(() => void quotaJob(), QUOTA_POLL_INTERVAL_MS),
    // Re-poll soon after a known resets_at passes, or slightly faster when 5h quota is low (<= 15%).
    setInterval(() => {
      const now = Date.now();
      if (quotaRepollDue(quotaCache, now, lastQuotaPollAt) || quotaLowRepollDue(quotaCache, now, lastQuotaPollAt)) {
        void quotaJob();
      }
    }, 15_000),
    setInterval(daily.tick, 30_000),
  ];
  daily.startup(); // startup catch-up: rollups and prune
  void rejectionsJob();
  void snapshotJob();
  void quotaJob();
  const refreshAllQuotas = async (): Promise<Chains> => {
    lastQuotaPollAt = Date.now();
    const initial = await takeSnapshot(api, quotaCache);
    await Promise.allSettled([
      pollQuota(api, initial.credentials, quotaCache),
      refreshAntigravityQuota(api, db),
    ]);
    const fresh = await takeSnapshot(api, quotaCache);
    await maybeClearCooldowns(api, db, fresh);
    await maybeSchedulePriorities(api, db, fresh);
    db.insertSnapshot(fresh);
    status.snapshotAt = fresh.ts;
    return chains(fresh, db, Date.now());
  };

  return {
    runSnapshot: snapshotJob,
    refreshAntigravity: () => refreshAntigravityQuota(api, db),
    refreshAllQuotas,
    stop: () => {
      ingest.stop(); // ingest first, so no insert races the DB close
      for (const t of timers) clearInterval(t);
      if (failTimer) clearTimeout(failTimer);
    },
  };
  }

  function finish(
    stopJobs: () => void,
    onSchedulerChange?: () => Promise<void>,
    onRefreshAntigravity?: () => Promise<Chains['antigravity']>,
    onRefreshQuotas?: () => Promise<Chains>
  ) {

  const server = startServer(
    createHandler({
      db,
      key,
      upstream: cfg.proxyBase,
      codexDbPath: cfg.codexDbPath,
      distDir: cfg.distDir,
      status,
      onSchedulerChange,
      onRefreshAntigravity,
      onRefreshQuotas,
    }),
    { hostname: cfg.host, port: cfg.port }
  );
  log(`collector listening on http://${cfg.host}:${server.port}`);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    log('shutting down');
    stopJobs();
    await server.stop();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  }
}

main().catch((e) => {
  console.error(`collector failed to start: ${errMsg(e)}`);
  process.exit(1);
});
