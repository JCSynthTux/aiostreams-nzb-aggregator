# newznab-api-compatibility Specification

## MODIFIED Requirements

### Requirement: Search response item field mapping
Search responses SHALL be Newznab RSS XML with one `<item>` per result. Items MUST pass through upstream `title`, `guid`, `comments`, `pubDate`, `size`, `enclosure`, `usenetdate`/`language`/`subs`/`poster`, and include a `<link>` equal to the enclosure grab URL. Language inference adds `language`/`subs` and provenance attrs without overriding upstream data; title normalisation may rewrite `title` with `aggregatorTitle*` provenance attrs when enabled.

#### Scenario: Upstream item fields preserved
- **GIVEN** an upstream indexer returns an item with title, guid, comments, pubDate, size, enclosure, and `usenetdate`, `language`, `subs`, `poster` attributes
- **WHEN** the aggregator returns search results
- **THEN** the response item contains the same title, guid, comments, pubDate, size, and enclosure length
- **AND** the response item contains `newznab:attr` entries for `usenetdate`, `language`, `subs`, and `poster` with the upstream values

#### Scenario: Upstream item missing optional fields
- **GIVEN** an upstream indexer returns an item with only title, guid, and an enclosure URL
- **WHEN** the aggregator returns search results
- **THEN** the response item is emitted successfully without the missing optional fields
- **AND** the response remains valid XML

#### Scenario: Each item has a per-item link equal to its enclosure URL
- **GIVEN** an upstream indexer returns two items with distinct enclosure URLs
- **WHEN** the aggregator emits search results
- **THEN** each `<item>` includes a `<link>` element
- **AND** each `<link>` equals that item's `<enclosure url="...">` value
- **AND** the two links are distinct

#### Scenario: Inferred language attributes emitted when enabled
- **GIVEN** `aggregator.languageInference.enabled: true` and an upstream item with title `Movie.2024.GERMAN.DL.1080p` and no `language` attribute
- **WHEN** the aggregator returns the search result
- **THEN** the item includes `newznab:attr` `language` with value `German,English`
- **AND** includes `aggregatorLanguageSource` `regex`, `aggregatorLanguageConfidence` `high`, and `aggregatorLanguageMatched` containing the matched marker

#### Scenario: Upstream language attribute not overridden
- **GIVEN** `aggregator.languageInference.enabled: true` and an upstream item with `language` `French` and a title containing `GERMAN.DL`
- **WHEN** the aggregator returns the search result
- **THEN** the item's `language` attribute remains `French`
- **AND** no inferred `language`, `subs`, or provenance attributes are added

#### Scenario: Normalised title emitted when title normalisation is enabled
- **GIVEN** `aggregator.titleNormalisation.enabled: true` and an upstream item titled `Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K`
- **WHEN** the aggregator returns the search result
- **THEN** the item `<title>` is `Breaking.Bad.S01E01.German.EAC3.5.1.DL.2160p.WEB.SDR.HEVC-NIMA4K`
- **AND** the item includes `aggregatorTitleNormalised` `true` and `aggregatorTitleRewrites` `EAC3D→EAC3;+5.1`

#### Scenario: Original title preserved when title normalisation is disabled
- **GIVEN** `aggregator.titleNormalisation.enabled: false` (default) and an upstream item titled `Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K`
- **WHEN** the aggregator returns the search result
- **THEN** the item `<title>` is the original upstream title
- **AND** no `aggregatorTitle*` attributes are present

#### Scenario: Title normalisation and language inference compose
- **GIVEN** both language inference and title normalisation enabled and an upstream item titled `Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K` with no `language` attribute
- **WHEN** the aggregator returns the search result
- **THEN** the item includes `language` `German,English`
- **AND** the emitted title is `Breaking.Bad.S01E01.German.EAC3.5.1.DL.2160p.WEB.SDR.HEVC-NIMA4K`

#### Scenario: Inference disabled leaves item attributes unchanged
- **GIVEN** `aggregator.languageInference.enabled: false` (default)
- **WHEN** the aggregator returns an item whose title contains language markers and has no upstream `language` attribute
- **THEN** the item contains no `language`, `subs`, or `aggregatorLanguage*` attributes
