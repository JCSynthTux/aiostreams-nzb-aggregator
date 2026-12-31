# metrics Specification

## MODIFIED Requirements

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

## ADDED Requirements

### Requirement: Default histogram bucket boundaries
All aggregator histograms (`aggregator_indexer_request_duration_seconds`, `aggregator_grab_duration_seconds`, and `aggregator_search_duration_seconds`) SHALL use the default bucket upper bounds `0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5, 7.5, 10, 30` seconds plus `+Inf`, and MUST expose every boundary at 0 on a fresh process.

#### Scenario: Refined bucket boundaries are exposed and observed
- **GIVEN** a fresh registry with aggregator metrics and configured indexer `alpha`
- **WHEN** `GET /metrics` is rendered before any traffic and after observing a grab duration of 0.9 seconds
- **THEN** `aggregator_grab_duration_seconds_bucket{indexer="alpha",le="0.75"} 0`, `le="1.5"} 0`, `le="7.5"} 0`, and the other default boundaries plus `+Inf` are present at 0 before traffic
- **AND** after the observation `aggregator_grab_duration_seconds_bucket{indexer="alpha",le="0.75"}` remains 0 while `le="1"` is 1 and `aggregator_grab_duration_seconds_count{indexer="alpha"}` is 1
