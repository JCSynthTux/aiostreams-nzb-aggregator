# AGENTS.md

This repository is fully AI-managed. Agents should read [openspec/AGENTS.md](openspec/AGENTS.md) for the OpenSpec conventions before making changes.

- All behaviour changes go through OpenSpec: write a proposal and specs under `openspec/changes/<name>/`, then implement and archive it.
- Validation is `bun run check` (lint, typecheck, and tests).
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/).
- Versioning is semver, driven by the release workflow on `vX.Y.Z` tags.
