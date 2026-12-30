# newznab-api-compatibility Specification

## MODIFIED Requirements

### Requirement: Search response item field mapping
Search responses SHALL be Newznab RSS XML with one `<item>` per result. Items MUST pass through upstream `title`, `guid`, `comments`, `pubDate`, `size`, `enclosure` attributes, and `usenetdate`/`language`/`subs`/`poster` attrs, and include a `<link>` equal to the enclosure grab URL. With language inference enabled and no upstream `language` attr, items MUST include inferred `language`/`subs` and provenance attrs without overriding upstream data.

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

#### Scenario: Inference disabled leaves item attributes unchanged
- **GIVEN** `aggregator.languageInference.enabled: false` (default)
- **WHEN** the aggregator returns an item whose title contains language markers and has no upstream `language` attribute
- **THEN** the item contains no `language`, `subs`, or `aggregatorLanguage*` attributes
