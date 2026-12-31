# metrics Specification

## ADDED Requirements

### Requirement: Quota metrics
The aggregator SHALL expose per-`(indexer,unit)` gauges for quota limit, used, exhausted (0/1), and resets_at_seconds, plus `aggregator_quota_store_up` and `aggregator_quota_store_errors_total{op}` when quotas are configured, pre-registered at startup. Values come from the in-memory mirror refreshed every 30 seconds, never from Redis per scrape.

#### Scenario: Fresh process pre-registers quota metrics
- **GIVEN** enabled indexer `alpha` configures `api` and `nzb` quotas
- **WHEN** `GET /metrics` is scraped before any traffic
- **THEN** `aggregator_indexer_quota_limit`, `aggregator_indexer_quota_used`, `aggregator_indexer_quota_exhausted`, and `aggregator_indexer_quota_resets_at_seconds` expose zero-valued series for both units
- **AND** `aggregator_quota_store_up` and `aggregator_quota_store_errors_total{op="reserve"}`, `op="mark"`, and `op="refresh"` are present at 0

#### Scenario: Exhausted quota is visible in metrics
- **GIVEN** indexer `alpha` has an `api` limit of 3 and its quota window is consumed
- **WHEN** `GET /metrics` is scraped
- **THEN** `aggregator_indexer_quota_used{indexer="alpha",unit="api"}` is 3 and `aggregator_indexer_quota_exhausted{indexer="alpha",unit="api"}` is 1
- **AND** `aggregator_indexer_quota_resets_at_seconds{indexer="alpha",unit="api"}` reports the window reset timestamp

#### Scenario: Quota store failure metrics
- **GIVEN** Redis is unreachable for an indexer with quotas
- **WHEN** a reservation fails and the request fails open
- **THEN** `aggregator_quota_store_up` is 0
- **AND** `aggregator_quota_store_errors_total{op="reserve"}` increases by 1

## MODIFIED Requirements

### Requirement: Indexer error metrics
The aggregator SHALL expose `aggregator_indexer_errors_total{indexer,reason}` with `reason` limited to `timeout`, `network`, `http_status`, `invalid_response`, or `quota_exhausted`. Each failed upstream request increments one matching reason; Newznab quota errors increment `quota_exhausted` instead of `invalid_response`.

#### Scenario: HTTP status error counted
- **GIVEN** indexer `alpha` returns HTTP 503 to an upstream request
- **WHEN** the aggregator classifies the failure
- **THEN** `aggregator_indexer_errors_total{indexer="alpha",reason="http_status"}` increases by 1

#### Scenario: Invalid response error counted
- **GIVEN** indexer `beta` returns unparseable XML or a non-quota Newznab `<error>` document
- **WHEN** the aggregator classifies the failure
- **THEN** `aggregator_indexer_errors_total{indexer="beta",reason="invalid_response"}` increases by 1
- **AND** no `reason` label value outside the five allowed values is emitted

#### Scenario: Quota exhausted error counted
- **GIVEN** indexer `alpha` returns a Newznab `<error>` describing a request or daily limit reached, or a grab returns a download-limit error
- **WHEN** the aggregator classifies the failure
- **THEN** `aggregator_indexer_errors_total{indexer="alpha",reason="quota_exhausted"}` increases by 1
- **AND** `aggregator_indexer_errors_total{indexer="alpha",reason="invalid_response"}` does not increase

#### Scenario: Rejected mapping item counted as invalid response
- **GIVEN** indexer `alpha` returns an item whose enclosure URL would produce an oversized signed grab URL
- **WHEN** the aggregator drops the item during mapping
- **THEN** `aggregator_indexer_errors_total{indexer="alpha",reason="invalid_response"}` increases by 1

#### Scenario: Host-rejected mapping item not counted as invalid response
- **GIVEN** indexer `alpha` has no `grabHosts` and returns an item whose enclosure URL is on an untrusted host
- **WHEN** the aggregator drops the item during mapping
- **THEN** `aggregator_indexer_errors_total` is not incremented for `alpha`

### Requirement: Low-cardinality label policy
Metric label names and values SHALL be restricted to configured indexer names, the `status` enum, the `reason` enum, the quota `unit` enum (`api`, `nzb`), and the quota store `op` enum (`reserve`, `mark`, `refresh`) defined in this spec. Metrics MUST NOT include labels for API keys, request parameters, search queries, titles, GUIDs, client IP addresses, User-Agent strings, Redis URLs, or upstream URLs. Indexer label values MUST come only from configured indexer names.

#### Scenario: Request inputs do not create metric series
- **GIVEN** clients search for many different query strings using different API keys and User-Agents
- **WHEN** `/metrics` is scraped
- **THEN** all `indexer` label values belong to configured indexer names
- **AND** no label value contains a search query, API key, GUID, User-Agent, or Redis URL
- **AND** only the documented label names appear on aggregator metrics
