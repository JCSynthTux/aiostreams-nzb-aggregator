# Tasks

## 1. OpenSpec and configuration

- [x] 1.1 Write proposal, design, tasks and spec deltas for `add-indexer-quotas`.
- [x] 1.2 Add `aggregator.quotaDefaults`, `indexers[].quotas`, resolved quota types, validation, defaults merge, and the `redisUrl` secrets requirement/URL validation in `src/config.ts`.
- [x] 1.3 Add quota config tests (merge, validation, missing `redisUrl` secret-free errors, disabled indexers, no-quotas stateless config, redis URL redaction).

## 2. Quota window and store

- [x] 2.1 Implement DST-safe `dailyWindow`, `formatInTimezone`, timezone/reset-time validation in `src/quota-window.ts`.
- [x] 2.2 Implement `QuotaStore` port, memory store, and Bun `RedisClient` store with Lua reserve/mark scripts, key TTL, mirror refresh, 500 ms timeouts, fail-open logging/metrics callbacks, and shutdown.
- [x] 2.3 Add `src/quota.ts` manager for reservation, metrics sync, transition logs, rollover handling, and 30 s unref'd refresh timer.
- [x] 2.4 Add `src/quota-window.test.ts` and `src/quota-store.test.ts` (memory, fail-open closed port, real Redis atomicity/TTL/mark/recovery skipped when unavailable).

## 3. Runtime integration and metrics

- [x] 3.1 Extend `src/metrics.ts` with quota gauges, store up gauge, store error counter, `quota_exhausted` reason, and registration options; add metrics tests.
- [x] 3.2 Wire quota manager into `createRuntimeDeps`, search and grab services, shutdown, and request log summary in `src/server.ts`; redact redis URLs in `src/logger.ts`.
- [x] 3.3 Reserve `api` units per search page and handle skipped/partial outcomes and in-band Newznab/429 exhaustion in `src/search.ts`.
- [x] 3.4 Reserve `nzb` units per grab, return HTTP 200 XML error code 900 with timezone-formatted reset time, detect in-band XML/429 errors via body peek in `src/grab.ts`.
- [x] 3.5 Add search, grab, integration and metrics tests for skip, partial page 2, grab 200 XML error, in-band sync, rollover, fail-open, request-log quota fields, and quota metrics.

## 4. Dashboard and documentation

- [x] 4.1 Add Quotas row and API/NZB usage, exhausted, store-up and resets table panels to the Grafana dashboard; regenerate ConfigMap; update dashboard tests.
- [x] 4.2 Update `docs/configuration.md`, `docs/deployment.md`, `docs/observability.md`, `docs/troubleshooting.md`, `docs/api.md`, `README.md`, `config.example.yaml`, `secrets.example.yaml` and `docs/README.md`.
- [x] 4.3 Generate Archify diagrams (architecture context, quota reservation sequence, quota lifecycle) into `docs/diagrams/` and link them from README/configuration/docs index.

## 5. Validation, smoke, archived release

- [x] 5.1 Run `bun run lint`, `bun run typecheck`, `bun test` (including Redis integration when available), `bunx openspec validate --all --strict`.
- [x] 5.2 Run local smoke in `/tmp/opencode/agg-quota/` with two indexers, `api.limit: 3`, two searches, third skipped, `/metrics` quota lines, grab 200 XML error, and Redis stop fail-open.
- [x] 5.3 Archive `add-indexer-quotas` and validate all specs strict.
- [x] 5.4 Commit, push, and verify auto-release and release workflow.
