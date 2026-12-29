# Tasks

## 1. Version derivation

- [x] 1.1 Add `.github/scripts/next-version.sh` implementing Conventional Commit bump rules (breaking, feat, fix, other, pre-1.0) and `v*` tag selection; verify it runs locally against the repository history and `package.json` version.
- [x] 1.2 Add `scripts/next-version.test.ts` covering feat, fix, chore-only, breaking pre-/post-1.0, unprefixed tags, and empty ranges; verify `bun test` passes and `tsconfig.json` includes `scripts/**/*.ts`.

## 2. Workflows

- [x] 2.1 Add `.github/workflows/auto-release.yml` for pushes to `master` with `contents: write` and `actions: write`, version bump commit, tag push, release dispatch, no-op guards, and step summary; verify all actions are pinned to commit SHAs.
- [x] 2.2 Extend `.github/workflows/release.yml` with `workflow_dispatch` input `tag`, tag-ref checkouts, and idempotent GitHub Release publication; verify the semver gate matches the bumped `package.json`.

## 3. Documentation and validation

- [x] 3.1 Update root `AGENTS.md` versioning line to describe automatic release from Conventional Commits on `master`.
- [x] 3.2 Run `bun run lint`, `bun run typecheck`, and `bun test` and verify all pass.
- [x] 3.3 Parse all workflow YAML files with `Bun.YAML.parse` and verify `bunx openspec validate automate-semantic-release --strict` passes.
- [x] 3.4 Archive the change with `bunx openspec archive automate-semantic-release -y` and verify `bunx openspec validate --all --strict` passes.
