# Proposal

## Why

AIOStreams derives a stream's languages only from Newznab `language` / `subs` attributes. The upstream indexers used in practice (Miatrix, altHUB, NinjaCentral) emit no such attributes, so every release arrives with no language metadata and AIOStreams language filters treat every stream as unknown (effectively dropping everything when an English filter is configured).

Many scene release titles, however, carry explicit language and subtitle markers (`GERMAN.DL`, `ENG-ITA-FRA`, `Dublado`, `VOSTFR`, `Sub`, ...). Sonarr and Radarr solve the same problem for TV and movies with title-based language parsers. The user explicitly chose that pattern (Sonarr/Radarr-style regex tables plus language-code facts) over an LLM-based inference path.

## What Changes

- Add a pure `src/language.ts` module that infers audio and subtitle languages from a release title using re-derived, whole-token marker tables and anchor rules (year for movies, `SxxExx`/`1x19` for TV), with precedence: explicit audio markers, then bare language tokens, then ambiguity/abstention.
- Add opt-in `aggregator.languageInference` config (`enabled`, default `false`; `minConfidence`, `high` or `medium`, default `high`), validated strictly.
- In search item mapping (`src/newznab.ts` / `src/search.ts`), when inference is enabled and the upstream item has no `language` attribute, emit `newznab:attr` `language` / `subs` (comma-joined AIOStreams-normalisable names) plus provenance attributes `aggregatorLanguageSource`, `aggregatorLanguageConfidence`, and `aggregatorLanguageMatched`. Never override upstream attributes.
- Add a `languages` summary (`inferred`, `high`, `medium`, `abstained`) to `/api` search request log lines.
- Document the rules, limits, AIOStreams SEL filter usage, observability field, and troubleshooting.
- Archive the corresponding OpenSpec change and specs.

## Capabilities

### New Capabilities

- `language-inference`: title-based audio/subtitle language inference rules, precedence, anchors, abstention, opt-in gating, upstream non-override, provenance attributes, and request log summary.

### Modified Capabilities

- `configuration-and-secrets`: add the `aggregator.languageInference.enabled` and `aggregator.languageInference.minConfidence` configuration keys with defaults and strict validation.
- `newznab-api-compatibility`: extend search response item mapping with inferred `language`/`subs` and provenance attributes when enabled and upstream has no `language` attribute.

## Out of Scope

- Any LLM or network-based language inference; inference is local, deterministic, and regex-only.
- Copying Sonarr, Radarr, or guessit source code or regex tables (those projects are GPLv3/LGPLv3; this repository is MIT). Tables are re-derived from public language-code facts and observed scene naming conventions; Sonarr/Radarr are cited as design references only.
- Overriding or merging with upstream `language`/`subs` attributes; if an upstream item already has `language`, it is left untouched.
- Inferring languages from NZB file/folder names (only release titles are scanned).
- AIOStreams-side changes, language detection for spoken content, or non-listed languages.
- Changes to `t=caps` or grab responses.
