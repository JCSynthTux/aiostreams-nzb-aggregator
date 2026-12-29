# Tasks

## 1. Changelog generator

- [x] 1.1 Add `scripts/changelog.ts` with section rendering, `CHANGELOG.md` update/prepend, release-notes extraction with generation fallback, and a CLI for `section`, `update`, and `release-notes`.
- [x] 1.2 Add `scripts/changelog.test.ts` covering grouping, exclusions, scopes, breaking changes, PR and commit links, unconventional subjects, prepending without duplication, release-notes extraction/fallback, and the repository `CHANGELOG.md` drift check.
- [x] 1.3 Seed `CHANGELOG.md` from the `v0.2.0` history using the real tag date.

## 2. Workflows

- [x] 2.1 Update `.github/workflows/auto-release.yml` to update `CHANGELOG.md` before the version bump and include it in the `chore(release): vX.Y.Z` commit.
- [x] 2.2 Update `.github/workflows/release.yml` to publish the `CHANGELOG.md` section as the GitHub Release body (no GitHub auto-generated notes) and fetch full history/tags for tests and release notes.
- [x] 2.3 Update `.github/workflows/ci.yml` to fetch full history/tags for the changelog drift test.

## 3. Documentation and validation

- [x] 3.1 Add a note to root `AGENTS.md` that `CHANGELOG.md` is generated automatically from Conventional Commits and must not be edited by hand.
- [x] 3.2 Run `bun run lint`, `bun run typecheck`, and `bun test` and verify all pass.
- [x] 3.3 Parse all workflow YAML files with `Bun.YAML.parse`, dry-run the generator for the current history, and verify `bunx openspec validate automated-changelog --strict` passes.
- [x] 3.4 Archive the change with `bunx openspec archive automated-changelog -y` and verify `bunx openspec validate --all --strict` passes.
