# Releasing

Releases are fully automatic on every push to `master`. The `Auto Release` workflow (`.github/workflows/auto-release.yml`) derives the next semantic version from Conventional Commits, updates `CHANGELOG.md` and `package.json`, commits `chore(release): vX.Y.Z`, creates and pushes the annotated `vX.Y.Z` tag, and dispatches the `Release` workflow (`.github/workflows/release.yml`), which publishes the container image and GitHub Release.

**Never create release tags manually, and never edit `CHANGELOG.md` by hand** — it is generated and CI checks for drift.

## Version rules

The next version is derived by `.github/scripts/next-version.sh`:

- Base: the latest reachable `vX.Y.Z` tag; if none exists, `package.json`'s `version` and the full history. Tags without the `v` prefix (e.g. `0.1.0`) are ignored.
- Commits considered: `<latest vX.Y.Z>..HEAD` (or all history when no tag exists).
- Rules, in priority order:

| Commit signal                                                                                                                 | Bump                                                                      | `reason`   |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------- |
| `!` after type/scope in the header (e.g. `feat(api)!: ...`) or a `BREAKING CHANGE:` / `BREAKING-CHANGE:` footer               | major (`1.2.3` → `2.0.0`); **minor while major is 0** (`0.3.1` → `0.4.0`) | `breaking` |
| `feat:` / `feat(scope):`                                                                                                      | minor (`0.3.1` → `0.4.0`)                                                 | `feat`     |
| `fix:` / `fix(scope):`                                                                                                        | patch (`0.4.1` → `0.4.2`)                                                 | `fix`      |
| Any other commit — `chore:`, `docs:`, `ci:`, `test:`, `refactor:`, `style:`, `build:`, `perf:`, or a non-conventional subject | patch                                                                     | `other`    |

A push containing only `chore:`/`docs:`/`ci:` commits still cuts a patch release, so every push to `master` maps to a published image and GitHub Release.

The workflow is a no-op (exits successfully) when:

- `HEAD` is already a `chore(release): ...` commit;
- there are no commits since the previous release tag;
- `HEAD` is already tagged with the computed `vX.Y.Z`;
- the computed tag `vX.Y.Z` already exists.

The concurrency group `auto-release` allows only one auto-release at a time (`cancel-in-progress: false`).

## What the bot commits

On a non-skipped run, the workflow:

1. Updates `CHANGELOG.md` with a new `## [X.Y.Z] - YYYY-MM-DD` section generated from `<previous tag>..HEAD`.
2. Bumps `package.json`'s `version` to `X.Y.Z`.
3. Commits both files as `chore(release): vX.Y.Z` (author `github-actions[bot]`).
4. Creates an annotated tag `vX.Y.Z` and pushes the commit to `master` and the tag.
5. Dispatches `release.yml` with `tag=vX.Y.Z` (tag pushes made with the default `GITHUB_TOKEN` do not trigger other workflows, so the dispatch is explicit).

The `Release` workflow then:

1. **Validates** the tag matches `vX.Y.Z` (or `vX.Y.Z-prerelease`) and equals `v<package.json version>` at that tag.
2. **Tests** with `bun install --frozen-lockfile && bun run check` (lint, typecheck, tests).
3. **Publishes the image** (linux/amd64 and linux/arm64) to `ghcr.io/jcsynthtux/aiostreams-nzb-aggregator` with tags:
   - `<version>` (e.g. `0.4.2`)
   - `<version>-<short sha>` (e.g. `0.4.2-a1b2c3d`)
   - `latest` and `<major>` (e.g. `0`) only for stable releases — **not** moved for pre-releases (`vX.Y.Z-...`).
