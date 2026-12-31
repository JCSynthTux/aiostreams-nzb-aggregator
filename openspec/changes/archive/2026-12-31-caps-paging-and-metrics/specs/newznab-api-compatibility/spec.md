# newznab-api-compatibility Specification

## MODIFIED Requirements

### Requirement: Capabilities document
`GET /api?t=caps` SHALL return Newznab capabilities XML locally without querying upstream indexers. It MUST advertise `server.name`, limits `max = min(aggregator.maxResults, Σ enabled maxUpstreamLimit × maxUpstreamPages)` with default 100, available `movie`/`tvsearch`/`search` modes with supported parameters, and the standard 22-id Newznab movie and TV category tree (see scenarios).

#### Scenario: Caps document describes the aggregator
- **GIVEN** `server.name` is `My Aggregator` and the achievable paging depth is 500
- **WHEN** a client requests `GET /api?t=caps&apikey=<valid>`
- **THEN** the response is Newznab caps XML with server title `My Aggregator`
- **AND** it advertises `movie`, `tvsearch`, and `search` as available search modes
- **AND** it advertises movie and TV categories including 2000 and 5000
- **AND** the limits section reports maximum 500 and default 100

#### Scenario: Caps does not contact indexers
- **GIVEN** enabled indexers are unreachable
- **WHEN** a client requests `GET /api?t=caps&apikey=<valid>`
- **THEN** the response is HTTP 200 with the caps XML
- **AND** no upstream indexer request is made

#### Scenario: Caps lists the standard TV and movie categories
- **GIVEN** a client requests `GET /api?t=caps&apikey=<valid>`
- **WHEN** the category tree is inspected
- **THEN** `5010` is `TV/WEB-DL` and `5020` is `TV/Foreign`
- **AND** `5060` is `TV/Sport`, `5070` is `TV/Anime`, `5080` is `TV/Documentary`, and `5090` is `TV/x265`
- **AND** movie subcategories `2070` (`Movies/DVD`), `2080` (`Movies/WEB-DL`), and `2090` (`Movies/x265`) are listed

#### Scenario: Caps limits max reports achievable paging depth
- **GIVEN** `aggregator.maxResults` is 1000, `aggregator.maxUpstreamPages` is 2, three enabled indexers have `maxUpstreamLimit: 100`, and one disabled indexer has `maxUpstreamLimit: 100`
- **WHEN** a client requests `GET /api?t=caps&apikey=<valid>`
- **THEN** the limits section reports `max="600"` (three enabled indexers × 100 × 2; the disabled indexer is excluded)
- **AND** the default remains 100

#### Scenario: Caps max is capped by aggregator.maxResults
- **GIVEN** `aggregator.maxResults` is 500 and the paging depth of enabled indexers exceeds 500
- **WHEN** a client requests `GET /api?t=caps&apikey=<valid>`
- **THEN** the limits section reports `max="500"`

### Requirement: Search response envelope
Search responses SHALL be RSS 2.0 XML in the Newznab namespace with `<newznab:response offset="..." total="..."/>` as a child of `<channel>`. `offset` MUST equal the requested offset; `total` MUST equal `mergedUniqueCount + remainingUpstream` per `aggregator-search-fanout` (potentially exceeding `maxResults`). Empty results yield valid RSS with zero items and total 0.

#### Scenario: Envelope reports offset and total
- **GIVEN** a search with `offset=2&limit=1` over three merged deduplicated results
- **WHEN** the aggregator responds
- **THEN** the response contains one item
- **AND** `newznab:response` reports `offset="2"` and `total="3"`

#### Scenario: Response element is child of channel
- **GIVEN** a valid search with at least one result
- **WHEN** the aggregator emits RSS XML
- **THEN** `<newznab:response>` appears as a child of `<channel>`
- **AND** placing it after the `<item>` elements is allowed

#### Scenario: Empty result set is valid XML
- **GIVEN** all enabled indexers return zero items or fail
- **WHEN** the aggregator responds to a valid search
- **THEN** the response is HTTP 200 with valid RSS XML containing zero items
- **AND** `newznab:response` reports `total="0"`

#### Scenario: Envelope total includes unfetched upstream rows
- **GIVEN** an indexer reports upstream total 200 but paging stops after fetching 100 unique rows
- **WHEN** the aggregator responds
- **THEN** the response contains 100 items with `limit=1000` sliced from fetched rows
- **AND** `newznab:response` reports `total="200"`
