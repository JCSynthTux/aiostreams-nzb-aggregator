# Proposal: Enhance release information for AIOStreams (language inference + title normalisation)

## Why

The user's goal: "implement both. we should try to gather as much information about a release and fill in possible blanks before sending them to aiostreams."

Verified facts about AIOStreams (v2.39.2 source, `/tmp/opencode/aiostreams/packages/core/src` — AGPL-3.0, no code copied):

- AIOStreams reads **only** `newznab:attr` names `language` and `subs` from a result (`builtins/base/nab/api.ts:86-106`, `scan.ts:639-655`). All other attributes passed through by the aggregator are ignored by AIOStreams' parser and filters.
- Everything else is parsed from the result **title** with its own whole-token regexes (`parser/file.ts`, `parser/regex.ts`): resolution, quality/source, encode/codec, audio tags, audio channels, visual tags, and title languages (unless overridden by the `language` attribute).
- The user's example `Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K` fails in two ways today:
  1. Language inference only recognises adjacent `German.DL`/`Ger.DL`; the non-adjacent `DL` token is treated as ambiguous, so the item gets `German` only instead of `German,English` (German dual-language releases conventionally carry the local language plus English).
  2. AIOStreams parses `EAC3D` as neither an audio tag nor audio channels: its `DD+` regex `e[ ._-]?ac[ ._-]?3` requires a delimiter after `3`, so the trailing `D` breaks the boundary. Everything else in that title parses correctly (`2160p`, `WEB-DL`, `HEVC`, `SDR`).

## What Changes

- **Language inference (always on when enabled)**: recognise a non-adjacent whole-token `DL` (never `WEB-DL`/`WEB.DL`/`DLRip`, never a `-DL` release-group suffix) after the anchor when exactly one concrete audio language from the DL-language set (German, French, Italian, Spanish, Polish) matched, adding `English` and recording `DL(non-adjacent)`. Existing adjacent `German.DL`/`Ger.DL`, `ML` ambiguity, `WEB-DL`-only abstention, explicit multi-language lists, and anchor-confidence rules are unchanged.
- **Title normalisation (new, opt-in, default off)**: new pure `src/title-normalise.ts` module and `aggregator.titleNormalisation.enabled` config. Conservative whole-token rewrites after the movie-year/TV-episode anchor for tokens AIOStreams provably cannot parse:
  - `EAC3D`/`AC3D` -> `EAC3`/`AC3`, appending `5.1` (using the title's delimiter) only when no explicit channel token is present.
  - Attached channels on `AAC`/`AC3`/`EAC3`/`DTS`/`TrueHD`/`FLAC`/`Opus`/`PCM` (e.g. `AAC2.0`) -> codec + delimiter + channel.
  - Everything AIOStreams already parses (`DOVI`, `HDR10PLUS`, `H265`, `AVC`, `WEBDL`, `DD5.1`, `DDP5.1`, ...) is left byte-identical; delimiters, release group, anchor, year, season/episode, and language tokens are preserved.
- **Provenance and logs**: rewritten items gain `aggregatorTitleNormalised="true"` and `aggregatorTitleRewrites` (joined `;`); the original title is not emitted. Search request logs gain `titleRewrites` (count). Language inference always runs on the original title; both features compose.
- **Documentation**: `config.example.yaml`, `docs/configuration.md`, `docs/aiostreams.md`, `docs/troubleshooting.md`, `docs/observability.md`.
- **Tests**: language inference cases, a 60+ row normalisation table, non-copied canonical-token parity assertions, `mapItem`/search/integration tests, config tests.

## Capabilities

### New Capabilities

- `title-normalisation`: opt-in conservative title rewriting rules, anchor/group safety, provenance attributes, and request log count.

### Modified Capabilities

- `language-inference`: non-adjacent `DL` dual-language rule on the title-inference requirement.
- `configuration-and-secrets`: `aggregator.titleNormalisation.enabled` boolean (default `false`, strict validation).
- `newznab-api-compatibility`: search response item `title` may be normalised when enabled (original preserved when disabled), with provenance attributes.

## Out of Scope

- Copying AIOStreams source or its (AGPL-3.0) regexes into this MIT-licensed repository; only observed parser behaviour is referenced in comments/docs, and the parity test asserts documented canonical token forms.
- Reordering title tokens or fabricating information (e.g. the observed AIOStreams `HDR` followed directly by `1080p`/`10bit` lookahead quirk is documented, not worked around by changing `HDR` to `HDR10`).
- Rewriting before the anchor, rewriting the release group, or rewriting `DD5.1`/`DDP5.1`/`DD+5.1`/`DOVI`/`HDR10PLUS` spellings AIOStreams already parses.
- Language inference on the normalised title, newznab attributes beyond `language`/`subs` for AIOStreams (it ignores them), or AIOStreams-side changes.
