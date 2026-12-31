# Proposal

## Why

Upstream Newznab indexers enforce daily caps on API queries and NZB downloads. Today the aggregator sends every search page and grab unconditionally, so once an indexer's daily quota is spent it keeps receiving requests that are rejected or that burn the remaining budget, and operators have no visibility into how much of each indexer's quota has been used or when it resets.

Some Newznab indexers share a daily request quota across all users of the same API key; tracking usage locally per deployment plus reacting to the indexer's own "limit reached" error lets the aggregator stop dispatching before the cap is exceeded, auto-skip the exhausted indexer, and re-enable it automatically at the configured daily reset time.

## What Changes

- **Config:** optional `aggregator.quotaDefaults` and per-indexer `indexers[].quotas` with `api` and/or `nzb` units (`limit`, `reset: daily`, `resetTime` `HH:MM`, `timezone` IANA, default `UTC`). Defaults merge under per-indexer values per field; any enabled indexer with quotas requires `redisUrl` in the secrets file.
- **Redis quota store:** optional shared Redis counters keyed `agg:quota:{indexer}:{unit}:{windowStart}` with TTL beyond the window, atomic Lua reserve/mark-exhausted scripts via Bun's built-in Redis client, per-operation 500 ms timeout, in-memory mirror for metrics refreshed every 30 s, and **fail-open** behaviour on store errors.
- **Dispatch-time counting:** search reserves one `api` unit per upstream page before dispatch; grab reserves one `nzb` unit per upstream fetch. Denied reservations never reach the indexer: search outcomes become `skipped`/`partial` with `reason: "quota_api"` and grab returns HTTP 200 Newznab XML error code 900 with the reset time in the quota's timezone.
- **In-band exhaustion:** upstream Newznab quota errors (`code 429` or a `<error>` whose description matches request/api/daily/download/nzb/query/rate limit phrasing) and HTTP 429 mark the relevant unit exhausted for the current window and classify the outcome as `quota_exhausted`.
- **Automatic reset:** the window start is computed in the configured timezone, so a new day (including 23 h/25 h DST days) yields a new counter key and re-enables the indexer at the reset time; no config is rewritten.
- **Metrics + dashboard:** quota limit/used/exhausted/resets_at gauges per `(indexer, unit)`, quota store up gauge and error counter by operation, Grafana "Quotas" row, docs and examples.
- **Docs/diagrams:** configuration, deployment, observability, troubleshooting, API docs, README, and Archify architecture/quota-flow/state diagrams.

## Capabilities

### New Capabilities

- `indexer-quotas`: per-indexer daily API/NZB quota configuration, Redis-backed reservation, skip/partial/error behaviour, in-band exhaustion sync, fail-open, automatic window rollover, and quota metrics.

### Modified Capabilities

- `configuration-and-secrets`: quota schema/defaults merge and the `redisUrl` secret requirement/redaction.
- `metrics`: quota metric families, the `quota_exhausted` error reason, and allowed `unit`/`op` label values.
- `http-server-and-operations`: stateless runtime gains one optional external state exception (quota counters in Redis when quotas are configured); fail-open and no-quotas stateless scenarios.

## Out of Scope

- Non-daily quota windows (hourly/monthly/weekly) or burst/rate-limiting windows; `reset` only accepts `daily` in Phase 1.
- Admin endpoints or CLI to reset or edit quotas at runtime; limits are config-file only and changes require restart.
- Persisting quota state across Redis wipes or sharing budgets across deployments with different config files.
- Counting retries or redirect hops separately; one reservation is made per logical upstream page fetch or grab.
- Replacing or proxying Redis; when Redis is down the aggregator fails open and requests proceed uncounted.
- Other external persistent state (sessions, grab state, metrics) remains forbidden.
