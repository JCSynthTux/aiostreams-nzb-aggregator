# observability-dashboard Specification

## MODIFIED Requirements

### Requirement: Bundled Grafana dashboard
The repository SHALL include a Grafana 10/11 dashboard JSON at `deploy/grafana/dashboards/aiostreams-nzb-aggregator.json` with schemaVersion 39+, uid `aiostreams-nzb-aggregator`, refresh `30s`, and time range `now-6h` to `now`, covering searches, latency, per-indexer requests/errors/results/grabs, active requests, and a 24h error table. Every panel MUST set `min: 0`; non-latency panels MUST set `noValue: "0"`, while latency panels MUST set `custom.spanNulls: true` and use a 30m quantile window.

#### Scenario: Dashboard metadata and coverage
- **GIVEN** the bundled dashboard JSON
- **WHEN** its metadata and panels are inspected
- **THEN** its uid is `aiostreams-nzb-aggregator`, `schemaVersion` is at least 39, refresh is `30s`, and time range is `now-6h` to `now`
- **AND** panels exist for searches, latency, per-indexer requests/errors/results/grabs, active requests, and a 24h error table

#### Scenario: Non-latency panels render zero instead of gaps
- **GIVEN** the bundled dashboard JSON
- **WHEN** every non-latency panel's field configuration is inspected
- **THEN** `fieldConfig.defaults.noValue` is `"0"` and `fieldConfig.defaults.min` is `0`
- **AND** the upstream error ratio query clamps its denominator so idle periods read 0 rather than NaN

#### Scenario: Latency panels carry forward across quiet periods
- **GIVEN** the bundled dashboard JSON
- **WHEN** every latency panel's field configuration, options, and queries are inspected
- **THEN** `fieldConfig.defaults.min` is `0`, `fieldConfig.defaults.noValue` is unset, and `fieldConfig.defaults.custom.spanNulls` is `true`
- **AND** every `histogram_quantile` query uses a `[30m]` rate window and no latency panel uses `[5m]`
- **AND** timeseries panels retain their legends
