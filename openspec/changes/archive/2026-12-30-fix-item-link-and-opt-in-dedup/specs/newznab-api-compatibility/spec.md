# newznab-api-compatibility Specification

## MODIFIED Requirements

### Requirement: Search response item field mapping
Search responses SHALL be Newznab RSS XML with one `<item>` per returned result. Items MUST pass through `title`, `guid`, `comments`, `pubDate`, `enclosure` attributes (`url`, `type`, `length`), and `size` when present in the upstream item, MUST include a `<link>` element equal to the item's enclosure grab URL, and MUST include `newznab:attr` entries for `usenetdate`, `language`, `subs`, and `poster` when present upstream.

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

### Requirement: Enclosure URLs target the aggregator
Each search result enclosure URL MUST point to the aggregator's own `/api?t=get` endpoint with a signed opaque token, carried in both the `guid` and `id` query parameters, and the requesting client's URI-component-encoded `apikey`, never directly to the upstream indexer URL. The enclosure `type` MUST contain the substring `nzb`, defaulting to `application/x-nzb` when the upstream type is missing or lacks `nzb`.

#### Scenario: Enclosure URL rewritten
- **GIVEN** `server.publicBaseUrl` is `https://nzb.example.com` and the caller authenticated with key `k1`
- **WHEN** a result from upstream indexer `alpha` is returned
- **THEN** its enclosure URL starts with `https://nzb.example.com/api?t=get&guid=`
- **AND** the enclosure URL contains `apikey=k1`
- **AND** the enclosure URL does not contain the upstream host or upstream API key

#### Scenario: Caller API key encoded in enclosure URL
- **GIVEN** `server.publicBaseUrl` is `https://nzb.example.com` and the caller authenticated with key `k+1&2`
- **WHEN** the aggregator emits an enclosure URL
- **THEN** the URL contains `apikey=k%2B1%262`
- **AND** the raw `&` character is not present inside the `apikey` value

#### Scenario: Enclosure URL carries a stable per-item id token
- **GIVEN** two results from upstream indexers are returned
- **WHEN** the aggregator emits their enclosure URLs
- **THEN** each URL's `id` query parameter equals its `guid` query parameter
- **AND** the two URLs have different `id` values

#### Scenario: Non-NZB enclosure type normalised
- **GIVEN** an upstream item has enclosure type `application/octet-stream`
- **WHEN** the aggregator returns that item
- **THEN** the enclosure type is `application/x-nzb`
- **AND** the enclosure type contains `nzb`
