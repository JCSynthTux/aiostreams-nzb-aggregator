# metrics Specification

## Purpose

Defines the Prometheus metrics exposed by the aggregator so operators can observe request volume and latency per upstream indexer, which indexers fail and why, and which indexer supplies NZB downloads.

## Requirements

### Requirement: Unauthenticated Prometheus metrics endpoint
The aggregator SHALL expose `GET /metrics` without authentication with HTTP 200 and Prometheus text format 0.0.4 (`text/plain; version=0.0.4; charset=utf-8`). The body MUST include `# HELP` and `# TYPE` for every metric family, and every metric family plus every pre-registered label combination for configured indexers MUST be exposed at 0 on a fresh process.

#### Scenario: Metrics scraped without API key
- **GIVEN** a running aggregator with no client API key supplied
- **WHEN** a client sends `GET /metrics`
- **THEN** the response has HTTP status 200
- **AND** the Content-Type is Prometheus text format version 0.0.4
- **AND** the body contains `# HELP` and `# TYPE` lines for the aggregator metric families
- **AND** `aggregator_searches_total 0` is present on a fresh process

#### Scenario: Metrics do not require or reveal auth
- **GIVEN** client API keys are configured
- **WHEN** a client sends `GET /metrics`
- **THEN** no authentication challenge or error is returned
- **AND** the metrics body contains none of the configured keys

### Requirement: Indexer request metrics
The aggregator SHALL expose `aggregator_indexer_requests_total{indexer,status}`, `aggregator_indexer_request_duration_seconds{indexer}`, and the instantaneous gauge `aggregator_active_upstream_requests{indexer}`. `status` MUST be `success`, `error`, or `timeout`. Every upstream request (including each paged fetch) MUST increment its outcome counter, observe duration, and inc before / dec after the fetch. Startup MUST pre-register all configured-indexer label combinations at 0.

#### Scenario: Successful upstream request recorded
- **GIVEN** an enabled indexer `alpha` responds successfully
- **WHEN** a search is performed
- **THEN** `aggregator_indexer_requests_total{indexer="alpha",status="success"}` increases by 1
- **AND** `aggregator_indexer_request_duration_seconds` has `_bucket`, `_sum`, and `_count` output for `indexer="alpha"`
- **AND** `aggregator_active_upstream_requests{indexer="alpha"}` is 0 after the search completes

#### Scenario: Timed-out upstream request recorded
- **GIVEN** indexer `alpha` times out during a search
- **WHEN** the timeout is enforced
- **THEN** `aggregator_indexer_requests_total{indexer="alpha",status="timeout"}` increases by 1
- **AND** `aggregator_active_upstream_requests{indexer="alpha"}` returns to 0

#### Scenario: Active gauge reflects in-flight requests
- **GIVEN** an upstream request to indexer `alpha` is in progress
- **WHEN** metrics are scraped before the request completes
- **THEN** `aggregator_active_upstream_requests{indexer="alpha"}` is at least 1

#### Scenario: Fresh process exposes configured indexer series at zero
- **GIVEN** configured indexers `althub`, `miatrix`, and `idle` (disabled)
- **WHEN** `GET /metrics` is scraped before any request
- **THEN** `aggregator_indexer_request_duration_seconds_bucket{indexer="althub",le="0.5"} 0` is present
- **AND** every bucket boundary from `0.005` through `+Inf`, `_sum`, and `_count` is exposed at 0 for each configured indexer
- **AND** `aggregator_indexer_requests_total{indexer="althub",status="success"} 0`, all other status values, all four error reasons, `aggregator_search_results_total{indexer="idle"} 0`, `aggregator_grabs_total{indexer="idle"} 0`, and `aggregator_grab_duration_seconds_count{indexer="idle"} 0` are present
- **AND** `aggregator_search_duration_seconds_bucket{le="0.1"} 0` and `aggregator_search_duration_seconds_count 0` are present

#### Scenario: Pre-registered series update after one observation
- **GIVEN** a fresh aggregator with pre-registered zero series for configured indexer `althub`
- **WHEN** one upstream request to `althub` succeeds and one grab is observed
- **THEN** `aggregator_indexer_requests_total{indexer="althub",status="success"} 1` and the matching duration bucket/sum/count reflect the observation
- **AND** never-observed combinations such as `aggregator_indexer_errors_total{indexer="althub",reason="network"} 0` remain at 0 without duplicate series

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

### Requirement: Search metrics
The aggregator SHALL expose `aggregator_searches_total` as an unlabeled counter, `aggregator_search_duration_seconds` as an unlabeled histogram, and `aggregator_search_results_total` as a counter labeled `{indexer}`. Each accepted client search MUST increment `aggregator_searches_total` once and observe the total search duration; each successful upstream indexer response MUST add its parsed item count to `aggregator_search_results_total{indexer}` before deduplication.

#### Scenario: Search counts and per-indexer result counts
- **GIVEN** indexer `alpha` returns 2 parsed items, indexer `beta` returns 3 parsed items, and indexer `gamma` fails
- **WHEN** a client performs one search
- **THEN** `aggregator_searches_total` increases by 1
- **AND** `aggregator_search_duration_seconds` records one observation
- **AND** `aggregator_search_results_total{indexer="alpha"}` increases by 2
- **AND** `aggregator_search_results_total{indexer="beta"}` increases by 3
- **AND** `aggregator_search_results_total{indexer="gamma"}` does not increase

