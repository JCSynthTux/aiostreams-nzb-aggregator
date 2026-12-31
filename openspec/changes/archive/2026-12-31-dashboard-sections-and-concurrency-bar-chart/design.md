# Design

## Sections and grid layout

Grafana's 24-column grid is laid out explicitly with `gridPos` for deterministic placement. Six full-width (`w: 24`, `h: 1`), non-collapsed row panels divide the dashboard:

1. **Overview** — four `stat` panels (`w: 6`, `h: 4`) on one row, then `Search rate (req/s)` (`w: 12`, `h: 8`) and stacked `Upstream requests by indexer` (`w: 12`, `h: 8`).
2. **Search** — `Search latency (p50 / p90 / p99)` (`w: 12`, `h: 8`) and stacked-bar `Results per indexer` (`w: 12`, `h: 8`), then `Results share by indexer (24h)` bar gauge (`w: 12`, `h: 8`), then a `Search duration histogram` `heatmap` (`w: 12`, `h: 8`) beside the bar gauge using `sum by (le) (rate(aggregator_search_duration_seconds_bucket{instance=~"$instance"}[5m]))` with Prometheus `format: "heatmap"`.
3. **Indexers** — `Requests by indexer and status` and `Errors by indexer and reason` stacked bars on one row, then `Upstream latency per indexer (p50 / p90)` and `Peak upstream concurrency (5m)` on the next row.
4. **NZB grabs** — `Grabs by indexer (24h)` bar gauge and `Grab rate per indexer` on one row, then full-width `Grab latency (p50 / p90 / p99)`.
5. **Quotas** — API and NZB quota used bar gauges plus keyed health stat panels (`Quota exhausted`, `Quota store up`) on one row, then `Quota limits` and `Resets at` tables side by side.
6. **Errors & health** — `Errors table (24h)` and `Store errors` side by side.

Every non-row panel has a unique id; retained panels keep their existing ids so Grafana view state remains valid, and new panels (including new rows) use ids ≥ 100. `scripts/grafana-dashboard.test.ts` validates unique ids, `x + w ≤ 24`, section ordering, and that no two panels or rows overlap in the grid.

## Peak upstream concurrency bar chart

The bar chart reproduces the existing per-indexer peak query but renders it as `barchart`:

```promql
sum by (indexer) (max_over_time(aggregator_active_upstream_requests{instance=~"$instance", indexer=~"$indexer"}[5m]))
```

The target uses `instant: true`, `range: false`, and `format: "table"` so the indexer label becomes a string field. The panel sets `xField: "indexer"`, `orientation: "horizontal"`, `showValue: "auto"`, `barWidth: 0.7`, `groupWidth: 0.7`, `unit: "short"`, `min: 0`, and `decimals: 0`. The description retains the explanation that the gauge is instantaneous, usually 0 at scrape time, and that `max_over_time` over the last 5 minutes captures peaks. The old per-indexer `timeseries` panel (id 15) is removed; the `Peak in-flight (5m)` stat (id 5) stays in Overview.

## Visual polish

- Series panels default to Grafana's `palette-classic` palette; status/health semantics use fixed colors: success `#73BF69`, error `#F2495C`, timeout/warning `#FADE2A`, with thresholds 0.02/0.10 on the error ratio and 0.70/0.90 on quota usage.
- Units: `reqps` for request/search/grab/error rates, `s` (2 decimals) for latency histograms, `percentunit` (0–1) for ratios, `short` for counts, `dateTimeAsIso` for quota resets.
- Timeseries use bottom legends shown for multi-series queries and hidden for the single-series `Search rate (req/s)` panel; tooltips are `mode: "multi"`, `sort: "desc"`.
- Stat panels use `graphMode: "area"`, `orientation: "auto"`, `textMode: "auto"`, and `reduceOptions: { calcs: ["lastNotNull"], fields: "", values: false }`. (`fields` is left at Grafana's empty default so numeric fields are selected; a `^$` regex matches no numeric field and would render every stat as no-data.)
- Quota percentage expressions drop the `100 *` multiplier so the raw value is a 0–1 ratio matching `percentunit` thresholds. `Quota store up` maps `1` to `UP`/green and `0` to `DOWN`/red.
- Retained query invariants: latency queries end with `>= 0`, use 30m windows (1h for grabs), and retain `spanNulls: true` with no `noValue`; non-latency panels set `noValue: "0"` and every panel sets `min: 0`.

## Tests and docs

`scripts/grafana-dashboard.test.ts` adds tests for section ordering and grid non-overlap, bar chart options, status overrides, quota percentunit thresholds, store-up mappings, stat/legend/tooltip polish, and the retained/new panel id policy. The generated ConfigMap is regenerated and checked verbatim. Documentation describes the six sections and the bar chart while keeping the latency-window, NaN-guard, and `max_over_time` notes.
