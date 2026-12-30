# aggregator-search-fanout Specification

## Purpose

Defines how a single aggregator search is fanned out to multiple upstream Newznab indexers and how their responses are isolated, transformed, merged, deduplicated, ordered, and paginated into one result set.

## Requirements

### Requirement: Parallel fan-out to enabled indexers
For every accepted search, the aggregator SHALL query all enabled indexers concurrently and SHALL NOT query disabled indexers. Each upstream request MUST use the indexer's configured base URL and `apiPath` (default `/api`) with the caller's search parameters mapped for that indexer.

#### Scenario: All enabled indexers queried in parallel
- **GIVEN** three enabled indexers `alpha`, `beta`, and `gamma` each taking 100 ms to respond
- **WHEN** a client sends one search request
- **THEN** all three indexers receive a query
- **AND** the total search latency is well below the sequential sum of indexer latencies

#### Scenario: Disabled indexer not queried
- **GIVEN** indexer `delta` is configured with `enabled: false`
- **WHEN** a search is performed
- **THEN** no upstream request is sent to `delta`
- **AND** results from enabled indexers are returned normally

#### Scenario: Per-indexer API path honoured
- **GIVEN** enabled indexer `alpha` has `apiPath: /custom/api`
- **WHEN** a search is performed
- **THEN** the upstream request path is `/custom/api`
- **AND** the query parameters are appended to that path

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

### Requirement: Per-indexer timeout enforcement
Every upstream indexer request MUST be bounded by the indexer's `timeoutMs` when set, otherwise by `aggregator.searchTimeoutMs`. The timeout MUST remain armed until the upstream response body is fully consumed, covering headers and body read. An indexer that exceeds its timeout MUST be aborted and treated as a failed indexer for that search.

#### Scenario: Slow indexer times out without blocking others
- **GIVEN** indexer `slow` has `timeoutMs: 200` and indexer `fast` responds in 50 ms
- **WHEN** a client performs a search
- **THEN** the request to `slow` is aborted at its timeout
- **AND** the search completes with results from `fast`
- **AND** the response does not wait indefinitely for `slow`

#### Scenario: Global timeout used when indexer timeout absent
- **GIVEN** an enabled indexer has no `timeoutMs` and `aggregator.searchTimeoutMs` is 500
- **WHEN** a search is performed
- **THEN** that upstream request is aborted after 500 ms if it has not completed

#### Scenario: Timeout remains armed while reading response body
- **GIVEN** indexer `slowbody` sends response headers within its timeout but stalls before finishing the response body
- **WHEN** the indexer timeout expires during body read
- **THEN** the upstream fetch is aborted and `slowbody` is treated as a failed indexer

### Requirement: Client disconnect cancels upstream searches
When the inbound client request is aborted or the client disconnects (`request.signal` aborted), the aggregator MUST abort every in-flight upstream fetch for that search.

#### Scenario: Client disconnect aborts upstream search fetches
- **GIVEN** a client search is in flight to enabled indexers
- **WHEN** the client disconnects and the inbound request signal aborts
- **THEN** the upstream fetches are aborted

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

### Requirement: Per-indexer category remap and strip
An indexer with `catMode: strip` MUST NOT receive a `cat` parameter. Otherwise, when an indexer has `catMap`, each comma-separated code in the effective `cat` MUST be replaced by its mapped upstream code when a mapping exists and left unchanged when no mapping exists. `catMode: strip` takes precedence over `cat` and `catMap`; without `catMap` the effective `cat` passes through unchanged. The `catMap` remap behaviour is retained.

#### Scenario: Category code remapped
- **GIVEN** indexer `alpha` has `catMap` mapping `2000` to `2040` and indexer `beta` has no mapping
- **WHEN** a client searches with `cat=2000,5000`
- **THEN** `alpha` is queried with `cat=2040,5000`
- **AND** `beta` is queried with `cat=2000,5000`

#### Scenario: Category parameter stripped
- **GIVEN** indexer `alpha` has `catMode: strip` and `catMap` mapping `2000` to `2040`
- **WHEN** a client searches with `cat=2000`
- **THEN** the upstream request to `alpha` does not contain a `cat` parameter

