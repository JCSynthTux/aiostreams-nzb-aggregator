# Proposal

## Why

`release.yml` only runs when a `vX.Y.Z` tag is pushed, so releases depend on manual tagging. The existing `0.1.0` tag (no `v` prefix) never triggered a release, and manual tagging is error-prone and lets `master` drift from published images and GitHub Releases. Automatic versioning from Conventional Commits keeps every push to `master` releasable and auditable.

## What Changes

- Add `.github/workflows/auto-release.yml` to derive the next semantic version from Conventional Commits on every push to `master`.
- Add `.github/scripts/next-version.sh` implementing the bump rules, with Bun tests in `scripts/next-version.test.ts`.
- Push a `chore(release): vX.Y.Z` version-bump commit and annotated `vX.Y.Z` tag to `master`, then dispatch `release.yml` (tag pushes made with `GITHUB_TOKEN` do not trigger other workflows).
- Extend `release.yml` with a `workflow_dispatch` input `tag` to re-run a release for an existing `v*` tag, keeping GitHub Release publication idempotent.
- Update root `AGENTS.md` to describe automatic versioning from Conventional Commits.

## Capabilities

### New Capabilities

- `release-automation`: automatic version derivation from Conventional Commits, release commit and tag publication, image and GitHub Release publication, and manual release re-run.

### Modified Capabilities

None.

## Out of Scope

- Deleting or modifying the existing unprefixed `0.1.0` tag and GitHub Release.
- Documentation updates under `docs/` and `README.md` (handled separately).
- Third-party release tooling such as `release-please` or `semantic-release`.
- Changing `ci.yml` triggers or validation.
