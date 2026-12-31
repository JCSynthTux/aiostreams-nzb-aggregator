# Design: Enhance release information for AIOStreams

## Context

The aggregator fans search results out from Newznab indexers to AIOStreams and can enrich them before returning RSS. Two gaps were verified against AIOStreams v2.39.2 (`/tmp/opencode/aiostreams/packages/core/src`):

1. Non-adjacent dual-language `DL` tokens are not understood by the language-inference module, so `Breaking.Bad.S01E01.German.EAC3D.DL...` yields `German` only.
2. AIOStreams derives audio/HDR/codec/source only from the title. Glued tokens such as `EAC3D` and `AAC2.0` fall outside its whole-token regex boundaries.

## AIOStreams licence

AIOStreams is licensed under **AGPL-3.0** (verified in `/tmp/opencode/aiostreams/LICENSE`). This repository is MIT-licensed and does **not** copy AIOStreams code, regexes, or tables. Behaviour was observed by reading the source and probing token parses in a throwaway `/tmp` script; the committed parity test only asserts that normalised titles expose delimiter-surrounded canonical tokens documented as AIOStreams parser inputs.

## What AIOStreams reads (attribute vs title)

| Information | AIOStreams source | Read from attribute? | Read from title? | Aggregator action |
| --- | --- | --- | --- | --- |
| Audio languages | `newznab:attr name="language"` override; `parser/regex.ts` language regexes otherwise | Yes (`language`, override wins) | Yes | Infer `language` attr when enabled; original title is scanned; non-adjacent `DL` adds English |
| Subtitle languages | `newznab:attr name="subs"` override; title regexes otherwise | Yes (`subs`, override wins) | Yes | Infer `subs` attr when enabled |
| Resolution | `parser/regex.ts` resolutions (`(bd\|hd\|m)?(4k\|2160(p\|i)?)\|u(ltra)?[ ._-]?hd\|...`) | No | Yes | Leave alone (already parses `2160p`, `4K`, `UHD`, `1080i`, `m1080p`) |
| Quality/source | `parser/regex.ts` qualities (`web[ ._-]?(dl)?...`, `blu[ ._-]?ray`, `remux`, ...) | No | Yes | Leave alone (`WEBDL`, `WEB-DL`, `WEB.DL`, `WEBRIP`, `BLURAY`, `BLU-RAY`, `REMUX`, `BDRip`, `HDTV`, `DVDRip`, `CAM`, `TS`, `TC`, `SCR` all parse) |
| Video codec | `parser/regex.ts` encodes (`hevc[ ._-]?(10)?\|[xh][ ._-]?265`, `avc\|[xh][ ._-]?264`, `av1`, `vc[ ._-]?1`, `xvid`, `divx`, `mpeg-4`) | No | Yes | Leave alone (`HEVC`, `HEVC10`, `H265`, `H.265`, `x265`, `AVC`, `H264`, `VC-1`, `XVID`, `AV1`, `MPEG-4` parse) |
| Audio tags | `parser/regex.ts` audioTags (`Atmos`, `DD+` = `d...d...p\|+` or `e[ ._-]?ac[ ._-]?3`, `DD` = `d...d...` or `(?<!e[ ._-]?)ac[ ._-]?3`, `DTS[X/HD/HD MA/ES]`, `TrueHD`, `PCM`, `OPUS`, `AAC`, `FLAC`) | No | Yes | Rewrite `EAC3D` -> `EAC3` (+`5.1`), `AC3D` -> `AC3` (+`5.1`); separate attached channels for `AAC`/`AC3`/`EAC3`/`DTS`/`TrueHD`/`FLAC`/`Opus`/`PCM`; leave `DD`/`DDP` attached forms |
| Audio channels | `parser/regex.ts` audioChannels (`2.0`, `5.1`, `6.1`, `7.1`, optional `DD`/`Dolby Digital` prefix, optional `ch`) | No | Yes | Insert channel delimited when glued; `EAC3D` implies `5.1` only when no explicit channel (`2.0`, `5.1`, `6.1`, `7.1`, `stereo`, `mono`) exists |
| Visual tags | `parser/regex.ts` visualTags (`10bit`, `HDR10+` = `hdr[ ._-]?10[ ._-]?(p(lus)?\|[+])`, `HDR10`, `HDR`, `HLG`, `DV` = `do?(lby)?[ ._-]?vi?(sion)?\|dv`, `SDR`, ...) | No | Yes | Leave alone (`DOVI`, `Dolby.Vision`, `DV`, `HDR10PLUS`, `HDR10+`, `HDR10-PLUS`, `SDR`, `HLG`, `10bit` parse). Known quirk: `HDR` immediately followed by `1080p`/`10bit` is swallowed by its negative lookahead; not rewritten (would require false info or reordering) |
| Seasons/episodes, year, release group | `@aiostreams/release-parser` | No | Yes | Untouched by normalisation (`SxxExx`, year, `-GROUP` preserved) |

Consequences: `language`/`subs` attrs are the only attributes worth emitting for AIOStreams; title normalisation is the only way to improve audio/HDR/codec/source parsing, hence opt-in and conservative.

## Language inference: non-adjacent DL

In `src/language.ts`:

