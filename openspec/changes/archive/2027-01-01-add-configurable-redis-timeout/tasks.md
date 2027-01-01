# Tasks

## 1. Configuration and startup wiring

- [x] 1.1 Add `aggregator.quotaStoreTimeoutMs` to the aggregator configuration schema as a positive integer defaulting to 500, reject non-positive and non-integer values at startup with an error naming the field, and expose the resolved value in the runtime configuration. Verification: the configuration tests cover the default, an accepted value, and a rejected value.
- [x] 1.2 Pass the resolved configuration value to the quota store at startup in place of the hard-coded 500, leaving the store's own 500 millisecond fallback in place for direct callers. Verification: a test asserts that the configured value reaches the quota store, and the existing quota store tests still pass.
- [x] 1.3 Document the new setting, its default, and its per-operation latency cost in `docs/configuration.md`, `docs/deployment.md`, and `docs/troubleshooting.md`, add it to the committed example configuration, and update the quota documentation diagrams where they state a fixed 500 millisecond timeout. Verification: the documented key and default match the schema, the example configuration validates, and the documentation tests pass.

## 2. Validation

- [x] 2.1 Run the full project validation and confirm it is green: `bun run check`. Verification: the command exits zero with lint, typecheck, and tests all passing.
- [x] 2.2 Run the strict OpenSpec validation for this change and confirm it is green: `bunx openspec validate add-configurable-redis-timeout --strict`. Verification: the command exits zero and reports the change as valid.
- [x] 2.3 Confirm the change artifacts are internally consistent: every requirement in the spec deltas is covered by at least one task, and every task names a path that exists in the repository or is created by an earlier task in this checklist. Verification: report any requirement with no covering task and any task naming a path no earlier task creates.
