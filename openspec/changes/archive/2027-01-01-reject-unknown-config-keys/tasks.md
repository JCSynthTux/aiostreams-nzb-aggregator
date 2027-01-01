# Tasks

## 1. Proposal and spec delta

- [x] 1.1 Write proposal, design, tasks, and the `configuration-and-secrets` delta for `reject-unknown-config-keys`.
- [x] 1.2 Validate the change with `bunx openspec validate reject-unknown-config-keys --strict`.

## 2. Strict configuration and secrets validation

- [x] 2.1 Apply `.strict()` to every config and secrets object schema.
- [x] 2.2 Guard legacy quota key shapes with targeted errors (`indexers[].api`/`nzb`, `aggregator.api`/`nzb`, `limit: "unlimited"`/`null`).
- [x] 2.3 Strip `x-`/`_` prefixed keys recursively before validation and document the rule.
- [x] 2.4 Augment unknown-key errors with JSON path, unexpected key(s), and accepted keys while never echoing secret values.

## 3. Tests and docs

- [x] 3.1 Add tests for unknown keys at every level, legacy hints, `limit: unlimited`, extension keys, and secret-value non-echoing; keep existing fixtures strict-clean.
- [x] 3.2 Update `docs/configuration.md`, `docs/troubleshooting.md`, and `config.example.yaml` comments.

## 4. Validation, archive, and release

- [x] 4.1 Run `bun run lint`, `bun run typecheck`, `bun test`, and `bunx openspec validate --all --strict`.
- [x] 4.2 Run startup smoke tests for legacy indexer key, unknown server key, and `x-note` tolerance; verify example configs load.
- [x] 4.3 Archive `reject-unknown-config-keys` and validate all specs strict.
- [x] 4.4 Commit, push, and verify auto-release and release workflow.
