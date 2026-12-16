# CPAMC collector

Local Bun service that records CLIProxyAPI usage, snapshots credentials/quota, serves
analytics under `/collector/v1/*`, serves the built UI at `/`, and forwards
`/v8/management/*` verbatim to the proxy.

## Run

    bun run collector:start      # foreground
    bun run build               # builds dist/index.html served at /

## Ports

- Listens on `127.0.0.1:8320` only (any other `CPAMC_HOST` is rejected at startup).
- Talks to the proxy at `127.0.0.1:8317` (Management API and the usage RESP subscription).

## Environment

| Var | Default |
| --- | --- |
| `CPAMC_HOST` | `127.0.0.1` (only value allowed) |
| `CPAMC_PORT` | `8320` |
| `CPAMC_PROXY_PORT` | `8317` |
| `CPAMC_DB` | `~/.cpamc-collector/collector.db` |
| `CPAMC_CODEX_DB` | `~/.codex/state_5.sqlite` |
| `CPAMC_SECRETS_FILE` | `~/.cli-proxy-api/local-secrets.env` (reads `MANAGEMENT_SECRET_KEY`) |
| `CPAMC_DIST` | `<repo>/dist` |
| `CPAMC_RETENTION_DAYS` | `90` |

`/v8/management/*` request bodies are buffered in memory before forwarding; hop-by-hop headers are stripped both ways.

If the secrets file or key is missing the collector stays up: `/collector/v1/*` returns 503, `/` and the forwarder keep working, and no background jobs run.

`/collector/v1/*` requires `Authorization: Bearer <MANAGEMENT_SECRET_KEY>`. The key is never logged.

## Codex thread switch

`POST /collector/v1/codex-threads/switch {"ids": [...]}` backs up the Codex DB (mode 0600) and
points the given threads at the proxy. Empty `ids` is rejected (400, no backup). `ids: "all"` is
allowed but re-evaluates the qualifying set at confirm time, so it may include threads that
appeared after you listed them.

## launchd

    collector/scripts/install-launchd.sh     # writes ~/Library/LaunchAgents/com.local.cpamc-collector.plist and bootstraps it
    collector/scripts/uninstall-launchd.sh   # undo: boots out and removes the plist

Log: `~/Library/Logs/cpamc-collector.log`. Undo leaves the database in place; delete
`~/.cpamc-collector/` to remove all collected data.
