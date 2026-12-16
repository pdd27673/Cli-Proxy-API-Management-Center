import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface Config {
  host: '127.0.0.1';
  port: number;
  proxyHost: string;
  proxyPort: number;
  proxyBase: string;
  dbPath: string;
  codexDbPath: string;
  secretsFile: string;
  distDir: string;
  retentionDays: number;
}

type Env = Record<string, string | undefined>;

/** Validates env into a Config. The server only ever binds 127.0.0.1. */
export function validateConfig(env: Env): Config {
  const host = env.CPAMC_HOST ?? '127.0.0.1';
  if (host !== '127.0.0.1') throw new Error(`CPAMC_HOST must be 127.0.0.1 (got "${host}")`);
  const port = Number(env.CPAMC_PORT ?? 8320);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('CPAMC_PORT must be 1-65535');
  const proxyPort = Number(env.CPAMC_PROXY_PORT ?? 8317);
  if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) throw new Error('CPAMC_PROXY_PORT must be 1-65535');
  const retentionDays = Number(env.CPAMC_RETENTION_DAYS ?? 90);
  if (!Number.isInteger(retentionDays) || retentionDays < 1) throw new Error('CPAMC_RETENTION_DAYS must be a positive integer');
  const home = homedir();
  return {
    host,
    port,
    proxyHost: '127.0.0.1',
    proxyPort,
    proxyBase: `http://127.0.0.1:${proxyPort}`,
    dbPath: env.CPAMC_DB ?? join(home, '.cpamc-collector', 'collector.db'),
    codexDbPath: env.CPAMC_CODEX_DB ?? join(home, '.codex', 'state_5.sqlite'),
    secretsFile: env.CPAMC_SECRETS_FILE ?? join(home, '.cli-proxy-api', 'local-secrets.env'),
    distDir: env.CPAMC_DIST ?? join(import.meta.dir, '..', '..', 'dist'),
    retentionDays,
  };
}

/** Reads MANAGEMENT_SECRET_KEY from a dotenv-style file. Never logs the value. */
export function readManagementKey(secretsFile: string): string {
  const text = readFileSync(secretsFile, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?MANAGEMENT_SECRET_KEY\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let v = m[1]!;
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    if (v) return v;
  }
  throw new Error(`MANAGEMENT_SECRET_KEY not found in ${secretsFile}`);
}
