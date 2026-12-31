# Proposal

## Why

Operators asked for the dashboard to be organized into clear sections and for peak upstream concurrency to be shown as a bar chart instead of a timeseries. The current dashboard is a flat list of 22 panels with a single accidental **Quotas** row, and the per-indexer active-request panel uses a timeseries that hides the instantaneous gauge's 5-minute peak behind a line chart.

## What Changes

- Restructure `deploy/grafana/dashboards/aiostreams-nzb-aggregator.json` into six non-collapsed section rows, in order: **Overview**, **Search**, **Indexers**, **NZB grabs**, **Quotas**, and **Errors & health**, keeping retained panel ids stable and assigning new panels ids ≥ 100.
- Add four Overview stat panels (Searches (24h), NZB grabs (24h), Upstream error ratio (5m), Peak in-flight (5m)) plus Search rate (req/s) and stacked Upstream requests by indexer timeseries.
- Fill the Search section with a Search duration histogram heatmap next to Results share by indexer (24h).
- Add a **Peak upstream concurrency (5m)** `barchart` panel in **Indexers** using an instant table query over `sum by (indexer) (max_over_time(aggregator_active_upstream_requests{...}[5m]))` with `xField: "indexer"`, horizontal orientation, and `decimals: 0`; remove the old timeseries version of the per-indexer active-request panel. Keep the `Peak in-flight (5m)` summary stat.
- Polish panels consistently: classic palette for series, fixed semantic colors for status/quota/health thresholds and overrides, `reqps`/`s`/`percentunit`/`short`/`dateTimeAsIso` units, bottom legends on multi-series timeseries, `multi` tooltips sorted descending, stat area sparklines, and concise panel descriptions.
- Update `scripts/grafana-dashboard.test.ts` for the new panel types, sections, grid validation, bar chart options, and status/quota/health styling; regenerate `deploy/grafana/dashboard-configmap.yaml`.
- Update `docs/observability.md` and `deploy/grafana/README.md` to describe the sections and the concurrency bar chart.
- Keep all metric names/labels in `src/metrics.ts` unchanged and keep `templating` and `DS_PROMETHEUS` wiring unchanged.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `observability-dashboard`: dashboard layout is organized into non-collapsed section rows; the per-indexer active-upstream-request panel is a bar chart (with an instant `max_over_time` query) while the summary stat is retained; multi-series timeseries retain legends while single-series hide them.

## Out of Scope

- Changing metric names, labels, HELP text, or pre-registration.
- Adding new metrics or recording rules.
- Changing provisioning paths or ConfigMap metadata.