### Requirement: Default category when client omits cat
When the client omits `cat`, the effective `cat` for an indexer without `catMode: strip` MUST be the default movie/TV category list advertised by `t=caps`, not omitted passthrough.

#### Scenario: Default movie and TV categories sent when client omits cat
- **GIVEN** indexer `alpha` does not have `catMode: strip`
- **WHEN** a client performs a search without a `cat` parameter
- **THEN** the upstream request to `alpha` contains `cat` equal to the same default movie/TV category list advertised by `t=caps`

#### Scenario: Strip mode omits default categories too
- **GIVEN** indexer `alpha` has `catMode: strip`
- **WHEN** a client performs a search without a `cat` parameter
- **THEN** the upstream request to `alpha` does not contain a `cat` parameter

### Requirement: Title normalization for deduplication
Deduplication title normalization SHALL Unicode-lowercase the title, replace each run of non-alphanumeric characters with a single space, and trim leading and trailing whitespace. Titles that normalize to an empty string MUST NOT be used as a basis for deduplication.

#### Scenario: Titles normalized for comparison
- **GIVEN** titles `Movie.A.2024.1080p` and `movie a 2024 1080p`
- **WHEN** the aggregator normalizes both titles
- **THEN** both normalize to the same non-empty string
- **AND** titles that normalize to an empty string do not cause unrelated items to be deduplicated

### Requirement: Result merging and deduplication
The aggregator SHALL merge parsed upstream items and remove duplicates within a scope: per indexer by default (`aggregator.dedupAcrossIndexers: false`), or across indexers when `true`. Duplicates match on same non-empty normalized title with both sizes within ±1%, upstream GUID, or normalized upstream URL; missing size MUST NOT match by title. Winner: lowest `priority`, then indexer name, then input order.

#### Scenario: Same title deduplicated across indexers
- **GIVEN** `aggregator.dedupAcrossIndexers` is `true`, indexer `alpha` has priority 10, and indexer `beta` has priority 20
- **AND** both return the same normalized title with sizes within ±1%
- **WHEN** the aggregator merges the results
- **THEN** only one item appears in the response
- **AND** the retained item has `sourceIndexerName` `alpha`

#### Scenario: Same title with materially different sizes both kept
- **GIVEN** indexer `alpha` returns title `Movie.2024.1080p` with size 1.0 GB and indexer `beta` returns title `Movie.2024.1080p` with size 4.4 GB
- **WHEN** the aggregator merges the results
- **THEN** both items appear in the response
- **AND** neither item is removed as a duplicate

#### Scenario: Same title with sizes within one percent deduplicated
- **GIVEN** `aggregator.dedupAcrossIndexers` is `true` and indexer `alpha` with priority 10 and indexer `beta` with priority 20 return items with the same normalized title and sizes 1.000 GB and 1.005 GB (within ±1%)
- **WHEN** the aggregator merges the results
- **THEN** only one item appears in the response
- **AND** the retained item is from `alpha` due to duplicate-resolution priority

#### Scenario: Matching GUID or URL deduplicated
- **GIVEN** `aggregator.dedupAcrossIndexers` is `true` and two items share the same upstream GUID but different titles
- **WHEN** the aggregator merges the results
- **THEN** only one item with that GUID appears
- **AND** items sharing the same normalized upstream URL are likewise deduplicated

#### Scenario: Higher-priority indexer wins duplicate
- **GIVEN** `aggregator.dedupAcrossIndexers` is `true`, indexer `alpha` has priority 10, and indexer `beta` has priority 20
- **AND** both return the same normalized title with sizes within ±1%
- **WHEN** the aggregator deduplicates the items
- **THEN** the retained item has `sourceIndexerName` equal to `alpha`

#### Scenario: Default keeps the same release from two indexers as two items
- **GIVEN** `aggregator.dedupAcrossIndexers` is `false` and indexers `alpha` and `beta` return the same normalized title with sizes within ±1%
- **WHEN** the aggregator merges the results
- **THEN** both items appear in the response
- **AND** their `sourceIndexerName` values are `alpha` and `beta`

