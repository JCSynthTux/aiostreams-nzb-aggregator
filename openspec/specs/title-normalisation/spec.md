# title-normalisation Specification

## Purpose

Defines opt-in, conservative release-title normalisation that rewrites only the whole tokens AIOStreams cannot parse (e.g. `EAC3D`, `AAC2.0`) into delimiter-separated forms it accepts, preserving delimiters, anchor, release group, and language tokens, with provenance attributes and a request-log rewrite count.

## Requirements

### Requirement: Opt-in title normalisation
The config SHALL expose `aggregator.titleNormalisation.enabled` (strict boolean, default `false`). When disabled, emitted item titles MUST be byte-identical to upstream with no title provenance attrs. When enabled, titles SHALL rewrite only tokens AIOStreams cannot parse after the anchor; language inference MUST run on the original title first. Unchanged titles stay byte-identical without provenance attrs.

#### Scenario: Disabled keeps titles byte-identical
- **GIVEN** `aggregator.titleNormalisation.enabled` is `false` (default) and an upstream item titled `Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K`
- **WHEN** the aggregator returns the search result
- **THEN** the emitted `<title>` is `Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K`
- **AND** no `aggregatorTitleNormalised` or `aggregatorTitleRewrites` attributes are present

#### Scenario: Enabled rewrites unparseable tokens
- **GIVEN** `aggregator.titleNormalisation.enabled: true` and the TV title `Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K`
- **WHEN** the aggregator returns the search result
- **THEN** the emitted `<title>` is `Breaking.Bad.S01E01.German.EAC3.5.1.DL.2160p.WEB.SDR.HEVC-NIMA4K`
- **AND** the item includes `aggregatorTitleNormalised` `true` and `aggregatorTitleRewrites` containing `EAC3D→EAC3` and `+5.1`

#### Scenario: Already parseable titles stay unchanged
- **GIVEN** `aggregator.titleNormalisation.enabled: true` and a title whose tokens AIOStreams already parses, such as `Movie.2024.1080p.WEB-DL.DDP5.1.H.264-GRP` or `Movie.2024.2160p.WEB-DL.DOVI.H265-GRP`
- **WHEN** the aggregator returns the search result
- **THEN** the emitted `<title>` equals the upstream title
- **AND** no title provenance attributes are added

#### Scenario: Language inference reads the original title before normalisation
- **GIVEN** both `aggregator.languageInference.enabled: true` and `aggregator.titleNormalisation.enabled: true`
- **AND** an upstream item titled `Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K` with no `language` attribute
- **WHEN** the aggregator returns the search result
- **THEN** the item has `language` `German,English` and `aggregatorLanguageMatched` `GERMAN|DL(non-adjacent)`
- **AND** the emitted title is the normalised `Breaking.Bad.S01E01.German.EAC3.5.1.DL.2160p.WEB.SDR.HEVC-NIMA4K`

### Requirement: Conservative whole-token rewrites after the anchor
Normalisation SHALL rewrite only whole tokens after the movie-year/TV-episode anchor (or whole title without one), preserving delimiters, release group, year, season/episode, and language tokens. Only unparseable tokens change: `EAC3D`/`AC3D` to `EAC3`/`AC3` (appending `5.1` only when no explicit channel exists), and attached channels (`AAC2.0`, `DTS5.1`, ...) to delimiter-separated forms. Pre-anchor tokens, `-GROUP` suffixes, and `DD5.1`/`DDP5.1`/`DD+5.1` MUST NOT change.

#### Scenario: Anchor protects the series title
- **GIVEN** `EAC3D.Movie.2024.1080p.WEB-DL` for kind `movie` and `EAC3D.Show.S01E01.1080p.WEB-DL` for kind `tv`
- **WHEN** the title is normalised
- **THEN** both titles are unchanged because `EAC3D` appears before the anchor

