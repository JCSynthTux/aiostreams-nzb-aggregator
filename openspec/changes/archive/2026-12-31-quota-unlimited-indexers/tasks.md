# Tasks

## 1. Configuration and semantics

- [x] 1.1 Write proposal, design, tasks, and spec deltas for `quota-unlimited-indexers`.
- [x] 1.2 Extend config schema/resolution with `quotas: unlimited`, per-unit `api`/`nzb: unlimited`, mixed finite/unlimited units, and rejection of `limit: "unlimited"`/`null` with a clear message.
- [x] 1.3 Require `redisUrl` only for enabled finite quota units; keep unlimited-only configs loadable without Redis.
- [x] 1.4 Implement unlimited count-only reservations with sentinel limit in store/manager, in-band exhaustion with `configured: "unlimited"` warning and `"unlimited"` log label, and stateless unlimited-only runtime wiring.

## 2. Metrics and dashboard

- [x] 2.1 Format `+Inf` in metrics output, export unlimited limits as `+Inf`, count usage with store, and omit `_used` plus quota-store series for unlimited-only configs without a store.
- [x] 2.2 Exclude `+Inf` limits from Grafana percentage panels, add the "Quota limits" table with `+Inf → unlimited`, regenerate the ConfigMap, and update dashboard tests.

## 3. Tests and docs

- [x] 3.1 Add config, metrics, quota store, search, grab, and HTTP integration tests for unlimited forms, mixed indexers, in-band exhaustion, and the no-store rule.
- [x] 3.2 Update `docs/configuration.md`, `docs/observability.md`, `docs/troubleshooting.md`, `README.md`, and `config.example.yaml`.
- [x] 3.3 Update the archify quota reservation sequence and quota lifecycle diagrams with the unlimited count-only branch and export HTML/SVG.

## 4. Validation and archive

- [x] 4.1 Run `bun run lint`, `bun run typecheck`, `bun test`, `bunx openspec validate --all --strict`, and dashboard JSON/test checks.
- [x] 4.2 Run local smoke with capped and unlimited indexers; verify skipped capped indexer, always-queried free indexer, request log quota fields, and `/metrics` `+Inf`/used/exhausted lines.
- [x] 4.3 Archive `quota-unlimited-indexers` and validate all specs strict.
- [x] 4.4 Commit, push, and verify auto-release and release workflow.
