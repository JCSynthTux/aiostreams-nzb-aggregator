# Release Automation Specification

## ADDED Requirements

### Requirement: Changelog generated from Conventional Commits
The release automation SHALL generate Keep a Changelog 1.1.0 sections (`## [X.Y.Z] - YYYY-MM-DD`) from Conventional Commits with `scripts/changelog.ts`, grouping commits by type, excluding process noise and merge commits, and linking entries to pull requests or commits.

#### Scenario: Conventional commits grouped into sections
- **GIVEN** a commit range containing `feat(config):`, `fix:`, `refactor:`, `perf:`, `fix(security):`, and `docs:` commits
- **WHEN** the changelog section for the release is generated
- **THEN** the commits appear under `### Added`, `### Fixed`, `### Changed`, `### Security`, and `### Other` respectively
- **AND** the group order is Added, Changed, Fixed, Deprecated, Removed, Security, Breaking changes, Other, with empty sections omitted

#### Scenario: Entry and link format
- **GIVEN** commits with and without a scope, a commit ending in `(#N)`, and an unconventional subject
- **WHEN** the changelog section is generated
- **THEN** conventional entries render as `- **scope:** description (link)` with the scope bold only when present
- **AND** a trailing `(#N)` links to the pull request URL while other entries link the short commit hash to the commit URL
- **AND** `docs`, `test`, `ci`, `build`, other `chore` commits, and unconventional subjects render as-is under the collapsed `### Other` details block

#### Scenario: Breaking changes list footer text
- **GIVEN** a commit whose header has `!` or whose body contains a `BREAKING CHANGE:` footer
- **WHEN** the changelog section is generated
- **THEN** the commit is listed under `### Breaking changes`
- **AND** the footer text is listed when present

#### Scenario: Process noise and merge commits excluded
- **GIVEN** a commit range containing `chore(release):`, `chore(openspec):`, and merge commits
- **WHEN** the changelog section is generated
- **THEN** those commits are omitted from the changelog

### Requirement: Changelog maintained on master
The automatic release workflow SHALL update `CHANGELOG.md` for the new version from `<previous tag>..HEAD` and include it in the `chore(release): vX.Y.Z` commit. `release.yml` SHALL publish the `CHANGELOG.md` section for the release tag as the GitHub Release body, without the `# Changelog` header or GitHub auto-generated notes.

#### Scenario: Changelog updated with release commit
- **GIVEN** a push to `master` derives version `X.Y.Z` from commits in `<previous tag>..HEAD`
- **WHEN** the automatic release workflow runs
- **THEN** `CHANGELOG.md` gains a `## [X.Y.Z] - YYYY-MM-DD` section for those commits before the bump
- **AND** the updated `CHANGELOG.md` is part of the `chore(release): vX.Y.Z` commit and tag

#### Scenario: Release body is the changelog section
- **GIVEN** tag `vX.Y.Z` whose commit contains `CHANGELOG.md` with a `## [X.Y.Z]` section
- **WHEN** `release.yml` publishes the GitHub Release
- **THEN** the release body is that section without the `# Changelog` header
- **AND** GitHub auto-generated release notes are not appended

#### Scenario: Release notes fall back to generation
- **GIVEN** `CHANGELOG.md` at the release tag has no section for `X.Y.Z`
- **WHEN** `release.yml` builds the release notes
- **THEN** the section is generated from the tag's commit range

#### Scenario: Re-running release with an existing tag
- **GIVEN** a manually dispatched `release.yml` for an existing `vX.Y.Z` tag whose `CHANGELOG.md` contains a `## [X.Y.Z]` section
- **WHEN** the release job runs
- **THEN** the GitHub Release body is taken from the `CHANGELOG.md` section at that tag

### Requirement: Changelog drift check
The test suite SHALL verify that the committed `CHANGELOG.md` exactly matches the output generated from the reachable `vX.Y.Z` tags and their commit history, failing CI when they differ.

#### Scenario: Committed changelog drifts from history
- **GIVEN** the reachable release history produces a section that differs from the committed `CHANGELOG.md`
- **WHEN** `bun test` runs
- **THEN** the drift test fails

#### Scenario: Committed changelog matches history
- **GIVEN** `CHANGELOG.md` was produced by the generator from all reachable `vX.Y.Z` tags
- **WHEN** `bun test` runs
- **THEN** the drift test passes

## MODIFIED Requirements

### Requirement: Release tag and GitHub Release publication
The automatic release workflow SHALL commit the bumped `package.json` and updated `CHANGELOG.md` as `chore(release): vX.Y.Z`, tag `vX.Y.Z` on `master`, and run `release.yml` to validate the tag, publish the image, and publish the GitHub Release using the `CHANGELOG.md` section for that version as the release body.

#### Scenario: Version bump commit and tag are pushed
- **GIVEN** a new version `X.Y.Z` has been derived
- **WHEN** the automatic release job runs
- **THEN** `package.json` contains version `X.Y.Z`
- **AND** `CHANGELOG.md` contains a `## [X.Y.Z]` section for the release
- **AND** a `chore(release): vX.Y.Z` commit and annotated `vX.Y.Z` tag are pushed to `master`

#### Scenario: Release publication is idempotent
- **GIVEN** a `vX.Y.Z` tag matching `package.json`
- **WHEN** `release.yml` runs for that tag
- **THEN** the container image is pushed with the release tags
- **AND** the GitHub Release is created or updated without failing if it already exists
- **AND** its body is the `CHANGELOG.md` section for `X.Y.Z`
