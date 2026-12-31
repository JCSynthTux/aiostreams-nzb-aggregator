# Design — Indexer Quotas

## Context

Indexers advertise daily API-query and NZB-download limits in their sites/plans. The aggregator fans searches out per indexer (one or more upstream pages) and proxies grabs. It is otherwise stateless: config and secrets are loaded at startup and every replica can serve every request. Quota usage must survive restarts and deployments, so it lives in an optional shared Redis.

## Decisions

### Configuration and defaults merge

- `aggregator.quotaDefaults` and `indexers[].quotas` are partial maps keyed by `api` and `nzb`.
- Only units explicitly present under an indexer's `quotas` are enabled. For each present unit, fields resolve `indexer value ?? quotaDefaults value ?? (timezone: "UTC")`; `limit`, `reset`, and `resetTime` must resolve, `limit` is an integer ≥ 1, `reset` is `daily`, `resetTime` matches `^([01]\d|2[0-3]):[0-5]\d$`, and `timezone` must be accepted by `Intl.DateTimeFormat` (default `UTC`).
- Any enabled indexer with at least one quota unit requires `redisUrl` in secrets; disabled indexers with quotas are allowed without Redis. No quotas anywhere creates no Redis client and no store, preserving the stateless runtime.
- `redisUrl` must be a `redis://` or `rediss://` URL with a hostname. It is never logged; error messages name the field only, the Redis URL pattern is redacted by the log sanitizer, and store error details are sanitized with the URL as a secret.

### Window math (`src/quota-window.ts`)

`dailyWindow(nowSec, resetTime, timezone)` resolves the local calendar date in the configured IANA timezone using a cached `Intl.DateTimeFormat`, converts the reset wall time for today/yesterday/tomorrow back to Unix seconds by iterating the timezone offset (and re-checking the offset), and returns `{ windowStart, resetsAt }` with `windowStart <= nowSec < resetsAt`. Calendar day stepping is done in the local calendar, so DST transitions produce 23- or 25-hour days (and 30-minute DST zones produce 23.5/24.5-hour days) while keeping the reset wall-clock time stable. `formatInTimezone(epochSec, timezone)` renders ISO-8601 local time with numeric UTC offset for error descriptions.

### Store port and Redis layout

`QuotaStore` exposes `reserve`, `markExhausted`, `getStatus` (mirror only), `refresh`, `close`, and `up`. `createMemoryQuotaStore` is an atomic in-process implementation for tests. `createRedisQuotaStore(redisUrl, { logger, timeoutMs: 500, targets, ... })` uses **Bun's built-in `Bun.RedisClient`**; a spike on Bun 1.4.5 confirmed `EVAL` returning Lua arrays, `EXPIRE`/`TTL`, reconnects via `connect()`, and immediate rejection on a closed port with no extra dependency. Option `autoReconnect: false`, `enableOfflineQueue: false`, `enableAutoPipelining: false`, `connectionTimeout: timeoutMs`; every connect/send is additionally wrapped in a 500 ms timeout race.

- Counter key: `agg:quota:{indexer}:{unit}:{windowStart}` where `windowStart` is Unix seconds.
- TTL: `max(1, resetsAt - nowSec + 3600)` seconds, set when the counter is created (or when TTL is missing), bounding Redis memory so old windows expire automatically.
- Reserve Lua: `GET`; if `cur >= limit` return `{0, cur}`; else `INCR`, ensure `EXPIRE` if `TTL < 0`, return `{1, next}`. Atomic across replicas.
- Mark-exhausted Lua: `GET`; if `cur < limit` `SET limit`; ensure `EXPIRE` if `TTL < 0`; return `cur`. Used when an upstream in-band limit error says the window is already spent.
- `refresh()` issues one `MGET` for all configured targets and updates the in-memory mirror (`limit`, `used`, `exhausted`, `resetsAt`, `windowStart` per indexer+unit). The manager calls it every 30 s on an unref'd timer and after startup. `/metrics` reads only the mirror and never touches Redis.
- `getStatus` returns the mirror entry; if the mirror's windowStart is stale relative to the current window (or its resetsAt passed) the manager normalizes it to `used: 0` for the new window, which also implements rollover re-enable.

### Fail-open rationale

