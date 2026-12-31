# Proposal

## Why

The grab latency panel still looks wrong even after latency panels moved to a 30-minute window with `spanNulls: true`: NZB grabs are rare, so most 30-minute windows have zero observations and `histogram_quantile` over all-zero buckets returns `NaN` (not `null`). Grafana does not bridge `NaN` with `spanNulls`, so the line breaks or drops out. In addition, the default histogram buckets (`0.1, 0.25, 0.5, 1, 2.5, 5, …`) are coarse for grab and upstream latencies in the sub-second to low-second range, so interpolated quantiles jump between widely spaced bucket bounds. The grab duration HELP text and panel description also understate what is actually measured.

Separately, operators report that `aggregator_active_upstream_requests` is always 0. The gauge is in fact incremented before each upstream fetch and decremented when the response completes or is cancelled; upstream requests last well under a second, and Prometheus scrapes every 15–30 seconds, so the instantaneous sample almost always lands between requests. The bundled dashboard exposed the raw gauge, which made it look broken.

## What Changes

- **Dashboard NaN guard:** every latency `histogram_quantile` query ends with `>= 0`. PromQL comparisons are false for `NaN`, so empty windows yield no sample (a Grafana gap) that `spanNulls` bridges instead of a broken `NaN` line.
- **Grab latency window:** search and upstream latency keep a 30m rate window; the sparse grab latency panel uses a 1h rate window. Latency panels set `unit: "s"` and `decimals: 2`.
- **Histogram buckets:** refine `DEFAULT_HISTOGRAM_BUCKETS` to `0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5, 7.5, 10, 30` seconds (+ `+Inf`) so quantile interpolation is smooth around sub-second and low-second latencies. This changes bucket boundaries for all three histograms, which is acceptable before 1.0 because the bundled dashboard is the only consumer shipped with the project.
- **Metric semantics documentation:** update the `aggregator_grab_duration_seconds` HELP text (and panel/docs wording) to say it measures from the verified grab request through upstream fetch/redirects and response-prefix classification until NZB streaming starts, excluding the rest of the body stream. Mark `aggregator_active_upstream_requests` HELP as instantaneous.
- **Active-request panels:** show 5-minute peaks with `max_over_time(...[5m])`: `sum(max_over_time(aggregator_active_upstream_requests{...}[5m]))` for the top stat (retitled "Peak in-flight (5m)") and `sum by (indexer) (max_over_time(aggregator_active_upstream_requests{...}[5m]))` for the per-indexer panel, with descriptions explaining why the raw gauge is usually 0 at scrape time.
- **Tests and docs:** add a delayed-upstream test asserting the active gauge reads at least 1 in flight and returns to 0; extend metrics and dashboard tests; update `docs/observability.md`; regenerate the dashboard ConfigMap.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `metrics`: default histogram bucket boundaries; grab duration observation semantics (fetch + prefix classification until stream start); active gauge documented as an instantaneous gauge sampled via `max_over_time`.
- `observability-dashboard`: latency panel NaN guard, grab 1h window, latency unit/decimals; active-request panels show 5-minute peak concurrency; documentation requirements for these panels.

## Out of Scope

- Adding new metrics (for example a concurrency counter or histogram); no new metric families are introduced.
- Changing when the active gauge increments/decrements (it already brackets the upstream request correctly).
- Changing dashboard layout, panel IDs, or provisioning.
- Preserving old histogram bucket boundaries (pre-1.0 breaking change, documented).
