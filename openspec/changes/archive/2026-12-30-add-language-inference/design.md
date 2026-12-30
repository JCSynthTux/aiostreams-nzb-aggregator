# Design: Title-based language inference

## Context

AIOStreams reads usenet stream languages from Newznab `newznab:attr` entries named `language` (audio) and `subs` (subtitles), splitting comma-separated values and normalising each value with its `normaliseLanguage` helper. The upstream indexers configured for this aggregator emit no language attributes, so AIOStreams has nothing to filter on.

Sonarr (`LanguageParser` for TV) and Radarr (`LanguageParser` for movies) solve the same problem by scanning release titles for language names, codes, and scene markers with guards for hit movies containing language words (anchor after the year/episode token). This design follows that approach with re-derived tables and rules.

## Licence note

This repository is MIT-licensed. Sonarr and Radarr are GPLv3 and guessit is LGPLv3. Their source code, regexes, and tables are **not** copied. The marker/language tables in `src/language.ts` are written from scratch in TypeScript from public ISO-639/BCP-47 language-code facts and commonly observed scene release conventions. Sonarr and Radarr are cited in code comments as design references only.

## AIOStreams output-name normalisation (verified)

Checked against `/tmp/opencode/aiostreams/packages/core/src/utils/languages.ts` (`normaliseLanguage`) and `language-list.ts` (`LANGUAGES`, `FULL_LANGUAGE_MAPPING`):

- All canonical names used by this feature normalise successfully: `English`, `German`, `French`, `Italian`, `Spanish`, `Japanese`, `Korean`, `Chinese`, `Polish`, `Hungarian`, `Czech`, `Slovak`, `Bulgarian`, `Russian`, `Ukrainian`, `Romanian`, `Greek`, `Hebrew`, `Turkish`, `Thai`, `Vietnamese`, `Dutch`, `Danish`, `Swedish`, `Norwegian`, `Finnish`, `Portuguese`, `Portuguese (Brazil)`, `Hindi`, `Malayalam`, `Telugu`, `Tamil`, `Lithuanian`, `Latino`, `Dubbed`.
- `Spanish (Latino)` does **not** normalise to `Latino`; `normaliseLanguage("Spanish (Latino)")` falls back to `Spanish`. The canonical AIOStreams name is `Latino`, so latino markers emit `Latino`.
- `Brazilian Portuguese` returns `undefined`; `pt-BR` normalises to `Portuguese (Brazil)`, so Brazilian/`Dublado`/`pt-BR` markers emit `Portuguese (Brazil)`.
- Plain `Chinese` normalises to `Chinese` because it is in the `LANGUAGES` allow-list (region-qualified Chinese entries also exist but the unqualified name is accepted).

## Module: `src/language.ts`

Pure functions, no I/O:

```ts
export type MediaKind = "tv" | "movie";
export type SearchKind = MediaKind | "auto";
export type LanguageInferenceConfidence = "high" | "medium" | "none";

export interface InferredLanguages {
  audio: string[];
  subs: string[];
  confidence: LanguageInferenceConfidence;
  matched: string[];
  source: "regex";
}

export function inferLanguages(title: string, kind: MediaKind): InferredLanguages;
export function resolveMediaKind(kind: SearchKind | undefined, title: string): MediaKind;
```

### Tokenisation

- Split the title into alphanumeric tokens on `.`, `_`, whitespace, `(`, `)`, `[`, `]`, and `-`, preserving each token's original text, character offsets, and the delimiter between adjacent tokens.
- Matching is whole-token only. `Germany` never matches `German`; `DESIGN` never matches `DE`; `SPACE` never matches `SPA` (and `SPA` is not a marker anyway); `POLICE` never matches `POL`; `RUSSIA` never matches `RUS`.
- Hyphen adjacency is inspected for special cases: `WEB-DL` never counts as `DL`; `-DUB` as a release-group suffix is ignored; `PT-BR` and `ENG-ITA-FRA` are hyphen-separated token sequences; `DTS-ES` shares the `DTS` guard with `DTS.ES`.
- `SxxExx` and `1x19` stay single tokens; a year is a whole token matching `(19|20)\d\d`.

### Anchor rule

- `kind: "tv"`: the anchor is the first episode token (`S\d{1,2}E\d{1,3}[E\d]*` or `\d{1,2}x\d{1,3}`). Only tokens **after** the anchor are scanned.
- `kind: "movie"`: the anchor is the last year token `(19|20)\d\d` (covers titles containing another year such as `Blade.Runner.2049.2017` and `1917.2019`; for `The.Italian.Job.2003.1080p` the year is the release year). Only tokens **after** the anchor are scanned.
- When the expected anchor is absent, the whole title is scanned and confidence is lowered to `medium`. When an anchor exists and something matches, confidence is `high`.
- `t=search` has no declared media type: `resolveMediaKind` picks `tv` when the title has an episode token, otherwise `movie` (a year then provides the movie anchor; without a year the scan is whole-title at `medium`).

### Precedence per class

