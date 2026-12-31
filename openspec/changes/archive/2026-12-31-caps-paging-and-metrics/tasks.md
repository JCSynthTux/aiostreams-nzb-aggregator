# Tasks

## 1. Metrics pre-registration

- [x] 1.1 Add `preregister(labels?)` to counter/gauge/histogram handles in `src/metrics.ts` and expose every histogram bucket, `_sum`, and `_count` at 0.
- [x] 1.2 Extend `createAggregatorMetrics(registry, { indexers })` to pre-register all label combinations for configured indexers (enabled and disabled): both per-indexer histograms, request counter for all 3 statuses, error counter for all 4 reasons, results/grabs counters, active gauge, plus the unlabeled search histogram/counters.
- [x] 1.3 Pass all configured indexer names from `createRuntimeDeps` in `src/server.ts`.
- [x] 1.4 Add `min: 0` to every panel and `noValue: "0"` to non-latency panels in the Grafana dashboard JSON, carry latency quantiles across quiet periods with `spanNulls: true` and a 30m window, regenerate `dashboard-configmap.yaml`, and keep `scripts/grafana-dashboard.test.ts` green.
- [x] 1.5 Extend `src/metrics.test.ts` and `src/integration.test.ts`; update docs/observability pre-registration and dashboard notes.

## 2. Caps category table

- [x] 2.1 Replace the category name table with the standard 22-id Newznab/NNTMUX tree and export it.
- [x] 2.2 Extend `DEFAULT_CATS` with 2070, 2080, 2090; update `docs/configuration.md`.
- [x] 2.3 Add exact id→name and caps subcat tests in `src/newznab.test.ts`.

## 3. Depth-aware upstream paging

- [x] 3.1 Add `parseUpstreamRssWithMeta` parsing `<newznab:response offset total>`; keep `parseUpstreamRss` delegating.
- [x] 3.2 Add `aggregator.maxUpstreamPages` (1–3, default 2) and `aggregator.pagingBudgetMs` (default 2500) to config schema and runtime config; validate strictly.
- [x] 3.3 Implement paging phases/rounds in `src/search.ts` with window stop, page cap, shared paging budget, per-indexer timeout clamping, partial outcomes, `fetchedPages`/`upstreamTotal`/`partial`, and `total = mergedUniqueCount + remainingUpstream`.
- [x] 3.4 Add `capsMaxResults` and wire achievable `limits max` into `t=caps`.
- [x] 3.5 Add `pages`/`partial`/`upstreamTotal` to request log `indexers` outcomes.
- [x] 3.6 Add paging tests in `src/search.test.ts`, config validation tests, `src/integration.test.ts` 150-results-across-two-pages test, and caps max/log tests.
- [x] 3.7 Update `docs/configuration.md`, `docs/api.md`, `docs/observability.md`, `docs/troubleshooting.md`, `config.example.yaml`, and `README.md`.

## 4. Validation, smoke, and archive

- [x] 4.1 Run `bun run lint`, `bun run typecheck`, `bun test`, `bunx openspec validate --all --strict`.
- [x] 4.2 Run local smoke in `/tmp/opencode/agg-paging/` with two fake indexers (150 across 2 pages with max 100, and 40) plus a disabled pre-registered indexer; verify items, total, request log pages/partial, fresh zero metric lines, and caps `<limits>`.
- [x] 4.3 Archive with `bunx openspec archive caps-paging-and-metrics -y` and verify `bunx openspec validate --all --strict`.
- [x] 4.4 Format touched markdown, commit in three Conventional Commits plus archive commit, push, and verify auto-release and release workflow.