Quota tracking is an optimization and protection, not a requirement for serving AIOStreams traffic. If Redis is unreachable, slow (>500 ms), or errors, the aggregator MUST keep searching and grabbing: `reserve` returns `{ ok: true, storeUp: false }`, the request proceeds uncounted, `aggregator_quota_store_up` becomes 0, `aggregator_quota_store_errors_total{op}` increments, and one warn log is emitted per down transition; one info log is emitted when an operation succeeds again (up transition). `markExhausted` errors are swallowed with the same metrics/logging. A single warning avoids log spam while still making the outage visible. In-band upstream limit errors still inform logs/outcomes and locally update metrics even while the store is down, but no local deny logic exists when the store cannot confirm the count.

### Dispatch and exhaustion behaviour

- **Search:** before each upstream page fetch (page 1 and paging pages), reserve one `api` unit. If denied: no upstream call, no `requests_total` increment. A denied page 1 produces outcome `status: "skipped"`, `reason: "quota_api"`, `items: 0`, `fetchedPages: 0`, and `quota: {unit, used, limit}`. A denied page ≥2 keeps earlier pages and produces `status: "partial"`, `reason: "quota_api"`, `partial: true`, with the same quota info. Exhausted indexers remain enabled for `t=caps` max-depth computation and are skipped only at request time.
- **Grab:** reserve one `nzb` unit per grab (not per redirect hop) if an `nzb` quota is configured; if the unit is not configured, grab proceeds without reserving. A denial makes no upstream call and returns HTTP 200 with `Content-Type: application/xml` and Newznab `<error code="900" description="Indexer quota exceeded (nzb); resets at 2027-01-01T00:00:00+02:00"/>`, with the timestamp formatted in the quota's timezone so AIOStreams surfaces the reset time.
- **In-band sync:** upstream Newznab `<error>` with code `429` or description matching quota-limit phrasing (case-insensitive request/api/daily/download/nzb/query/rate limit or "limit reached/exceeded" / "quota exceeded/exhausted") marks the relevant unit exhausted and classifies the outcome as `reason: "quota_exhausted"` (replacing `invalid_response` for search XML errors; HTTP 429 outcome reason overrides `http_status` while the upstream-client's single errors_total reason stays `http_status`). Unit selection: search always `api`; grab uses `nzb` when the description mentions `nzb`/`download`, otherwise `api`. Grab peeks the start of a 200 body (streaming preserved for non-error bodies) to detect a Newznab `<error>` document and returns the same HTTP 200 code 900 quota error on limit errors.
- **Rollover:** windows are derived from the clock, not stored config. At the reset boundary `windowStart` changes, the key changes, used becomes 0, and a transition log (`indexer quota available`) is emitted when an exhausted indexer becomes available. A transition to exhausted logs `indexer quota exhausted` once. No config is rewritten.
- **Shared-key caveat:** when multiple systems share an upstream API key, local counters do not see the other consumers' usage. Set `limit` a little below the real cap for headroom; in-band upstream limit errors mark the full window exhausted early.

### Metrics

Pre-register all configured enabled `(indexer, unit)` combinations at startup (consistent with existing pre-registration):

- `aggregator_indexer_quota_limit{indexer,unit}` gauge
- `aggregator_indexer_quota_used{indexer,unit}` gauge
- `aggregator_indexer_quota_exhausted{indexer,unit}` gauge (0/1; 1 when used >= limit)
- `aggregator_indexer_quota_resets_at_seconds{indexer,unit}` gauge
- `aggregator_quota_store_up` gauge (0/1; registered only when quotas are configured)
- `aggregator_quota_store_errors_total{op}` counter with `op` in `reserve|mark|refresh` (registered only when quotas are configured)

`aggregator_indexer_errors_total` gains the reason value `quota_exhausted`. `aggregator_indexer_requests_total` keeps its existing `success|error|timeout` statuses because denied requests never reach upstream. Request logs include per-indexer `status` (`success|error|skipped|partial`), `reason`, `pages`, `partial`, `upstreamTotal`, and `quota: {unit, used, limit}` for denials/partial quota outcomes.

## Trade-offs

- Per-operation 500 ms timeout adds up to 500 ms latency when Redis is down instead of firing an uncounted upstream request immediately; connection refusal usually fails in milliseconds. This bounds worst-case latency and preserves fail-open semantics.
- Grab body peeking adds one small read before headers are returned for NZBs, but avoids buffering large NZB streams while still detecting small Newznab error documents.
- Window checks use the process clock; clock skew between replicas changes which bucket a boundary request lands in, which is acceptable for daily caps and avoids Redis server-time dependency in Lua.
- Redis is single optional shared state; AOF/noeviction are deployment recommendations, not enforced by the application.