### Requirement: Grab metrics
The aggregator SHALL expose `aggregator_grabs_total` as a counter and `aggregator_grab_duration_seconds` as a histogram, both labeled `{indexer}`. A successful NZB retrieval MUST increment the counter for the resolved indexer and observe the grab duration in seconds; failed grabs MUST NOT increment the counter. The duration MUST run from the verified grab request until response classification completes and NZB streaming starts, excluding the remaining body stream.

#### Scenario: Successful NZB download counted per indexer
- **GIVEN** a valid grab link for indexer `alpha`
- **WHEN** the upstream NZB fetch succeeds and is streamed to the client
- **THEN** `aggregator_grabs_total{indexer="alpha"}` increases by 1
- **AND** `aggregator_grab_duration_seconds` has a new observation for `indexer="alpha"`

#### Scenario: Failed grab not counted as successful download
- **GIVEN** a valid grab link for indexer `alpha` and the upstream returns HTTP 500
- **WHEN** the grab fails
- **THEN** `aggregator_grabs_total{indexer="alpha"}` does not increase
- **AND** the upstream error is visible in `aggregator_indexer_errors_total`

#### Scenario: Grab duration stops at stream start
- **GIVEN** a valid grab link for indexer `alpha` whose upstream NZB body streams slowly after its first chunks
- **WHEN** the grab response is classified and returned to the client
- **THEN** `aggregator_grab_duration_seconds` records one observation for `indexer="alpha"` before the remaining body stream completes
- **AND** the observation excludes the time spent streaming the rest of the body

### Requirement: Low-cardinality label policy
Metric label names and values SHALL be restricted to configured indexer names, the `status` enum, the `reason` enum, the quota `unit` enum (`api`, `nzb`), and the quota store `op` enum (`reserve`, `mark`, `refresh`) defined in this spec. Metrics MUST NOT include labels for API keys, request parameters, search queries, titles, GUIDs, client IP addresses, User-Agent strings, Redis URLs, or upstream URLs. Indexer label values MUST come only from configured indexer names.

#### Scenario: Request inputs do not create metric series
- **GIVEN** clients search for many different query strings using different API keys and User-Agents
- **WHEN** `/metrics` is scraped
- **THEN** all `indexer` label values belong to configured indexer names
- **AND** no label value contains a search query, API key, GUID, User-Agent, or Redis URL
- **AND** only the documented label names appear on aggregator metrics

### Requirement: Process-local metrics lifecycle
Metrics SHALL be process-local, exposed only via `/metrics`, and MUST NOT persist to disk. A new process MUST start with all counters, gauges, and histograms (buckets, `_sum`, `_count`) at 0, pre-registered for every configured indexer and metric family; observations MUST update series in place without duplicates.

#### Scenario: Restart resets metrics
- **GIVEN** a process that has served searches and recorded nonzero counters
- **WHEN** the process restarts with the same configuration
- **THEN** `aggregator_searches_total` is 0 again
- **AND** `aggregator_indexer_requests_total{indexer="althub",status="success"}` is 0 for configured indexer `althub`
- **AND** no metrics history is loaded from disk

#### Scenario: Fresh process exposes all families at zero for configured indexers
- **GIVEN** a fresh process with configured indexers `alpha` (enabled) and `beta` (disabled)
- **WHEN** `/metrics` is scraped before any search or grab
- **THEN** every metric family has `# HELP` and `# TYPE` lines
- **AND** all label combinations for `alpha` and `beta` are present at 0, including histogram `_bucket{le=…}`, `_sum`, and `_count`
- **AND** no observation has incremented any value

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

### Requirement: Default histogram bucket boundaries
All aggregator histograms (`aggregator_indexer_request_duration_seconds`, `aggregator_grab_duration_seconds`, and `aggregator_search_duration_seconds`) SHALL use the default bucket upper bounds `0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5, 7.5, 10, 30` seconds plus `+Inf`, and MUST expose every boundary at 0 on a fresh process.

#### Scenario: Refined bucket boundaries are exposed and observed
- **GIVEN** a fresh registry with aggregator metrics and configured indexer `alpha`
- **WHEN** `GET /metrics` is rendered before any traffic and after observing a grab duration of 0.9 seconds
- **THEN** `aggregator_grab_duration_seconds_bucket{indexer="alpha",le="0.75"} 0`, `le="1.5"} 0`, `le="7.5"} 0`, and the other default boundaries plus `+Inf` are present at 0 before traffic
- **AND** after the observation `aggregator_grab_duration_seconds_bucket{indexer="alpha",le="0.75"}` remains 0 while `le="1"` is 1 and `aggregator_grab_duration_seconds_count{indexer="alpha"}` is 1

### Requirement: Provider-scoped metric families
Metrics introduced for a provider MUST use only the documented label names and values, and MUST be pre-registered at startup for every configured indexer. A provider's own state, such as a source that has stopped being queried after repeated failures, MUST be exposed with the `indexer` label alone and MUST NOT introduce a new label name.

#### Scenario: Provider state metric uses only the indexer label
- **GIVEN** an indexer whose provider has stopped being queried after repeated failures
- **WHEN** a client scrapes `/metrics`
- **THEN** that provider's state metric is exposed with the `indexer` label
- **AND** the metric carries no other label

#### Scenario: Provider metrics are pre-registered
- **GIVEN** a fresh process with a configured provider indexer
- **WHEN** a client scrapes `/metrics` before any request
- **THEN** the provider's metric families exist at 0 for that indexer
