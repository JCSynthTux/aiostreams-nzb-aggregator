# Design

## Unlimited representation

`ResolvedQuota.limit` becomes `number | null`; `null` means unlimited. Existing finite quotas keep a numeric `limit`. Config accepts only the literal string `unlimited` for a unit (`api: unlimited`, `nzb: unlimited`) or for the whole map (`quotas: unlimited`); `limit: "unlimited"` and `limit: null` are rejected before schema parsing with a `ConfigError` naming the field and pointing at `api: unlimited`. Omitted `quotas` or `{}` resolves to `undefined` (no quota target), preserving the "not configured" distinction.

Unlimited units use `aggregator.quotaDefaults.<unit>` `resetTime` and `timezone` when present, falling back to `00:00` and `UTC`, and `reset: "daily"`.

## Counting and enforcement

The quota store interface stays numeric. Unlimited units are sent to the existing Lua reserve script with `limit = 9007199254740991` (`Number.MAX_SAFE_INTEGER`, exported as `UNLIMITED_LIMIT`). The script therefore INCRs the same `agg:quota:{indexer}:{unit}:{windowStart}` key with TTL, but the sentinel is unreachable in practice so reservations are never denied. `markExhausted` still runs the existing SET script with the sentinel, which marks the window exhausted (honouring an in-band upstream limit) while stores/manager sanitize the mirror's `used` back to the last real count instead of displaying the sentinel. The quota manager maps the sentinel limit to `Infinity` for metrics/decisions and to the string `"unlimited"` for logs/outcome `quota.limit`.

`createRuntimeDeps` decides whether a quota store exists: any quota target plus `redisUrl` (or an injected test store). When targets exist without a store (only possible for unlimited-only configs), no manager or Redis client is created; metrics pre-register `limit`, `exhausted`, and `resets_at`, seed `limit=+Inf`/`exhausted=0`/reset time, and omit the `used` series and quota-store series.

## Metrics and dashboard

The metrics renderer formats non-finite numbers as Prometheus `+Inf`/`-Inf`/`NaN`. `aggregator_indexer_quota_limit` is `+Inf` for unlimited units. Grafana percentage panels filter samples with `and on(instance, indexer, unit) (aggregator_indexer_quota_limit < Inf)`, and a "Quota limits" table merges limit and used queries with a value mapping `+Inf → unlimited`.
