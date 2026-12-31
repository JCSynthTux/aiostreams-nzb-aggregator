# observability-dashboard Specification

## Purpose

Defines the bundled Grafana dashboard and provisioning artifacts for the aggregator's Prometheus metrics so operators can import or provision an overview of searches, upstream requests, latency, errors, results, and NZB grabs without building panels by hand.

## Requirements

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

### Requirement: Dashboard metric queries
Every Prometheus query in every dashboard panel SHALL reference only metric names defined in `src/metrics.ts`, including histogram `_bucket`, `_sum`, and `_count` suffixes. Each panel expression MUST contain at least one `aggregator_` metric reference.

#### Scenario: Every panel query references a defined metric
- **GIVEN** the bundled dashboard JSON and the metrics registered in `src/metrics.ts`
- **WHEN** every panel target expression is inspected
- **THEN** each expression contains at least one `aggregator_` metric reference
- **AND** every referenced metric name exists in `src/metrics.ts`

### Requirement: Dashboard variables
The dashboard SHALL define a `DS_PROMETHEUS` variable of type `datasource` querying `prometheus`, an `instance` variable using `label_values(aggregator_searches_total, instance)`, and an `indexer` variable using `label_values(aggregator_indexer_requests_total, indexer)` with multi-select, All, and includeAll enabled. Every panel MUST use the `${DS_PROMETHEUS}` datasource and filter queries by `instance=~"$instance"`.

#### Scenario: Dashboard selects datasource and filters
- **GIVEN** the bundled dashboard JSON
- **WHEN** its templating list and panel targets are inspected
- **THEN** a `DS_PROMETHEUS` variable of type `datasource` queries `prometheus`
- **AND** an `instance` variable uses `label_values(aggregator_searches_total, instance)`
- **AND** an `indexer` variable uses `label_values(aggregator_indexer_requests_total, indexer)` with multi-select, All, and includeAll enabled
- **AND** every panel references the `${DS_PROMETHEUS}` datasource and filters by `instance=~"$instance"`

### Requirement: Dashboard provisioning examples
The repository SHALL include Grafana provisioning examples at `deploy/grafana/provisioning/dashboards/dashboards.yaml` and `deploy/grafana/provisioning/datasources/datasources.yaml`, and a Kubernetes ConfigMap at `deploy/grafana/dashboard-configmap.yaml` labeled `grafana_dashboard: "1"` whose `aiostreams-nzb-aggregator.json` key embeds the dashboard JSON verbatim.

#### Scenario: ConfigMap matches the dashboard JSON
- **GIVEN** `deploy/grafana/dashboard-configmap.yaml` and `deploy/grafana/dashboards/aiostreams-nzb-aggregator.json`
- **WHEN** the ConfigMap is parsed
- **THEN** its `metadata.labels.grafana_dashboard` value is `"1"`
- **AND** its `data["aiostreams-nzb-aggregator.json"]` value equals the dashboard file content

#### Scenario: Provisioning examples parse
- **GIVEN** `deploy/grafana/provisioning/dashboards/dashboards.yaml` and `deploy/grafana/provisioning/datasources/datasources.yaml`
- **WHEN** both files are parsed as YAML
- **THEN** parsing succeeds
- **AND** the dashboard provider points at `/var/lib/grafana/dashboards`

### Requirement: Dashboard documentation
Documentation SHALL describe importing the dashboard through the Grafana UI, provisioning it via files, and loading it through the kube-prometheus-stack sidecar or ConfigMap.

#### Scenario: Documentation covers provisioning options
- **GIVEN** the repository documentation
- **WHEN** `docs/observability.md` and `deploy/grafana/README.md` are read
- **THEN** they describe UI import, file provisioning, and the `grafana_dashboard: "1"` kube-prometheus-stack sidecar
