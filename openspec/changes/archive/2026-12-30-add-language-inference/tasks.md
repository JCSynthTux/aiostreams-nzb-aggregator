# Tasks

## 1. Language inference module

- [x] 1.1 Add `src/language.ts` with `inferLanguages`, `resolveMediaKind`, `MEDIA_KIND_TOKENS`, types, tokenisation, anchor rule, P0/P1 tables, subtitle classification, ambiguity abstention, and licence/design-reference comment.
- [x] 1.2 Add `src/language.test.ts` table-driven fixture corpus (≥80 titles) covering every language family, explicit markers, subtitle markers, ambiguity abstention, false-positive guards, anchors, TV vs movie differences, and edge cases (`WEB-DL`, `Germany`, `Design`, `Space`, `Police`, `Russia`, `The.Italian.Job.2003`, `S01E14.Germany`, `Ger.Eng.Sub`, `SUBFRENCH`, `VOSTFR`, `German.DL`, `MULTI`, `ENG-ITA-FRA`, `Hindi 5.1 Dual Audio`, `1x19.ita.720p`, `PL-LEK`/`PLDUB`, `HUNDUB`, `JAP`/`(JA)`, `Dublado`/`Brazilian`, `latino`, `DTS.ES`, `Deutsch`, `TrueFrench`, unmarked English scene title, `AsRequested` suffix, Sopranos title).

## 2. Configuration

- [x] 2.1 Add `aggregator.languageInference` (`enabled` default `false`, `minConfidence` default `high`) to `src/config.ts` schema and resolved `RuntimeConfig`.
- [x] 2.2 Add `src/config.test.ts` and `src/config.example.test.ts` coverage for defaults, enabled/medium, and invalid values naming `aggregator.languageInference.*` without secrets.
- [x] 2.3 Document the setting in `config.example.yaml`.

## 3. Emission, log summary, and wiring

- [x] 3.1 Add inferred-language attribute merging to `src/newznab.ts` (`MapItemOptions.languageInference`) with opt-in gate, upstream `language` non-override, `minConfidence`, and provenance attrs.
- [x] 3.2 Wire `SearchParams.kind` from `src/server.ts` (`t=movie`/`tvsearch`/`search`) and pass language inference options in `src/search.ts` mapping.
- [x] 3.3 Add `languages` summary to search request log context in `src/logger.ts` and compute it from returned items in `src/server.ts`.
- [x] 3.4 Extend `src/newznab.test.ts`, `src/search.test.ts`, `src/integration.test.ts`, `src/server.test.ts` for opt-in emission, upstream attr untouched, provenance attrs, disabled byte-identical/no attrs, `minConfidence`, TV/movie/search kind selection, and request log summary.

## 4. Documentation

- [x] 4.1 Update `docs/configuration.md` (keys, defaults, rule summary, anchor rule, limits, unknown-allowed filters note, fail-fast validation list).
- [x] 4.2 Update `docs/observability.md` (`languages` log field and semantics).
- [x] 4.3 Update `docs/aiostreams.md` (SEL `language()`/`subtitle()` filters, English filter for marked releases, unknown-allowed expression).
- [x] 4.4 Update `docs/troubleshooting.md` (streams dropped as "not English" row).

## 5. Validation and archive

- [x] 5.1 Run `bun run lint`, `bun run typecheck`, `bun test`, and `bunx openspec validate add-language-inference --strict`.
- [x] 5.2 Run local smoke script in `/tmp/opencode/lang-smoke/` against `inferLanguages` for 12 representative titles including the Sopranos release title.
- [x] 5.3 Archive with `bunx openspec archive add-language-inference -y` and verify `bunx openspec validate --all --strict`.
- [x] 5.4 Format touched markdown with `bunx biome format --write`, run final validation, commit, and push.
