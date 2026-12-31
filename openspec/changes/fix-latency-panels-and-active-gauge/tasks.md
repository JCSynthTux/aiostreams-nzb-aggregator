# Tasks

## 1. Spec and metrics

- [x] 1.1 Write proposal, design, tasks, and spec deltas for `fix-latency-panels-and-active-gauge`.
- [x] 1.2 Refine `DEFAULT_HISTOGRAM_BUCKETS`, update grab-duration and active-gauge HELP text, and extend `src/metrics.test.ts`.
- [x] 1.3 Add a delayed-upstream active gauge test in `src/upstream-client.test.ts` and confirm inc/dec correctness.

## 2. Dashboard

- [x] 2.1 Guard all latency quantiles with `>= 0`, switch grab latency to a 1h window, set unit/decimals and descriptions, switch active-request panels to 5-minute `max_over_time` peaks, and regenerate `deploy/grafana/dashboard-configmap.yaml`.
- [x] 2.2 Update `scripts/grafana-dashboard.test.ts` for NaN guard, windows, active peak expressions, and unit/decimals.

## 3. Docs and validation

- [x] 3.1 Update `docs/observability.md` (bucket list, grab-duration semantics, NaN guard, windows, active gauge rationale and peak queries).
- [x] 3.2 Run `bun run lint`, `bun run typecheck`, `bun test`, `bunx openspec validate --all --strict`, and dashboard JSON/test checks.
- [x] 3.3 Run a local smoke printing the final PromQL expressions for the grab latency and active-request panels.
- [x] 3.4 Archive the change, validate all specs strict, commit, push, and verify the auto-release and release workflows.