1. **Subtitle classification first.** Language tokens before `Sub`/`Subs`/`Subtitled`/`Subtitle`/`Subtitles`/`Forced`/`Subforced`/`Hardsub`/`Fansub`/`Esub`/`Esubs`/`Legenda`/`Legendado` are moved to `subs` (contiguous language list scanned backwards, e.g. `Ger.Eng.Sub` -> subs German+English, no audio). `VOSTFR` and `SUBFRENCH` -> subs French; `VOST` + language token -> that language in subs; `SUBFORCED` with no language token emits nothing. `VF2`/`VFF`/`VFQ`/`VFI`/`TRUEFRENCH` remain audio French.
2. **P0 explicit audio markers** (high): `German.DL` / `Ger.DL` -> `["German","English"]`; `Ger.Dub` / `German.Dub` / `German.Dubbed` -> German; `PLDUB` -> Polish; `HUNDUB` -> Hungarian; `RODUBBED` -> Romanian; `HEBDUB` -> Hebrew; `BGAUDIO` -> Bulgarian; `JAPANESE.AUDIO` -> Japanese; `videomann` -> German; `SwissGerman` -> German; `Dublado` / `Brazilian` / `PT-BR` -> `Portuguese (Brazil)`; `latino` -> `Latino`; `Castilian` / `Castellano` -> Spanish. If any concrete P0 audio language matched, P0 wins the audio class.
3. **P1 bare language tokens** (high, only if P0 found no audio): full names and 3+-letter codes are case-insensitive whole tokens; 2-letter codes are case-sensitive whole tokens (`DE`, `PL`, `CZ`, `SK`, `BG`, `LT`, `UA`, `JA`; movie adds `EN` and `ES`). `ES` is ignored when immediately preceded by `DTS`. Multi-language lists (e.g. `ENG-ITA-FRA`, `ENG.GER`, `English.German`) collect every listed language in order, deduplicated.
4. **Generic `DUB`/`DUBBED`**: if no concrete language matched, emits `Dubbed`; `DUB` immediately preceded by `-` is treated as a release-group suffix and ignored.
5. **Ambiguity and abstention**: `MULTI`, `ML`, `DL`, `Dual.Audio`, `Original`, `ORIG`, `Orig`, `VO`, `SUBFORCED` never infer a language. If nothing concrete (audio or subs) matched, result is `{ audio: [], subs: [], confidence: "none", matched: [], source: "regex" }`. A bracketed explicit language next to `Dual.Audio` (`Dual.Audio [Hindi 5.1]`) still matches as a bare token (`Hindi`). English is never inferred from the absence of markers.
6. **`MEDIA_KIND_TOKENS`** exposes kind-specific additions in code: movie-only `EN` (English), `ES` (Spanish, `DTS`-guarded), `VO` (original-version ambiguity marker), and lowercase `tel` (Telugu); the shared core table covers TV and movies.

### Known limits

- Unmarked English scene releases abstain (no language attrs); they stay `Unknown` in AIOStreams.
- Without an anchor (e.g. a movie title with no year, or a TV title with no episode token), whole-title scans can match title words (e.g. a movie title containing `Italian`); that is why anchorless scans are `medium` and the default `minConfidence` is `high`.
- The tables intentionally cover the listed language families; other languages abstain.

## Emission (`src/newznab.ts` / `src/search.ts`)

- `MapItemOptions` gains an optional `languageInference` option (`enabled`, `minConfidence`, `kind`); default absent/false means mapping output is byte-identical to before.
- During upstream item mapping in `search.ts`, the effective `kind` is `resolveMediaKind(params.kind ?? "auto", item.title)`, where `server.ts` sets `SearchParams.kind` from `t`: `movie` -> `movie`, `tvsearch` -> `tv`, `search` -> `auto`.
- Inference runs only when enabled **and** the upstream item has no `language` attribute. If upstream has `language`, the item's attrs are left untouched (no inferred `language`, `subs`, or provenance attrs).
- A result is emitted only when confidence meets `minConfidence` (`high` accepts `high`; `medium` accepts `high` and `medium`) and `audio` or `subs` is non-empty:
  - `newznab:attr name="language" value="<audio joined by ,>"`
  - `newznab:attr name="subs" value="<subs joined by ,>"`
  - `newznab:attr name="aggregatorLanguageSource" value="regex"`
  - `newznab:attr name="aggregatorLanguageConfidence" value="high|medium"`
  - `newznab:attr name="aggregatorLanguageMatched" value="<matched joined by |>"`

## Request log summary

`server.ts` derives `languages: { inferred, high, medium, abstained }` for `/api` search request lines from the returned page items' provenance attributes: items with `aggregatorLanguageConfidence` count as `inferred` and increment `high` or `medium`; every other returned item counts as `abstained` (including disabled inference, upstream `language` present, ambiguity, no markers, or below `minConfidence`). No titles are logged; field added to `RequestLogContext`.

## Configuration

```yaml
aggregator:
  languageInference:
    enabled: false        # opt-in; changes attributes clients see
    minConfidence: high   # high | medium
```

Validated with Zod: `enabled` strict boolean (default `false`), `minConfidence` enum `high|medium` (default `high`). Invalid values fail startup with `aggregator.languageInference.*` paths and no secrets.
