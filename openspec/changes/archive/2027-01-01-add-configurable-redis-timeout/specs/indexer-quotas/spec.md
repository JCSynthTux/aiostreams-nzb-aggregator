# indexer-quotas Specification

## MODIFIED Requirements

### Requirement: Store failure fails open
Quota store errors and timeouts (the configured quota store timeout, 500 ms by default) MUST fail open: reservations allow the request uncounted, `aggregator_quota_store_up` becomes 0, and `aggregator_quota_store_errors_total{op}` increments. Transitions log one warning down and one info on recovery without leaking `redisUrl`; `/metrics` reads only the in-memory mirror and shutdown closes the store.

#### Scenario: Search and grab still work when the store is down
- **GIVEN** an enabled indexer with configured quotas and an unreachable Redis port
- **WHEN** a client searches and grabs
- **THEN** both requests reach the upstream indexer and succeed
- **AND** `aggregator_quota_store_up` is 0 and `aggregator_quota_store_errors_total{op="reserve"}` increases
- **AND** exactly one warning about failing open is logged for the outage transition

#### Scenario: Store recovery is logged once
- **GIVEN** the quota store previously failed and `aggregator_quota_store_up` is 0
- **WHEN** a later reservation or refresh succeeds
- **THEN** `aggregator_quota_store_up` returns to 1 and one info log records recovery

#### Scenario: Configured quota store timeout bounds the fail-open wait
- **GIVEN** a configured `aggregator.quotaStoreTimeoutMs` of 2000 and an unresponsive Redis
- **WHEN** a client performs a search
- **THEN** the reservation fails open after at most the configured timeout
- **AND** the search still reaches the upstream indexers and succeeds
