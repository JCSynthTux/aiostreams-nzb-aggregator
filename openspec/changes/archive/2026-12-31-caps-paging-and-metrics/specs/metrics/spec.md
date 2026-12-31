# metrics Specification

## MODIFIED Requirements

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
The aggregator SHALL expose `aggregator_indexer_requests_total{indexer,status}`, `aggregator_indexer_request_duration_seconds{indexer}`, and `aggregator_active_upstream_requests{indexer}`. `status` MUST be `success`, `error`, or `timeout`. Every upstream request (including each paged fetch) MUST increment its outcome counter, observe duration, and inc/dec the active gauge. Startup MUST pre-register all configured-indexer label combinations at 0.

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
