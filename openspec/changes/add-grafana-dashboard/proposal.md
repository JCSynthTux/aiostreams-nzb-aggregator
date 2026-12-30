# Proposal

## Why

The aggregator exposes Prometheus metrics for searches, upstream indexer requests, latency, errors, results, and NZB grabs, and the docs include example PromQL alerts, but there is no ready-made dashboard. Operators must build panels by hand to answer routine questions such as which indexer is slow or failing, how many results each indexer returns, and which indexer supplies the most NZB grabs.

## What Changes

- Add a bundled Grafana 10/11 dashboard (`deploy/grafana/dashboards/aiostreams-nzb-aggregator.json`) covering search rate, NZB grabs, upstream request totals and error ratio, active upstream requests, search/upstream/grab latency, per-indexer requests by status, errors by reason, results, grabs, and active requests, plus a 24h error table.
- Use a `DS_PROMETHEUS` datasource variable and `instance`/`indexer` filters so the dashboard works with any Prometheus datasource and aggregated or per-indexer views; every query uses only metrics defined in `src/metrics.ts`.
- Add Grafana provisioning examples (`deploy/grafana/provisioning/dashboards/dashboards.yaml`, `deploy/grafana/provisioning/datasources/datasources.yaml`) and a generated Kubernetes ConfigMap (`deploy/grafana/dashboard-configmap.yaml`) labeled `grafana_dashboard: "1"` for the kube-prometheus-stack sidecar.
- Add `scripts/gen-dashboard-configmap.ts` to regenerate the ConfigMap from the dashboard JSON and `scripts/grafana-dashboard.test.ts` to guard metric names, variables, provisioning parsing, and ConfigMap/dashboard equality.
- Document importing, file provisioning, and the Kubernetes sidecar in `docs/observability.md`, `docs/deployment.md`, `README.md`, and `deploy/grafana/README.md`.

## Capabilities

### New Capabilities

- `observability-dashboard`: bundled Grafana dashboard and provisioning examples that reference only metrics defined by the `metrics` capability.

### Modified Capabilities

None.

## Out of Scope

- Adding, renaming, or changing any metric family, label, enum, or `/metrics` output (`src/metrics.ts` is unchanged).
- Changing runtime behavior, configuration keys, logs, or deployment manifests.
- Shipping Grafana itself, Prometheus alerting rules, or a bundled screenshot image.
