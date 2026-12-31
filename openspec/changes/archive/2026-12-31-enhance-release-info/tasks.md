# Tasks: Enhance release information (language inference + title normalisation)

## 1. OpenSpec

- [x] 1.1 Write proposal, design and spec deltas for `enhance-release-info`.
- [x] 1.2 Validate `openspec validate enhance-release-info --strict`.

## 2. Language inference

- [x] 2.1 Add `DL_LANGUAGES` and non-adjacent whole-token `DL` handling in `src/language.ts` (WEB-DL/`-DL` guards, single DL-language requirement, `DL(non-adjacent)` marker, `ML`/multi-language/English-present exclusions, unchanged anchor confidence).
- [x] 2.2 Add language inference tests: Breaking Bad example, other DL languages, `WEB-DL` negatives, `ML`, multi-language lists, `-DL` group suffix, anchor rule.

## 3. Title normalisation

- [x] 3.1 Implement `src/title-normalise.ts` with digit-aware tokenizer, anchor/group guards, `EAC3D`/`AC3D` + implicit `5.1` fill, and attached-channel rewrites; document each rule's AIOStreams justification and the verified already-parseable spellings.
- [x] 3.2 Add `aggregator.titleNormalisation.enabled` config (default `false`, strict boolean) in `src/config.ts`, `config.example.yaml`, and config tests.
- [x] 3.3 Wire `titleNormalisation` into `mapItemWithOutcome`, `search.ts`, and request log `titleRewrites` in `server.ts`/`logger.ts`; language inference runs on the original title.
- [x] 3.4 Add `src/title-normalise.test.ts` (60+ title table, anchor, channel-fill, group, delimiter, Breaking Bad, canonical-token parity assertions without copying AIOStreams code).
- [x] 3.5 Add `mapItem`, search, integration, and example-config tests for disabled byte-identical titles, enabled rewrites/provenance/log count, and composition with language inference.

## 4. Documentation

- [x] 4.1 Update `docs/configuration.md`, `docs/aiostreams.md`, `docs/troubleshooting.md`, `docs/observability.md` (AIOStreams attr-vs-title parsing, normalisation rules/justifications, non-adjacent DL, `titleRewrites`).

## 5. Validation, smoke, archive, release

- [x] 5.1 Run `bun run lint`, `bun run typecheck`, `bun test`, `bunx openspec validate --all --strict`.
- [x] 5.2 Run local smoke in `/tmp/opencode/agg-titlefix/` printing a 10-row original → normalised table with inferred languages including the Breaking Bad title.
- [x] 5.3 Archive `enhance-release-info`, validate all specs strict, commit (Conventional Commits), push, and verify auto-release/release runs and tag.