- Add `DL_LANGUAGES = { German, French, Italian, Spanish, Polish }` (conservative scene dual-language set; verified for German, extended to the same convention in the other listed languages).
- During the audio pass, a standalone whole-token `DL` is recorded when its previous token is not `web` (`WEB-DL`, `WEB.DL`) and its `delimiterBefore` does not contain `-` (release-group suffix `-DL` ignored). `DLRip`/`WEBDL` are single tokens and never match `dl`.
- After audio selection: if a non-adjacent `DL` was seen, `audio.length === 1`, the single language is in `DL_LANGUAGES`, and `English` is absent, append `English` and add marker `DL(non-adjacent)` to `matched`.
- Precedence is unchanged: adjacent `German.DL`/`Ger.DL` remains P0 (`GERMAN.DL` marker, `German,English`); bare P1 tokens stay P1; `ML` remains ambiguous and never adds English; `WEB-DL` alone or `DL` without a concrete language still abstains; explicit multi-language lists (`English.German`, `German.French`) are left as written.
- Confidence keeps the existing anchor rule: anchored matches are `high`, anchorless whole-title scans stay `medium` (so anchorless specs remain consistent). The Breaking Bad example is anchored (`S01E01`) and therefore `high`.

## Title normalisation (`src/title-normalise.ts`)

Pure function:

```ts
export interface TitleNormalisationResult {
  title: string;
  changed: boolean;
  rewrites: string[];
}
export function normaliseTitle(title: string, kind: MediaKind): TitleNormalisationResult;
```

### Tokenisation and anchor

- Tokens are maximal runs outside whitespace and `. _ - ( ) [ ]`, with one exception: a dot between channel digits (`2.0`, `5.1`, `6.1`, `7.1`, optionally attached as `AAC2.0` or suffixed `ch`) is kept inside the token so codec+channel rules can see it. `2024.1080p` and `S01E01.1080p` still split correctly because only `2|5|6|7 . 0|1` merges.
- Anchors mirror `src/language.ts`: TV uses the first `SxxExx`/`1x19` token, movie uses the last `(19|20)\d\d` token; only tokens after the anchor are scanned, or the whole title when no anchor exists.
- The last token is skipped when its preceding delimiter contains `-` (release group).
- Reconstruction preserves every delimiter and untouched token byte-for-byte.

### Rewrite rules (each justified against AIOStreams' boundaries)

| Pattern | Rewrite | Delimiter handling | Justification |
| --- | --- | --- | --- |
| `EAC3D` | `EAC3`, plus `5.1` when no explicit channel token exists | Inserted channel uses the token's trailing delimiter (`.`/` `/`_`/`-`), default `.`; so `EAC3D.DL` -> `EAC3.5.1.DL` | AIOStreams `DD+` regex `e[ ._-]?ac[ ._-]?3` requires a delimiter/end after `3`; `D` breaks the boundary and the audio tag disappears. Dual-language releases imply 5.1 when no channel is stated; explicit channels (`2.0`, `5.1`, `6.1`, `7.1`, `stereo`, `mono`) suppress the fill. |
| `AC3D` | `AC3`, plus `5.1` when no explicit channel token exists | same | AIOStreams `DD` regex `(?<!e[ ._-]?)ac[ ._-]?3` requires a delimiter/end after `3`; `D` breaks it. |
| `(AAC\|AC3\|EAC3\|DTS\|TrueHD\|FLAC\|Opus\|PCM)(2.0\|5.1\|6.1\|7.1)(ch)?` | `codec<delimiter>channel[ch]` | Uses the token's trailing delimiter | AIOStreams channel regexes require a delimiter before the channel and only allow a `DD`/`Dolby Digital` prefix to attach; `AAC5.1`/`DTS5.1`/`TrueHD5.1` also lose the codec tag at the boundary. `DD5.1`/`DDP5.1`/`DD+5.1` already parse and are excluded. |

Trace entries: `EAC3D→EAC3` then `+5.1` (or `AAC2.0→AAC.2.0`); joined with `;` in `aggregatorTitleRewrites`.

### Emission (`src/newznab.ts`, `src/search.ts`, `src/server.ts`)

- `MapItemOptions` gains optional `titleNormalisation: { enabled, kind }`. Mapping first computes inferred language attrs from the **original** `parsed.title`, then if enabled calls `normaliseTitle(parsed.title, resolveMediaKind(kind, parsed.title))`.
- If `changed`, emitted `item.title` is the normalised title and two attrs are appended: `aggregatorTitleNormalised=true`, `aggregatorTitleRewrites=<rewrites joined ;>`. No original-title attribute is emitted. Unchanged titles add nothing; disabled leaves output byte-identical.
- `src/search.ts` passes the configured `titleNormalisation` flag and search kind alongside language inference.
- `src/server.ts` counts items with `aggregatorTitleNormalised="true"` into request log `titleRewrites` (number, no titles), alongside `languages`.

## Configuration

```yaml
aggregator:
  titleNormalisation:
    enabled: false   # opt-in; rewrites title tokens AIOStreams cannot parse
```

Zod `TitleNormalisationSchema` with strict boolean (`error: "must be a boolean"`), defaulting to `{ enabled: false }`; invalid values fail startup naming `aggregator.titleNormalisation*` without secrets.
