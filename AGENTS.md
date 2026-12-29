# AGENTS.md

This repository is fully AI-managed. Agents should read [openspec/AGENTS.md](openspec/AGENTS.md) for the OpenSpec conventions before making changes.

- All behaviour changes go through OpenSpec: write a proposal and specs under `openspec/changes/<name>/`, then implement and archive it.
- Validation is `bun run check` (lint, typecheck, and tests).
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/).
- Versioning is semver, automated on every push to `master` from Conventional Commits: `feat` bumps minor, `fix` bumps patch, `BREAKING CHANGE`/`!` bumps major (minor while pre-1.0), and other commits bump patch. The auto-release workflow pushes a `chore(release): vX.Y.Z` commit and `vX.Y.Z` tag, and `release.yml` publishes the image and GitHub Release; do not tag releases manually.
- Release notes and `CHANGELOG.md` are generated from Conventional Commits by the release workflow; never edit `CHANGELOG.md` by hand.
