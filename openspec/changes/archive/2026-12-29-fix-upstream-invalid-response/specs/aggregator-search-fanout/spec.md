# aggregator-search-fanout Specification

## MODIFIED Requirements

### Requirement: Widened upstream result window
Each upstream indexer SHALL be queried with `offset=0` and with `limit` set to `min(offset + limit, aggregator.maxResults, indexer.maxUpstreamLimit)`, where `offset` and `limit` are the effective values from the client request and `maxUpstreamLimit` defaults to `aggregator.maxResults`. When the effective offset is at or beyond `aggregator.maxResults`, no upstream indexers SHALL be queried and an empty result set MUST be returned.

#### Scenario: Upstream limit widened for offset
- **GIVEN** `aggregator.maxResults` is 1000 and the indexer's `maxUpstreamLimit` is 1000
- **WHEN** a client requests a search with `offset=20&limit=10`
- **THEN** each enabled indexer is queried with `offset=0` and `limit=30`

#### Scenario: Per-indexer upstream limit cap applied
- **GIVEN** `aggregator.maxResults` is 1000 and indexer `alpha` has `maxUpstreamLimit: 100`
- **WHEN** a client requests a search with `limit=1000`
- **THEN** `alpha` is queried with `offset=0` and `limit=100`

#### Scenario: Offset beyond maximum skips upstream calls
- **GIVEN** `aggregator.maxResults` is 100
- **WHEN** a client requests a search with `offset=100&limit=10`
- **THEN** no upstream indexer is queried
- **AND** the response is a successful empty result set

### Requirement: Per-indexer failure isolation
A timeout, network error, non-2xx response, malformed XML, or upstream Newznab `<error>` document from one indexer SHALL NOT fail the overall search response. Failed indexers MUST be omitted, logged without secrets with `indexer`, `reason`, `status`, `contentType`, `bodyBytes`, `elapsedMs`, and sanitized `detail` (plus `upstreamCode`/`upstreamDescription` for Newznab errors), and reflected in metrics. If all enabled indexers fail, the response MUST still be HTTP 200 with valid empty Newznab RSS.

#### Scenario: One failing indexer is omitted
- **GIVEN** indexer `broken` returns HTTP 503 and indexer `healthy` returns two valid items
- **WHEN** a client performs a search
- **THEN** the response is HTTP 200 containing the two items from `healthy`
- **AND** no error is returned to the client on behalf of `broken`
- **AND** the `broken` failure is recorded in logs and metrics

#### Scenario: Malformed upstream XML is isolated
- **GIVEN** indexer `garbled` returns an unparseable XML body and indexer `healthy` returns one valid item
- **WHEN** a client performs a search
- **THEN** the response is HTTP 200 containing only the item from `healthy`

#### Scenario: All indexers failing yields empty success
- **GIVEN** all enabled indexers time out or return errors
- **WHEN** a client performs a search
- **THEN** the response is HTTP 200 with valid Newznab RSS XML containing zero items

#### Scenario: Valid RSS with zero items is a success
- **GIVEN** an enabled indexer returns HTTP 200 with valid RSS containing a `<channel>` and no `<item>` elements
- **WHEN** a client performs a search
- **THEN** the indexer is treated as successful with zero parsed results
- **AND** `aggregator_indexer_errors_total{indexer,reason="invalid_response"}` does not increase

#### Scenario: Upstream Newznab error document is classified with its code
- **GIVEN** an enabled indexer returns HTTP 200 with `<error code="200" description="Missing parameter"/>`
- **WHEN** a client performs a search
- **THEN** the indexer is counted as `invalid_response`
- **AND** the warning includes `status`, `contentType`, `bodyBytes`, `elapsedMs`, `detail`, `upstreamCode` `200`, and `upstreamDescription` `Missing parameter`
- **AND** for codes 100, 101, 102, 403, 429, 500, or 501 the warning message is `upstream rejected request`

## ADDED Requirements

### Requirement: Host-rejected enclosure drops
Items whose enclosure URL resolves to a host other than the indexer origin or a configured `grabHosts` hostname MUST be dropped. Such drops MUST be logged once per indexer with `droppedItems` and `firstEnclosureHost` and MUST NOT increment `aggregator_indexer_errors_total` or be classified `invalid_response`. Other mapping rejections (such as oversized signed grab URLs) MUST still increment `aggregator_indexer_errors_total{indexer,reason="invalid_response"}`.

#### Scenario: All items on an untrusted host produce one aggregated warning
- **GIVEN** indexer `alpha` has no `grabHosts` and returns two items whose enclosures are on `downloads.example`
- **WHEN** a client performs a search
- **THEN** the result set is empty and the indexer is still recorded as a successful upstream request
- **AND** one warning is logged with `indexer: alpha`, `droppedItems: 2`, and `firstEnclosureHost: downloads.example`
- **AND** no `invalid_response` error metric is incremented for `alpha`
