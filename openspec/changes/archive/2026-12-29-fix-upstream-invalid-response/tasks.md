# Tasks

## 1. Implementation

- [x] 1.1 Add `grabHosts` and `maxUpstreamLimit` to the per-indexer config schema and resolved runtime config (`src/config.ts`).
- [x] 1.2 Add `isTrustedUpstreamUrl` and extend upstream error metadata for diagnostics (`src/upstream-client.ts`).
- [x] 1.3 Normalize BOM/leading whitespace in `parseUpstreamRss`, support `attr` variants, classify `<error>` roots with `newznabError`, and add `mapItemWithOutcome` with `grabHosts` support (`src/newznab.ts`).
- [x] 1.4 Add `sanitizeUpstreamDetail` log sanitizer (`src/logger.ts`).
- [x] 1.5 Omit blank forwarded parameters, apply `maxUpstreamLimit`, log rich secret-free diagnostics and explicit `upstream rejected request` for auth/quota codes, and aggregate host-drop warnings (`src/search.ts`).
- [x] 1.6 Apply `grabHosts` in grab signing/verification and add `detail`/diagnostics to grab failure warnings (`src/grab.ts`).

## 2. Tests and docs

- [x] 2.1 Add fixture-based tests for HTML 200 Cloudflare-style bodies, Newznab `<error>` roots (codes 100/102/200), zero-item success, alternate-host enclosures (dropped and `grabHosts`-allowed), BOM/leading whitespace, CDATA/attribute namespace variants, blank parameters, and `maxUpstreamLimit` (`src/search.test.ts`, `src/newznab.test.ts`, `src/grab.test.ts`).
- [x] 2.2 Add config and log sanitizer tests and update `config.example.yaml` and `docs/configuration.md`.
- [x] 2.3 Update spec deltas for affected capabilities.

## 3. Validation and archive

- [x] 3.1 Run `bun run check` and `bunx openspec validate fix-upstream-invalid-response --strict`.
- [x] 3.2 Archive with `bunx openspec archive fix-upstream-invalid-response -y` and verify `bunx openspec validate --all --strict`.
