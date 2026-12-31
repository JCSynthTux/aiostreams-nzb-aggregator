# Design

## Why the grab latency panel looked odd

1. **`NaN` is not a gap.** `histogram_quantile` returns `NaN` when the summed `rate()` of all buckets is zero, which happens whenever the rate window contains no observations. All series are pre-registered at zero, so `rate(...[30m])` is 0 (not missing) during quiet periods and `histogram_quantile` evaluates to `NaN`. Grafana renders `NaN` as a break in the line (`spanNulls` only bridges nulls), so sparse grabs made the panel spike and disappear. Wrapping each quantile expression with `>= 0` filters `NaN` samples because any comparison with `NaN` is false; the sample disappears from the Prometheus range result, Grafana sees a null, and `spanNulls: true` carries the last known quantile across the quiet period.
2. **Sparse samples in a short window.** Grabs are a few per hour, so a 30-minute window is empty most of the time. The grab panel uses a 1-hour `rate()` window; search and upstream latency keep 30 minutes. The NaN guard still handles any remaining empty window honestly (a gap after a long quiet period).
3. **Coarse buckets.** `aggregator_grab_duration_seconds` is observed from `grab.ts` `startedAt` (set after token verification, before quota reservation) until the upstream response body prefix has been classified as NZB content and the stream is about to be returned. Typical values are around 0.2–1.5 s. The old buckets jumped from 0.5 to 1 s and from 1 to 2.5 s, so `histogram_quantile` interpolation produced step-like jumps between bucket bounds. The refined default buckets are `0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5, 7.5, 10, 30` seconds plus `+Inf`. This is a breaking bucket change for any external dashboards/recording rules, accepted pre-1.0; the bundled dashboard and tests are updated in the same change.

The measurement is not headers-only: it includes quota reservation, redirects, upstream fetch, and the body-prefix peek (`classifyGrabBody`, up to 16 KiB) needed to detect Newznab error documents, then stops before streaming the remaining NZB body to the client. The HELP text and panel description are updated to say this instead of the vague "fetch-to-stream" wording.

## Active upstream requests

`executeFetch` in `src/upstream-client.ts` increments `aggregator_active_upstream_requests` before calling `fetch()` and decrements it in `finish()`, which runs exactly once when the fetch fails, headers are rejected, the body stream completes, errors, or is cancelled. The existing gate-based test already showed the gauge reads 1 while a request is held open and returns to 0 after the body is consumed; a new test with a 300 ms delayed upstream samples the gauge mid-flight and confirms `>= 1`, then `0` after completion. Startup pre-registration only creates the series at 0 and never resets later values.

Because requests complete in well under a second and Prometheus scrapes every 15–30 s, raw samples almost always read 0. The dashboard therefore queries peaks over 5 minutes:

```promql
sum(max_over_time(aggregator_active_upstream_requests{instance=~"$instance", indexer=~"$indexer"}[5m]))
sum by (indexer) (max_over_time(aggregator_active_upstream_requests{instance=~"$instance", indexer=~"$indexer"}[5m]))
```

`max_over_time` is applied to the raw gauge range vector (scrape samples) before aggregating, rather than `max_over_time(sum(...)[5m:])`: a subquery defaults to the evaluation interval (often 1m) and can step over a one-scrape peak. Peak visibility still depends on a scrape landing while a request is in flight; bursts or slow responses make peaks more likely, and the panel descriptions explain this.

## NaN-guarded quantile expressions

```promql
histogram_quantile(0.5, sum by (le) (rate(aggregator_search_duration_seconds_bucket{instance=~"$instance"}[30m]))) >= 0
histogram_quantile(0.5, sum by (le, indexer) (rate(aggregator_indexer_request_duration_seconds_bucket{indexer=~"$indexer", instance=~"$instance"}[30m]))) >= 0
histogram_quantile(0.5, sum by (le) (rate(aggregator_grab_duration_seconds_bucket{instance=~"$instance", indexer=~"$indexer"}[1h]))) >= 0
```

The comparison keeps labels (`instance`, `indexer`) so legends still show the per-indexer series, and drops `NaN` samples. Latency panels set `unit: "s"` and `decimals: 2`.
