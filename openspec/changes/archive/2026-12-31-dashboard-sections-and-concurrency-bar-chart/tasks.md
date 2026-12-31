# Tasks

## 1. Spec

- [x] 1.1 Write proposal, design, tasks, and spec deltas for the dashboard sections and concurrency bar chart.

## 2. Dashboard

- [x] 2.1 Restructure `deploy/grafana/dashboards/aiostreams-nzb-aggregator.json` into six section rows with explicit `gridPos`, retained ids, and new ids ≥ 100.
- [x] 2.2 Replace the per-indexer concurrency timeseries with the **Peak upstream concurrency (5m)** `barchart` panel and keep the `Peak in-flight (5m)` stat.
- [x] 2.3 Add the Search duration histogram heatmap beside Results share by indexer (24h).
- [x] 2.4 Apply polish: semantic colors/overrides, units, thresholds, legends, tooltips, stat options, and descriptions.
- [x] 2.5 Update `scripts/grafana-dashboard.test.ts` for panel types, sections, grid validation, and panel-specific assertions.
- [x] 2.6 Regenerate `deploy/grafana/dashboard-configmap.yaml`.

## 3. Docs and validation

- [x] 3.1 Update `docs/observability.md` (Grafana section) and `deploy/grafana/README.md` to describe the sections and concurrency bar chart.
- [x] 3.2 Run `bun run lint`, `bun run typecheck`, `bun test`, `JSON.parse` on the dashboard, and `bunx openspec validate --all --strict`.
- [x] 3.3 Visual QA with local Grafana 11.3.1 + Prometheus 2.54.1 + fake exporter via render API; fixed Resets at epoch-ms/override and Infinity unlimited mapping found during rendering.
- [x] 3.4 Archive the change, commit, push, and verify release workflows.
