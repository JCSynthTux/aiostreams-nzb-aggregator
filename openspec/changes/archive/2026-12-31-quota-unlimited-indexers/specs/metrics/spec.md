# metrics Specification

## MODIFIED Requirements

### Requirement: Quota metrics
The aggregator SHALL expose per-`(indexer,unit)` gauges for quota limit, used, exhausted (0/1), and resets_at_seconds, plus `aggregator_quota_store_up` and `aggregator_quota_store_errors_total{op}` when a store exists, pre-registered at startup and read from the 30 s memory mirror. Unlimited units export limit `+Inf`; `used` counts with a store and is omitted without one; `exhausted` is 0 unless marked in-band. Omitted/empty quotas expose no quota series.

#### Scenario: Fresh process pre-registers quota metrics
- **GIVEN** enabled indexer `alpha` configures `api` and `nzb` finite quotas
- **WHEN** `GET /metrics` is scraped before any traffic
- **THEN** `aggregator_indexer_quota_limit`, `aggregator_indexer_quota_used`, `aggregator_indexer_quota_exhausted`, and `aggregator_indexer_quota_resets_at_seconds` expose zero-valued series for both units
- **AND** `aggregator_quota_store_up` and `aggregator_quota_store_errors_total{op="reserve"}`, `op="mark"`, and `op="refresh"` are present at 0

#### Scenario: Exhausted quota is visible in metrics
- **GIVEN** indexer `alpha` has an `api` limit of 3 and its quota window is consumed
- **WHEN** `GET /metrics` is scraped
- **THEN** `aggregator_indexer_quota_used{indexer="alpha",unit="api"}` is 3 and `aggregator_indexer_quota_exhausted{indexer="alpha",unit="api"}` is 1
- **AND** `aggregator_indexer_quota_resets_at_seconds{indexer="alpha",unit="api"}` reports the window reset timestamp

#### Scenario: Unlimited unit limit is exported as +Inf with counted usage
- **GIVEN** indexer `alpha` has `api: unlimited` and a quota store is configured
- **WHEN** seven API reservations are consumed and `GET /metrics` is scraped
- **THEN** `aggregator_indexer_quota_limit{indexer="alpha",unit="api"} +Inf` is present
- **AND** `aggregator_indexer_quota_used{indexer="alpha",unit="api"}` is 7 and `aggregator_indexer_quota_exhausted{indexer="alpha",unit="api"}` is 0
- **AND** `aggregator_indexer_quota_resets_at_seconds{indexer="alpha",unit="api"}` reports the current window's reset timestamp

#### Scenario: Unlimited-only without a store exports +Inf and omits used and store series
- **GIVEN** indexer `alpha` has `quotas: unlimited`, no finite quotas exist, and no `redisUrl` is configured
- **WHEN** `GET /metrics` is scraped
- **THEN** `aggregator_indexer_quota_limit{indexer="alpha",unit="api"} +Inf` and `+Inf` for `unit="nzb"` are present with `aggregator_indexer_quota_exhausted` 0 and `_resets_at_seconds` values
- **AND** no `aggregator_indexer_quota_used` series, `aggregator_quota_store_up`, or `aggregator_quota_store_errors_total` series are exposed

#### Scenario: Quota store failure metrics
- **GIVEN** Redis is unreachable for an indexer with quotas
- **WHEN** a reservation fails and the request fails open
- **THEN** `aggregator_quota_store_up` is 0
- **AND** `aggregator_quota_store_errors_total{op="reserve"}` increases by 1
