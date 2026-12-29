# Design

## Generator

`scripts/changelog.ts` is a Bun TypeScript script with exported functions and a small CLI (`section`, `update`, `release-notes`). It uses `git log` to read raw commits and renders Markdown itself; no third-party dependencies or shell/awk parsing.

## Grouping and exclusions

- `feat` -> Added; `refactor`, `perf`, `change` -> Changed; `fix` -> Fixed; type or scope `security` -> Security; `deprecated`/`remove`/`removed` types map to their Keep a Changelog sections.
- Breaking commits (header `!` or `BREAKING CHANGE:`/`BREAKING-CHANGE:` footer) are listed in their type group and again under Breaking changes, with the footer text.
- `chore(release)` and `chore(openspec)` are process noise and excluded. Merge commits and `Merge pull request` subjects are skipped.
- Other types (`docs`, `test`, `ci`, `build`, `chore`, `style`, `revert`) and unconventional subjects go under a collapsed `### Other` `<details>` block so the changelog stays complete.
- Entries are `- **scope:** description (link)`; the link is the PR URL when the description ends in `(#N)`, otherwise the commit URL with a 7-character hash. Anchors are only emitted when a repository URL is available (normalized from `origin` or passed explicitly).
- Release dates are passed in by the workflow (UTC) or derived from the tag commit date when replaying history, keeping CI output deterministic.

## Where the changelog lives

The auto-release workflow updates `CHANGELOG.md` for `<previous tag>..HEAD` before committing the version bump and adds it to the same `chore(release): vX.Y.Z` commit. `release.yml` extracts the `## [X.Y.Z]` section from `CHANGELOG.md` at the checked-out tag (minus the `# Changelog` header) for the GitHub Release body; if no section exists it falls back to generating one from the tag range. This keeps the Release body and the file identical and works for `workflow_dispatch` re-runs.

The drift test replays every `vX.Y.Z` tag reachable from `HEAD` (range `<previous tag>..<tag>`, date = tag commit date) and asserts exact equality with the committed `CHANGELOG.md`, so unreleased commits between tags do not cause false failures. CI and the release test job therefore check out full history and tags.
