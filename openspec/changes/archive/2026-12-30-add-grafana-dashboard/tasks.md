# Tasks

## 1. Dashboard and provisioning artifacts

- [x] 1.1 Add the Grafana 10/11 dashboard JSON `deploy/grafana/dashboards/aiostreams-nzb-aggregator.json` with `DS_PROMETHEUS`, `instance`, and `indexer` variables and panels covering searches, latency, per-indexer requests/errors/results/grabs, active requests, and a 24h error table.
- [x] 1.2 Add Grafana provisioning examples under `deploy/grafana/provisioning/` and `deploy/grafana/README.md`.
- [x] 1.3 Add `scripts/gen-dashboard-configmap.ts` and generate `deploy/grafana/dashboard-configmap.yaml` with label `grafana_dashboard: "1"`.
- [x] 1.4 Add `scripts/grafana-dashboard.test.ts` asserting JSON validity, defined metric usage, verbatim ConfigMap embedding, variables/datasource, and provisioning YAML parsing.

## 2. Documentation

- [x] 2.1 Add a "Grafana dashboard" section to `docs/observability.md` and link it from `docs/deployment.md` and `README.md`.

## 3. Validation and archive

- [x] 3.1 Run `bun run lint`, `bun run typecheck`, `bun test`, `bunx openspec validate add-grafana-dashboard --strict`, `Bun.JSON.parse` on the dashboard, and `Bun.YAML.parse` on the provisioning and ConfigMap files.
- [x] 3.2 Archive with `bunx openspec archive add-grafana-dashboard -y` and verify `bunx openspec validate --all --strict`.
