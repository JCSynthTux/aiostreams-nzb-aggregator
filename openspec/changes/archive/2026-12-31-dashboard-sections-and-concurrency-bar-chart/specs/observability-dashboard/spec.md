# observability-dashboard Specification

## MODIFIED Requirements

### Requirement: Bundled Grafana dashboard
The repository SHALL include a Grafana 10/11 dashboard JSON at `deploy/grafana/dashboards/aiostreams-nzb-aggregator.json` with schemaVersion 39+, uid `aiostreams-nzb-aggregator`, refresh `30s`, and time range `now-6h` to `now`. Panels MUST be grouped under non-collapsed section rows and satisfy the coverage, zero-value, latency, legend, and layout scenarios below. Every panel MUST set `min: 0`; non-latency panels MUST set `noValue: "0"`, while latency panels MUST set `custom.spanNulls: true`.

#### Scenario: Dashboard metadata and coverage
- **GIVEN** the bundled dashboard JSON
- **WHEN** its metadata and panels are inspected
- **THEN** its uid is `aiostreams-nzb-aggregator`, `schemaVersion` is at least 39, refresh is `30s`, and time range is `now-6h` to `now`
- **AND** non-collapsed section rows exist in order for Overview, Search, Indexers, NZB grabs, Quotas, and Errors & health
- **AND** panels exist for searches, latency, per-indexer requests/errors/results/grabs, active requests, quotas, and a 24h error table

#### Scenario: Non-latency panels render zero instead of gaps
- **GIVEN** the bundled dashboard JSON
- **WHEN** every non-latency panel's field configuration is inspected
- **THEN** `fieldConfig.defaults.noValue` is `"0"` and `fieldConfig.defaults.min` is `0`
- **AND** the upstream error ratio query clamps its denominator so idle periods read 0 rather than NaN

#### Scenario: Latency panels carry forward across quiet periods
- **GIVEN** the bundled dashboard JSON
- **WHEN** every latency panel's field configuration, options, and queries are inspected
- **THEN** `fieldConfig.defaults.min` is `0`, `fieldConfig.defaults.noValue` is unset, and `fieldConfig.defaults.custom.spanNulls` is `true`
- **AND** multi-series timeseries panels retain bottom legends while single-series timeseries panels hide them

#### Scenario: Layout is non-overlapping and deterministic
- **GIVEN** the bundled dashboard JSON
- **WHEN** every panel's `gridPos` and section row position is inspected
- **THEN** every non-row panel has a unique id and `x + w <= 24`
- **AND** no two panels or section rows overlap in the 24-column grid

### Requirement: Latency and active-request panel queries
The dashboard's latency panels SHALL set `unit: "s"` and `decimals: 2`, use 30m rate windows for search and upstream latency and a 1h rate window for grab latency, and end every `histogram_quantile` expression with `>= 0` to filter NaN. Active-upstream-request panels SHALL show 5-minute peaks using `max_over_time(...[5m])` of the gauge; the per-indexer panel SHALL be a `barchart` titled `Peak upstream concurrency (5m)` and the summary SHALL remain a `stat` titled `Peak in-flight (5m)`.

#### Scenario: Latency queries guard NaN and use per-panel windows
- **GIVEN** the bundled dashboard JSON
- **WHEN** latency panel queries are inspected
- **THEN** every latency query ends with `>= 0`
- **AND** search and upstream latency queries use `[30m]`, the grab latency query uses `[1h]`, and no latency query uses `[5m]`
- **AND** each latency panel sets `unit: "s"` and `decimals: 2`

#### Scenario: Active-request panels show five-minute peaks
- **GIVEN** the bundled dashboard JSON
- **WHEN** the active-request panel queries, types, options, and descriptions are inspected
- **THEN** the per-indexer `barchart` panel uses `sum by (indexer) (max_over_time(aggregator_active_upstream_requests{...}[5m]))` with an instant table query, `xField: "indexer"`, horizontal orientation, `unit: "short"`, and `decimals: 0`
- **AND** the summary stat is titled `Peak in-flight (5m)` and uses `sum(max_over_time(aggregator_active_upstream_requests{...}[5m]))`
- **AND** both descriptions explain that the gauge is instantaneous, usually 0 at scrape time, and that the panels show 5-minute peaks
