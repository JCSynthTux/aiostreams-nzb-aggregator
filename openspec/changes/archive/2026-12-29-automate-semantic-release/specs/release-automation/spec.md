# Release Automation Specification

## Purpose

Defines automatic semantic versioning and release publication driven by pushes to `master` and Conventional Commits.

## ADDED Requirements

### Requirement: Automatic version derivation from Conventional Commits
On every push to `master`, the release workflow SHALL derive the next semver version from Conventional Commits since the latest `vX.Y.Z` tag. When no `vX.Y.Z` tag exists, it MUST use `package.json` version as the base and consider all history.

#### Scenario: Feature commit bumps minor
- **GIVEN** the latest `v*` tag is `v0.2.0` and a `feat:` commit follows
- **WHEN** the next version is derived
- **THEN** the new version is `0.3.0` with reason `feat`

#### Scenario: Fix commit bumps patch
- **GIVEN** the latest `v*` tag is `v0.2.0` and a `fix:` commit follows
- **WHEN** the next version is derived
- **THEN** the new version is `0.2.1` with reason `fix`

#### Scenario: Breaking change bumps major or pre-1.0 minor
- **GIVEN** a commit with `!` in its header or a `BREAKING CHANGE:` footer
- **WHEN** the previous major version is `1` or greater
- **THEN** the new version bumps major
- **AND** when the previous major version is `0`, the new version bumps minor

#### Scenario: Non-feature commits bump patch
- **GIVEN** the only commits since the latest tag are `chore:`, `docs:`, or `ci:` commits
- **WHEN** the next version is derived
- **THEN** the new version bumps patch with reason `other`

#### Scenario: Existing tag without v prefix is ignored
- **GIVEN** no `vX.Y.Z` tag exists but a tag such as `0.1.0` exists
- **WHEN** `package.json` version `0.1.0` is used as the base
- **THEN** the previous version is `0.1.0` and the whole history is analysed

#### Scenario: Re-run on a release commit is a no-op
- **GIVEN** `HEAD` is a `chore(release): vX.Y.Z` commit or is already tagged `vX.Y.Z`
- **WHEN** the automatic release workflow runs for that commit
- **THEN** it exits successfully without creating a commit or tag

### Requirement: Release tag and GitHub Release publication
The release workflow SHALL commit the bumped `package.json` as `chore(release): vX.Y.Z`, tag `vX.Y.Z` on `master`, and run `release.yml` to validate the tag, publish the image, and publish the GitHub Release.

#### Scenario: Version bump commit and tag are pushed
- **GIVEN** a new version `X.Y.Z` has been derived
- **WHEN** the automatic release job runs
- **THEN** `package.json` contains version `X.Y.Z`
- **AND** a `chore(release): vX.Y.Z` commit and annotated `vX.Y.Z` tag are pushed to `master`

#### Scenario: Release publication is idempotent
- **GIVEN** a `vX.Y.Z` tag matching `package.json`
- **WHEN** `release.yml` runs for that tag
- **THEN** the container image is pushed with the release tags
- **AND** the GitHub Release is created or updated without failing if it already exists

### Requirement: Manual release re-run
`release.yml` SHALL accept a required `workflow_dispatch` input `tag` naming an existing `vX.Y.Z` tag and check out that tag to re-run validation, image publication, and GitHub Release publication.

#### Scenario: Manual dispatch targets an existing tag
- **GIVEN** tag `v1.2.3` exists and matches `package.json` at that tag
- **WHEN** a user dispatches `release.yml` with `tag` set to `v1.2.3`
- **THEN** the workflow checks out `v1.2.3` and runs validation, image publication, and GitHub Release publication
