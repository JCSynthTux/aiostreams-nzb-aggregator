# OpenSpec Conventions

This project uses [OpenSpec](https://github.com/Fission-AI/OpenSpec) with the `spec-driven` schema.

## Layout

- `openspec/specs/` — canonical, archived specifications. **Never edit directly**; changes land here only through `openspec archive`.
- `openspec/changes/` — active change proposals live in `openspec/changes/<name>/`.
- `openspec/changes/archive/` — archived changes.
- `openspec/config.yaml` — OpenSpec configuration and project rules.

## Change proposals

Each change lives in `openspec/changes/<name>/` and contains:

- `proposal.md` — motivation, scope, and out-of-scope items.
- `design.md` — technical design and decisions for non-trivial changes.
- `tasks.md` — ordered implementation checklist.
- `specs/<capability>/spec.md` — requirement deltas for the affected capability.

Spec deltas must use `ADDED Requirements` / `MODIFIED Requirements` sections, with each requirement containing at least one `Scenario:` block in Given/When/Then (or equivalent) form. Use `REMOVED Requirements` when deleting behaviour.

## Workflow

1. Propose the change in `openspec/changes/<name>/`.
2. Validate with `openspec validate <name> --strict`.
3. Implement, keeping tasks updated.
4. Archive with `openspec archive <name>` once complete; this is the only path that updates `openspec/specs/`.