#### Scenario: Same-indexer duplicates removed by default
- **GIVEN** `aggregator.dedupAcrossIndexers` is `false` and one indexer returns two items with the same normalized title and sizes within ±1%
- **WHEN** the aggregator merges the results
- **THEN** only one of those items appears in the response

#### Scenario: Cross-indexer deduplication enabled merges with priority winner
- **GIVEN** `aggregator.dedupAcrossIndexers` is `true`, indexer `alpha` has priority 10, and indexer `beta` has priority 20
- **AND** both return the same normalized title with sizes within ±1%
- **WHEN** the aggregator merges the results
- **THEN** only one item appears in the response
- **AND** the retained item has `sourceIndexerName` `alpha`

#### Scenario: Missing size is not a duplicate even when enabled
- **GIVEN** `aggregator.dedupAcrossIndexers` is `true` and two items have the same normalized title but at least one size is missing
- **WHEN** the aggregator merges the results
- **THEN** both items appear in the response

### Requirement: Deterministic result ordering
The merged deduplicated result set SHALL be ordered deterministically by `pubDate` descending, with items whose `pubDate` is missing or unparseable placed after all valid dates. Items with identical valid `pubDate` values MUST be broken by indexer `priority` ascending, then indexer name ascending, then upstream GUID ascending; `priority` MUST NOT reorder items with different `pubDate` values.

#### Scenario: Newer items ordered first
- **GIVEN** merged items have valid pubDates in mixed order
- **WHEN** the aggregator returns results
- **THEN** items appear from newest pubDate to oldest pubDate
- **AND** items without a valid pubDate appear last

#### Scenario: Equal dates use deterministic tie-breakers
- **GIVEN** two items from indexers with equal `pubDate`, priority 10 indexer `alpha`, priority 20 indexer `beta`, and equal priorities with names `aaa` and `bbb`
- **WHEN** the aggregator sorts results
- **THEN** lower priority value comes first and lexicographically smaller indexer name breaks remaining ties
- **AND** repeated identical searches produce the same order

### Requirement: Merged result pagination
After merging, deduplicating, and sorting, the aggregator SHALL apply `offset` and effective `limit` to the merged set, returning slice `[offset, offset + limit)`. The response total MUST be the merged deduplicated count before slicing; it is a lower bound that can vary across pages. An offset beyond the merged set MUST yield zero items while preserving the offset.

#### Scenario: Slice applied to merged set
- **GIVEN** two indexers together yield four unique sorted results and one duplicate
- **WHEN** a client requests `offset=1&limit=2`
- **THEN** the response contains the second and third items of the sorted deduplicated set
- **AND** the response total is 4 and offset is 1

#### Scenario: Offset past merged results yields empty page
- **GIVEN** the merged deduplicated set has two items
- **WHEN** a client requests `offset=5&limit=10`
- **THEN** the response contains zero items
- **AND** the response reports offset 5 and total 2

### Requirement: Host-rejected enclosure drops
Items whose enclosure URL resolves to a host other than the indexer origin or a configured `grabHosts` hostname MUST be dropped. Such drops MUST be logged once per indexer with `droppedItems` and `firstEnclosureHost` and MUST NOT increment `aggregator_indexer_errors_total` or be classified `invalid_response`. Other mapping rejections (such as oversized signed grab URLs) MUST still increment `aggregator_indexer_errors_total{indexer,reason="invalid_response"}`.

#### Scenario: All items on an untrusted host produce one aggregated warning
- **GIVEN** indexer `alpha` has no `grabHosts` and returns two items whose enclosures are on `downloads.example`
- **WHEN** a client performs a search
- **THEN** the result set is empty and the indexer is still recorded as a successful upstream request
- **AND** one warning is logged with `indexer: alpha`, `droppedItems: 2`, and `firstEnclosureHost: downloads.example`
- **AND** no `invalid_response` error metric is incremented for `alpha`
