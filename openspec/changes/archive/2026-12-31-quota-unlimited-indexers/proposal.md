# Proposal

## Why

Indexers differ in how they meter usage: some cap both API queries and NZB downloads, some cap only API queries while downloads are unlimited (typical VIP plans), and some are fully unlimited. The initial quota feature treated every configured unit as a finite cap, so operators could not represent an unlimited unit explicitly, unlimited units would be counted as `0`/missing in metrics, and Grafana percentage panels could divide by a missing or sentinel limit. This follow-up makes unlimited indexers and units first-class in configuration, enforcement, metrics, dashboard, logs, and docs.

## What Changes

- **Config:** add explicit unlimited markers: per-unit `quotas.api: unlimited` / `quotas.nzb: unlimited` and the indexer-level shortcut `quotas: unlimited` (both units). Mixed finite/unlimited units are supported (for example `api: {limit: 1000, ...}`, `nzb: unlimited`). `limit: "unlimited"` / `limit: null` is rejected with a clear message pointing at `api: unlimited`; omitted `quotas` or `quotas: {}` still means no quota configuration.
- **Redis requirement:** only enabled indexers with at least one finite unit require `redisUrl`. Unlimited-only configurations load without Redis and stay stateless; with Redis configured they count usage.
- **Semantics:** unlimited units are never denied or skipped by local enforcement. With a quota store they count usage through the same per-window key/INCR path using the sentinel limit `9007199254740991` (never reached), so `used` is real. In-band upstream limit errors on an unlimited unit are still honoured for the window: warn with `configured: "unlimited"` and suggest a numeric limit; denial logs use `limit: "unlimited"`.
- **Metrics:** `aggregator_indexer_quota_limit` exports Prometheus `+Inf` for unlimited units (distinct from missing series = not configured and from 0), `used` counts when a store exists, `exhausted` stays 0 unless marked in-band, and `resets_at_seconds` uses the unit's daily window (`quotaDefaults` resetTime/timezone else `00:00` UTC). Unlimited-only without a store exports `limit=+Inf` and no `used`/quota-store series.
- **Dashboard:** percentage bar gauges ignore `+Inf` limits (`limit < Inf`), and a new "Quota limits" table shows limit with a `+Inf → unlimited` value mapping plus used usage. ConfigMap regenerated and dashboard tests updated.
- **Docs/diagrams:** configuration, observability (`+Inf` convention), troubleshooting, README, config example, and archify quota sequence/lifecycle diagrams updated with the unlimited count-only branch.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `indexer-quotas`: unlimited configuration forms, unlimited unit semantics (never denied, count-only via Redis when available, no-store stateless rule, in-band exhaustion handling).
- `metrics`: `+Inf` quota limit convention and `used` series omission for unlimited-only configs without a store.

## Out of Scope

- Per-unit reset schedules for unlimited units beyond the shared daily window (`quotaDefaults` or `00:00` UTC).
- Changing finite quota enforcement, fail-open behaviour, or Redis key layout.
- Treating omitted/empty `quotas` as explicit unlimited metrics (it remains "not configured").
- Counting usage for unlimited-only configurations without Redis (runtime stays stateless by design).
