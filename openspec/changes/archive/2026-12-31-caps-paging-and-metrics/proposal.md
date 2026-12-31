# Proposal

## Why

Three related defects surfaced while operating the aggregator against three paid upstream indexers:

1. **Metrics gaps on idle periods.** Prometheus histograms and labeled metric series only appear after their first observation. `histogram_quantile(rate(..._bucket[5m]))` and `rate()` therefore show missing lines/gaps in Grafana until traffic arrives, and per-indexer series vanish until that indexer is first used.
2. **Wrong caps category tree.** `t=caps` advertised swapped TV ids (5010 as Foreign, 5020 as SD, 5030 as HD, ...) and omitted movie categories 2070–2090. AIOStreams ignores categories, but other Newznab clients route by them.
3. **Shallow upstream window.** Every configured user indexer advertises `limits max="100"` and counts each API call against a daily quota. The aggregator only fetched one page per indexer and never read upstream `<newznab:response total>`, so anything past the first page was unreachable while `t=caps` advertised `max="1000"` though real depth was only ~N×100.

## What Changes

- **Metrics:** `histogram`/`counter`/`gauge` handles gain `preregister(labels?)`; `createAggregatorMetrics(registry, { indexers })` pre-registers every label combination for all configured indexers (enabled and disabled) at zero, including every histogram bucket, `_sum`, and `_count`. `createRuntimeDeps` passes all configured indexer names. The Grafana dashboard sets `min: 0` on every panel, `noValue: "0"` on non-latency panels, and carries latency quantiles forward across idle periods with `spanNulls: true` and a 30m window (no new panels).
- **Caps categories:** replace the category name table with the standard Newznab/NNTMUX 22-id movie/TV tree and extend `DEFAULT_CATS` with 2070, 2080, 2090.
- **Depth-aware paging:** parse upstream `<newznab:response offset total>`; add `aggregator.maxUpstreamPages` (1–3, default 2) and `aggregator.pagingBudgetMs` (positive integer, default 2500); fetch sequential pages per indexer within the shared budget/deadline and quota-aware window check; expose `fetchedPages`, `upstreamTotal`, `partial` in outcomes and `pages`/`partial`/`upstreamTotal` in request logs; compute honest `total = mergedUniqueCount + remainingUpstream`; advertise achievable `limits max = min(maxResults, Σ enabled maxUpstreamLimit × maxUpstreamPages)`.
- Update docs, config example, tests, and archive the OpenSpec change.

## Capabilities

### New Capabilities

- None.

### Modified Capabilities

- `metrics`: pre-registered zero series on a fresh process for every configured indexer and metric family.
- `aggregator-search-fanout`: paged upstream window, paging depth/budget rules, partial outcomes, and honest merged total.
- `configuration-and-secrets`: `aggregator.maxUpstreamPages` and `aggregator.pagingBudgetMs` schema, defaults, and validation.
- `newznab-api-compatibility`: standard category tree in caps, achievable `limits max`, and updated response total semantics.
- `observability-dashboard`: zero-value rendering configuration (`noValue: "0"`, `min: 0`) on all panels.

## Out of Scope

- Cross-indexer deduplication of the unfetched upstream remainder (impossible without fetching it; `total` is documented as an upper-bound estimate).
- Persistent/cross-restart metrics or stored paging state (the aggregator remains stateless; paging is per search).
- New config keys beyond `maxUpstreamPages` and `pagingBudgetMs`, new metric names/labels, or new dashboard panels.
- Changing upstream query ordering or adding upstream `total`-based catalog crawling beyond the requested window.