4. **Publishes the GitHub Release**, using the `CHANGELOG.md` section for `X.Y.Z` as the release body (never GitHub's auto-generated notes, and never the `# Changelog` header). Pre-release tags are marked "pre-release" on GitHub. Tags containing `-` are treated as pre-releases. Re-running updates the existing release instead of failing.

## Changelog and release-notes generation

`scripts/changelog.ts` builds Keep a Changelog 1.1.0 sections (`## [X.Y.Z] - YYYY-MM-DD`) from Conventional Commits:

| Section                | Commits                                                                                                                                      |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `### Added`            | `feat:`                                                                                                                                      |
| `### Changed`          | `refactor:`, `perf:`, `change:`                                                                                                              |
| `### Fixed`            | `fix:`                                                                                                                                       |
| `### Deprecated`       | `deprecated:`                                                                                                                                |
| `### Removed`          | `remove:`, `removed:`                                                                                                                        |
| `### Security`         | type `security` or scope `security`                                                                                                          |
| `### Breaking changes` | every commit with `!` in the header or a `BREAKING CHANGE:` footer (also listed in its normal group; footer text is added as sub-bullets)    |
| `### Other`            | everything else (e.g. `docs:`, `test:`, `ci:`, `build:`, other `chore:`, unconventional subjects), rendered inside a collapsed details block |

Rules:

- Empty groups are omitted. Group order is Added, Changed, Fixed, Deprecated, Removed, Security, Breaking changes, Other.
- **Excluded entirely**: `chore(release): ...`, `chore(openspec): ...`, and merge commits.
- Entry format: `- **scope:** description (link)`; the bold scope is omitted when absent; conventional prefix is stripped. A trailing `(#N)` in the description links to the pull request; other entries link the 7-character commit hash to the commit, when a repo URL is known.
- Release notes for a tag prefer the `CHANGELOG.md` section at that tag; if the section is missing they are generated from the tag's commit range.
- The `# Changelog` header states the file is generated and must not be edited.

### Drift check

`scripts/changelog.test.ts` regenerates the entire changelog from the reachable `vX.Y.Z` tags and compares it byte-for-byte with the committed `CHANGELOG.md`. CI and the release workflow check out full history (`fetch-depth: 0`) so the test can see all tags; any mismatch fails `bun test` / `bun run check`. Never hand-edit `CHANGELOG.md`; fix the commit history or generator instead.

## Re-running a release

To re-publish an existing tag (for example after a transient registry or workflow failure):

1. Open **Actions → Release → Run workflow** on `master`.
2. Enter the existing tag in the `tag` input (e.g. `v0.4.2`).
3. Run it. The workflow checks out that tag, re-validates semver/package.json, re-runs tests, re-pushes the image tags (idempotent), and creates or updates the GitHub Release with notes from that tag's `CHANGELOG.md` section.

The dispatch input is required and must name an existing `vX.Y.Z` tag whose `package.json` version matches. Manual dispatch cannot mint a new version — push a commit to `master` for that.

## Commit message format

Use [Conventional Commits](https://www.conventionalcommits.org/): `<type>(optional scope)!: <description>`, with an optional `BREAKING CHANGE: <details>` footer.

Good examples:

```text
feat(config): add per-indexer maxUpstreamLimit
fix(grab): reject expired tokens before upstream fetch
feat(api)!: change enclosure URL shape

BREAKING CHANGE: enclosure URLs now always include the client apikey.
```

```text
docs: document AIOStreams proxy exclusion
chore(deps): bump zod
refactor(logger): share detail sanitizer
```

Bad examples:

```text
Added maxUpstreamLimit            # no type: treated as "other", patch bump only, goes to Other
feat add new feature              # missing colon: not detected as feat
Feature: new thing                # type is "Feature" (not "feat"): patch bump
fix: mentions BREAKING CHANGE in body without footer line
  BREAKING CHANGE should be at the start of a footer line to trigger a major/minor bump
```

Note: a `BREAKING CHANGE:` footer only counts when the line starts with `BREAKING CHANGE:` or `BREAKING-CHANGE:`; a `!` must come immediately before the colon (`feat(scope)!:` or `feat!:`). Only `feat`, `fix`, and breaking markers change the bump; every other commit type still results in a patch bump when no feature/breaking/fix commit is present.
