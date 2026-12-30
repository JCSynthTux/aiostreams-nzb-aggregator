# Tasks

## 1. Newznab item output and grab identity

- [x] 1.1 Emit per-item `<link>` equal to the enclosure grab URL in `src/newznab.ts`.
- [x] 1.2 Add `id=<token>` alongside `guid=<token>` in the signed grab URL in `src/search.ts`.

## 2. Cross-indexer dedup opt-in

- [x] 2.1 Add `aggregator.dedupAcrossIndexers` (boolean, default `false`) to `src/config.ts` schema and resolved config.
- [x] 2.2 Scope deduplication per indexer by default and across indexers when enabled in `src/search.ts`.
- [x] 2.3 Stop treating missing sizes as title duplicates.

## 3. Tests

- [x] 3.1 `src/newznab.test.ts`: every item has `<link>` equal to its enclosure URL; valid XML.
- [x] 3.2 `src/search.test.ts`: default keeps cross-indexer copies and removes same-indexer duplicates; `true` merges with priority winner; missing size never merges; GUID/URL matches per mode; update existing tests assuming cross-indexer merging.
- [x] 3.3 `src/integration.test.ts`: same release from two indexers -> two items with distinct links/enclosures and distinct AIOStreams NZB hashes; update counts.
- [x] 3.4 `src/config.test.ts` and `src/config.example.test.ts`: default `false`, `true` accepted, non-boolean rejected.

## 4. Documentation

- [x] 4.1 Update `config.example.yaml`, `docs/configuration.md`, and `docs/troubleshooting.md`.

## 5. Validation and archive

- [x] 5.1 Run `bun run lint`, `bun run typecheck`, `bun test`, and `bunx openspec validate --all --strict`.
- [x] 5.2 Smoke-test two fake indexers returning the same title; inspect `<link>`, `<enclosure>`, and counts with dedup off/on.
- [x] 5.3 Archive with `bunx openspec archive fix-item-link-and-opt-in-dedup -y` and validate all strict.
