# Design: caps, depth-aware paging, and zero-initialized metrics

## 1. Metrics pre-registration

Prometheus distinguishes a series that exists with value `0` from a series that does not exist yet. In PromQL `rate()` over a missing series produces no samples, and `histogram_quantile()` over missing buckets produces gaps; Grafana draws holes until first traffic. Labeled histograms/counters only appear for label combinations already observed, so a configured-but-unused or disabled indexer has no series at all.

- `MetricsRegistry` handles (`CounterHandle`, `GaugeHandle`, `HistogramHandle`) add `preregister(labels?)`, which creates the child series at zero. Unlabeled families already create a zero series at registration; labeled histogram/counter/gauge combinations are created explicitly.
- `createAggregatorMetrics(registry, { indexers })` pre-registers, for every configured indexer (enabled and disabled): both indexer histograms, request counter for all three statuses, error counter for all four reasons, search-results counter, grabs counter, and active-requests gauge. The unlabeled search histogram and counters are exposed at 0 as before.
- `createRuntimeDeps` passes `config.indexers.map((indexer) => indexer.name)`; no metric names, labels, buckets, or ordering change. `+Inf` remains the last bucket and is emitted once.
- Dashboard: all-zero buckets make `histogram_quantile` return NaN until observations exist. Every panel gets `min: 0`; non-latency panels get `noValue: "0"` so empty results render as 0; latency panels use a 30m `rate()` window with `custom.spanNulls: true` so the last quantile carries across quiet periods until 30m without observations; the error-ratio denominator is clamped so idle periods read 0 instead of NaN. Legends are retained and no panels were added.

## 2. Standard category tree

`NEWZNAB_CATEGORY_NAMES` uses the standard Newznab/NNTMUX mapping:

- Movies: 2000 Movies, 2010 Foreign, 2020 Other, 2030 SD, 2040 HD, 2045 UHD, 2050 BluRay, 2060 3D, 2070 DVD, 2080 WEB-DL, 2090 x265.
- TV: 5000 TV, 5010 WEB-DL, 5020 Foreign, 5030 SD, 5040 HD, 5045 UHD, 5050 Other, 5060 Sport, 5070 Anime, 5080 Documentary, 5090 x265.

`DEFAULT_CATS` includes all 22 ids in the same order. Some indexers swap ids (Miatrix swaps 2050/2060); the aggregator advertises the standard meaning and operators can use per-indexer `catMap` if an upstream requires a swap.

## 3. Depth-aware upstream paging

### Parsing metadata

`parseUpstreamRssWithMeta(xmlText)` returns `{ items, total?, offset? }` from the channel's `newznab:response` element (also tolerating an unprefixed `<response>` or alternate prefix). `total`/`offset` are only accepted when they are non-negative safe integers; invalid/missing values are ignored. `parseUpstreamRss(xmlText)` delegates and still returns `ParsedItem[]`.

### Algorithm

Let `limit = min(offset + limit, maxResults, indexer.maxUpstreamLimit)` for the client's effective offset/limit (`limit` is the per-request clamp; `maxUpstreamLimit` keeps its meaning). `windowEnd = offset + limit` (clamped to `maxResults` by pagination). `pagingDeadline = searchStartedAt + pagingBudgetMs` (shared across the search, measured from search start so extra pages cannot push the search past the timeout/AIOStreams budget).

1. **Phase 1 (parallel):** every enabled indexer fetches page 1 (`offset=0`, `limit`).
2. Compute merged unique count across fetched items using the existing dedup rules.
3. **Paging rounds (parallel across indexers, sequential per indexer):** an indexer is eligible for another page when: page 1 succeeded; its previous page had `rawCount >= limit` (full page); when upstream reported `total`, `offset + limit < total`; the merged unique count so far is `< windowEnd`; pages fetched `< maxUpstreamPages`; and the remaining per-indexer timeout and shared paging budget are at least 1 ms. Eligible indexers each request the next page (`offset += limit`, same `limit`) with `timeoutMs = floor(min(indexerDeadline - now, pagingDeadline - now))`. After each round the merged unique count is recomputed; paging stops once it fills `windowEnd`.
4. **Stop conditions:** short page, `offset + limit >= total`, page cap, budget/timeout exhaustion, or a later-page error. A later-page error does not discard already-fetched pages: the indexer remains `status: "success"` with the items fetched so far and is marked partial. Page 1 failure remains an `error` outcome with `fetchedPages: 0`.
5. Every upstream page is a separate fetch, so existing request/duration/error metrics count pages automatically; `aggregator_search_results_total{indexer}` increments per parsed page.

Outcomes include `fetchedPages` always, `upstreamTotal` when the indexer reported `<newznab:response total>`, and `partial: true` when more upstream rows remained than were fetched (pages known/possible remainder after pages cap, budget, later-page error, or the window already being filled by earlier pages). Request logs map these to `pages`, `upstreamTotal`, and `partial`.

### Total semantics

`total = mergedUniqueCount + remainingUpstream`, where

`remainingUpstream = Σ max(0, total_i − fetched_i)` over indexers that reported `total`, and `fetched_i` is the count of raw parsed upstream rows fetched across that indexer's pages (before mapping drops).

- When every indexer was fully fetched, `remainingUpstream = 0` and `total` equals the merged deduplicated count (same as before for one-page fetches).
- When paging stopped early, `total` adds the unfetched upstream row estimate. This is an **upper bound** because cross-indexer duplicates in the unfetched remainder cannot be known without fetching it; `mergedUniqueCount` is exact for what was fetched.
- `total` can exceed `maxResults` — it describes upstream rows, while the local slice is still `[offset, offset+limit)` clamped to `maxResults`.

### Quota-aware window stop

The `merged unique count so far < offset + limit` condition means page-1 results from all indexers that already fill the requested client window prevent any extra upstream API calls. This matters under daily quotas: a typical AIOStreams `limit=100` request with three full page-1 responses needs no page 2, while a `limit=1000` request pages depth-aware.

### Caps limits max

`t=caps` `limits max` is `min(aggregator.maxResults, Σ enabled indexer.maxUpstreamLimit × aggregator.maxUpstreamPages)`. Disabled indexers contribute 0. With three enabled indexers at `maxUpstreamLimit: 100` and default `maxUpstreamPages: 2`, caps advertises 600 instead of 1000. `<limits default>` stays 100.

## Trade-offs

- Stateless per-search paging; no cached pagination cursors or cross-search budget. Daily-quota safety relies on `maxUpstreamPages` (max 3) plus the window stop and paging budget.
- Sequential pages per indexer keep within per-indexer timeouts and avoid burst concurrency; indexers still fan out in parallel.
- Pre-registering all label combinations increases `/metrics` output slightly (bounded by configured indexers × fixed enums × default buckets) and keeps label cardinality low and deterministic.
