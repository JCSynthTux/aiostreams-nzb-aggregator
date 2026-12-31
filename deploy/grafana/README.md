# Grafana dashboard

Bundled Grafana 10/11 dashboard for the aggregator's Prometheus metrics:

- `dashboards/aiostreams-nzb-aggregator.json` — source of truth (Grafana `schemaVersion` 39, uid `aiostreams-nzb-aggregator`).
- `provisioning/dashboards/dashboards.yaml` — example file-based dashboard provider.
- `provisioning/datasources/datasources.yaml` — commented example Prometheus datasource.
- `dashboard-configmap.yaml` — generated Kubernetes ConfigMap with the `grafana_dashboard: "1"` label; do not edit by hand.

The dashboard uses a `DS_PROMETHEUS` datasource variable so it can be pointed at any Prometheus datasource, plus `instance` and `indexer` filters. Panels are grouped into **Overview**, **Search**, **Indexers**, **NZB grabs**, **Quotas**, and **Errors & health** sections. Highlights include 24h search/grab stat panels, latency quantiles (p50/p90/p99), per-indexer request/error/latency breakdowns, a **Peak upstream concurrency (5m)** bar chart showing the 5-minute `max_over_time` peak of the instantaneous in-flight gauge per indexer, quota usage bar gauges and tables, and a 24h error table. Every query only uses metric families documented in [`../../docs/observability.md`](../../docs/observability.md#metrics-reference).

## Import via the Grafana UI

1. Open **Dashboards → New → Import**.
2. Upload `dashboards/aiostreams-nzb-aggregator.json`.
3. Select your Prometheus datasource for `DS_PROMETHEUS` and import.

## Provision via files (Docker / system Grafana)

Mount the files into Grafana, for example:

```sh
docker run --rm -p 3000:3000 \
  -v "$PWD/deploy/grafana/provisioning/dashboards/dashboards.yaml:/etc/grafana/provisioning/dashboards/dashboards.yaml:ro" \
  -v "$PWD/deploy/grafana/provisioning/datasources/datasources.yaml:/etc/grafana/provisioning/datasources/datasources.yaml:ro" \
  -v "$PWD/deploy/grafana/dashboards:/var/lib/grafana/dashboards:ro" \
  grafana/grafana:latest
```

`dashboards.yaml` loads every JSON file from `/var/lib/grafana/dashboards` into an `AIOStreams` folder. The datasource example is entirely commented out so it is safe to mount alongside an existing Grafana setup; uncomment and adjust it if Grafana has no Prometheus datasource yet.

## Kubernetes / kube-prometheus-stack

Apply the generated ConfigMap:

```sh
kubectl apply -f deploy/grafana/dashboard-configmap.yaml
```

Its `grafana_dashboard: "1"` label lets the kube-prometheus-stack Grafana sidecar (or any dashboard sidecar configured with `label: grafana_dashboard`, `labelValue: "1"`) load the dashboard automatically. The embedded JSON is protected against drift by `scripts/grafana-dashboard.test.ts`.

For Helm-managed Grafana, either keep the sidecar, or mount the ConfigMap through `dashboardProviders` / `dashboardsConfigMaps`:

```yaml
grafana:
  sidecar:
    dashboards:
      enabled: true
      label: grafana_dashboard
      labelValue: "1"
  dashboardProviders:
    dashboardproviders.yaml:
      apiVersion: 1
      providers:
        - name: default
          folder: AIOStreams
          type: file
          options:
            path: /var/lib/grafana/dashboards/default
  dashboardsConfigMaps:
    default: aiostreams-nzb-aggregator-dashboard
```

## Regenerating the ConfigMap

Edit `dashboards/aiostreams-nzb-aggregator.json`, then run:

```sh
bun run scripts/gen-dashboard-configmap.ts
```

Run `bun test scripts/grafana-dashboard.test.ts` to verify that every panel query references a metric defined in `src/metrics.ts` and that the ConfigMap embeds the dashboard verbatim.
