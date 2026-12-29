# Proposal

## Why

GitHub Releases currently use GitHub's auto-generated notes, which list merged pull requests and commits but do not group changes by Conventional Commit type or keep a human-readable `CHANGELOG.md` in the repository. The repository already requires Conventional Commits for versioning, so the same commit metadata can build a consistent Keep a Changelog file and release body without third-party tooling.

## What Changes

- Add `scripts/changelog.ts`, a Bun script that turns a commit range into a Keep a Changelog 1.1.0 section and updates `CHANGELOG.md`, grouping commits by Conventional Commit type, excluding process noise, and linking hashes or pull requests.
- Add `scripts/changelog.test.ts` covering grouping, exclusions, breaking changes, link formats, prepending without duplication, release-notes extraction, and a drift check against the repository's `CHANGELOG.md`.
- Add `CHANGELOG.md` seeded with the `v0.2.0` release.
- Update `.github/workflows/auto-release.yml` to include the updated `CHANGELOG.md` in the `chore(release): vX.Y.Z` commit, and `.github/workflows/release.yml` to publish the `CHANGELOG.md` section as the GitHub Release body instead of GitHub-generated notes.
- Fetch full history and tags in CI and the release test job so the changelog drift check can replay tagged releases.
- Update root `AGENTS.md` to state that `CHANGELOG.md` is generated automatically and must not be edited by hand.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `release-automation`: generate changelog sections from Conventional Commits, maintain `CHANGELOG.md` on `master` with every release, publish release notes from the changelog, and fail CI on changelog drift.

## Out of Scope

- Documentation updates under `docs/` and `README.md` (handled separately).
- Backfilling a `0.1.0` changelog section; the unprefixed `0.1.0` tag is ignored by release automation.
- Third-party changelog tooling such as `git-cliff`, `release-please`, or `semantic-release`.
- Hand-maintained changelog entries or a separate unreleased section.
