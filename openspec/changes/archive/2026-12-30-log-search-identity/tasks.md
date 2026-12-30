# Tasks

## 1. Configuration

- [x] 1.1 Add `logging.logTitles` (strict boolean, default `false`) to the schema and resolved `RuntimeConfig` in `src/config.ts`.
- [x] 1.2 Add tests in `src/config.test.ts` and `src/config.example.test.ts` for defaults, `true`, and non-boolean rejection naming `logging.logTitles` without secrets.
- [x] 1.3 Document the commented `logging.logTitles` key in `config.example.yaml`.

## 2. Request log fields

- [x] 2.1 Add `hashSearchTitle` and request log context merging to `src/logger.ts` without allowing context to override core fields.
- [x] 2.2 Extend `SearchResult` with per-indexer `outcomes` in `src/search.ts`.
- [x] 2.3 Populate search identity, `qHash`/optional `q`, `items`, `total`, and `indexers` outcomes for searches and `indexer` for grabs in `src/server.ts`.

## 3. Tests

- [x] 3.1 Add `src/logger.test.ts` tests for `hashSearchTitle` and context merging/redaction.
- [x] 3.2 Extend `src/server.test.ts` request logging tests: search identity, `qHash`, `items`/`total`, per-indexer success/`http_status`/`timeout`, `logTitles` false/true, `t=get` indexer, `t=caps` no search fields, and secret redaction.
- [x] 3.3 Add `src/integration.test.ts` coverage for search identity, per-indexer outcomes, and `logTitles` gating.
- [x] 3.4 Update `src/search.test.ts` assertions for `outcomes`.

## 4. Documentation

- [x] 4.1 Update `docs/configuration.md` (logging table, validation, logging section) and `docs/observability.md` (request log fields, hash recipe, `logTitles` note, grab `bytes` omission).
- [x] 4.2 Add the wrong-show results row to `docs/troubleshooting.md` including AIOStreams cache (`searchCacheTtl` default 1 week; Redis keys `aiostreams:newznab:api:search:v3:*`).
- [x] 4.3 Update the request log example in `README.md`.

## 5. Validation and archive

- [x] 5.1 Run `bun run lint`, `bun run typecheck`, `bun test`, and `bunx openspec validate log-search-identity --strict`.
- [x] 5.2 Smoke-test `bun src/index.ts` with a temp config and fake upstream; confirm the tvsearch/search request log fields.
- [x] 5.3 Archive with `bunx openspec archive log-search-identity -y` and verify `bunx openspec validate --all --strict`.