#### Scenario: Channel fill only when no explicit channel is present
- **GIVEN** titles `Show.S01E01.EAC3D.2.0.1080p.WEB-DL`, `Movie.2024.EAC3D.5.1.1080p.WEB-DL`, `Movie.2024.EAC3D.7.1.1080p.WEB-DL`, and `Movie.2024.EAC3D.Stereo.1080p.WEB-DL`
- **WHEN** the titles are normalised
- **THEN** `EAC3D` becomes `EAC3` and no `5.1` is inserted (channels are already present)
- **AND** `Movie.2024.EAC3D.1080p.WEB-DL` becomes `Movie.2024.EAC3.5.1.1080p.WEB-DL`

#### Scenario: Delimiter style is preserved
- **GIVEN** `Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K` and `Show S01E01 EAC3D DL 1080p WEB-DL`
- **WHEN** the titles are normalised
- **THEN** the dot-style title becomes `Breaking.Bad.S01E01.German.EAC3.5.1.DL.2160p.WEB.SDR.HEVC-NIMA4K`
- **AND** the space-style title becomes `Show S01E01 EAC3 5.1 DL 1080p WEB-DL`

#### Scenario: Attached channels are separated from the codec
- **GIVEN** titles `Movie.2024.1080p.WEBRip.AAC2.0.H264-GRP`, `Movie.2024.1080p.WEB-DL.DTS5.1.H264-GRP`, `Movie.2024.1080p.WEB-DL.TrueHD5.1.H264-GRP`, and `Movie.2024.1080p.WEB-DL.FLAC2.0.H264-GRP`
- **WHEN** the titles are normalised
- **THEN** they become `Movie.2024.1080p.WEBRip.AAC.2.0.H264-GRP`, `Movie.2024.1080p.WEB-DL.DTS.5.1.H264-GRP`, `Movie.2024.1080p.WEB-DL.TrueHD.5.1.H264-GRP`, and `Movie.2024.1080p.WEB-DL.FLAC.2.0.H264-GRP`

#### Scenario: Already parseable audio spellings are untouched
- **GIVEN** titles containing `DDP5.1`, `DD5.1`, `DD+5.1`, `EAC3.5.1`, `DOVI`, `HDR10PLUS`, `HEVC10`, `H265`, `AVC`, `WEBDL`, `BLURAY`, `UHD`, and `REMUX`
- **WHEN** the titles are normalised
- **THEN** each title is unchanged and `changed` is `false`

#### Scenario: Release group is never rewritten
- **GIVEN** titles `Movie.2024.1080p.x264-EAC3D` and `Movie.2024.1080p.x264-AAC2.0`
- **WHEN** the titles are normalised
- **THEN** both titles are unchanged

### Requirement: Provenance attributes and log count
When a title is rewritten, the item SHALL include `newznab:attr` `aggregatorTitleNormalised="true"` and `aggregatorTitleRewrites` listing each rewrite joined by `;`. The original title MUST NOT be emitted as a separate attribute. Search request log lines SHALL include `titleRewrites` equal to the number of returned items whose title was rewritten, without logging titles.

#### Scenario: Provenance attributes describe rewrites
- **GIVEN** title normalisation enabled and an item titled `Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K`
- **WHEN** the response is rendered
- **THEN** the item includes `aggregatorTitleNormalised` `true`
- **AND** `aggregatorTitleRewrites` is `EAC3D→EAC3;+5.1`
- **AND** no `aggregatorOriginalTitle` attribute is present

#### Scenario: Request log counts rewrites
- **GIVEN** title normalisation enabled and a search returning one rewritten item and one unchanged item
- **WHEN** the request log line is emitted
- **THEN** the log contains `titleRewrites: 1`
- **AND** the log contains no item titles

#### Scenario: Disabled or unchanged writes no rewrite count
- **GIVEN** title normalisation disabled (or enabled with no rewritable titles)
- **WHEN** a search returns two items
- **THEN** the request log contains `titleRewrites: 0`
