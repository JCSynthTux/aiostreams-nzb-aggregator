# Tasks

## 1. Forward search type and diagnostics

- [x] 1.1 Carry `t` through `SearchParams`/server extraction and emit it first in `buildUpstreamQuery` (`movie`, `tvsearch`, or `search`, defaulting to `search`).
- [x] 1.2 Classify upstream Newznab `<error>` roots with upstream `code` and `description`, and add `status`, `contentType`, `bodyBytes`, `elapsedMs`, and `detail` to invalid upstream response warnings (plus diagnostics on grab failure warnings).
- [x] 1.3 Add regression tests in `src/search.test.ts`, `src/integration.test.ts`, and `src/newznab.test.ts` for `t` forwarding, the production failure fixture, Newznab error classification/logging, and malformed XML detail.

## 2. Validation and archive

- [x] 2.1 Run `bun run lint`, `bun run typecheck`, `bun test`, and `bunx openspec validate fix-forward-search-type --strict`.
- [x] 2.2 Archive with `bunx openspec archive fix-forward-search-type -y` and verify `bunx openspec validate --all --strict`.
