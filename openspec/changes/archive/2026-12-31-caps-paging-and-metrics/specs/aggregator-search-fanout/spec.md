# aggregator-search-fanout Specification

## MODIFIED Requirements

### Requirement: Widened upstream result window
Each upstream indexer SHALL first be queried with `offset=0` and `limit = min(offset + limit, aggregator.maxResults, indexer.maxUpstreamLimit)` using the effective client offset/limit, with `maxUpstreamLimit` defaulting to `aggregator.maxResults`. Extra pages follow "Upstream paging depth and budget". When offset is at or beyond `maxResults`, no indexer is queried and an empty result is returned.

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

### Requirement: Merged result pagination
After merge, dedupe, and sort, the aggregator SHALL slice `[offset, offset + limit)`. The response total MUST equal `mergedUniqueCount + remainingUpstream`, where `remainingUpstream = Σ max(0, upstreamTotal_i − fetched_i)` over indexers reporting upstream total and `fetched_i` counts raw parsed rows. Fully fetched results yield the merged unique count; cut-short totals are upper-bound estimates and MAY exceed `maxResults`.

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

#### Scenario: Partial paging total includes remaining upstream rows
- **GIVEN** indexer `alpha` reports upstream total 200 but paging stops after fetching 100 raw rows, and indexer `beta` reports total 40 fully fetched with 40 raw rows, with 140 unique merged items
- **WHEN** the aggregator responds
- **THEN** `total` is 240 (140 merged unique + 100 remaining from `alpha` + 0 from `beta`)

#### Scenario: Fully fetched multiple pages use merged unique count as total
- **GIVEN** an indexer has 150 upstream results across two fetched pages of 100 and 50 rows and no other indexer returns items
- **WHEN** the aggregator responds with `limit=1000`
- **THEN** the response contains 150 items and `total="150"`

## ADDED Requirements

### Requirement: Upstream paging depth and budget
The aggregator SHALL fetch up to `aggregator.maxUpstreamPages` pages per enabled indexer per search, sequentially per indexer and in parallel across indexers, bounded by shared `aggregator.pagingBudgetMs` and per-indexer timeout. A next page requires a full previous page, upstream total (if reported) > `offset + limit`, merged unique count below the client window, and pages remaining. Outcomes expose `fetchedPages`, `upstreamTotal`, `partial`; each page counts as a request.

#### Scenario: Full first page with remaining total fetches page 2
- **GIVEN** indexer `alpha` has `maxUpstreamLimit: 100`, page 1 returns 100 items with upstream total 200, and the client requests `limit=1000`
- **WHEN** the search runs with default `maxUpstreamPages: 2`
- **THEN** `alpha` is queried a second time with `offset=100&limit=100`
- **AND** the merged response contains items from both pages, the outcome has `fetchedPages: 2` and `upstreamTotal: 200`, `partial` is absent, and `total` is 200

#### Scenario: Short first page stops paging
- **GIVEN** page 1 returns 50 raw items for a request limit of 100 even though upstream total is 200
- **WHEN** the search runs
- **THEN** no second page is requested
- **AND** page 1 items are returned and `total` includes the 150 unfetched upstream rows

#### Scenario: Upstream total reached stops paging
- **GIVEN** page 1 returns a full 100 items and upstream total is 100
- **WHEN** the search runs
- **THEN** no second page is requested
- **AND** `partial` is absent and `total` is 100

#### Scenario: maxUpstreamPages cap stops paging
- **GIVEN** `aggregator.maxUpstreamPages` is 1, page 1 returns a full 100 items, and upstream total is 200
- **WHEN** the search runs
- **THEN** no second page is requested
- **AND** the outcome has `fetchedPages: 1`, `upstreamTotal: 200`, and `partial: true`
- **AND** `total` is 200 (100 merged unique + 100 remaining)

#### Scenario: Paging budget exhaustion stops extra pages
- **GIVEN** `aggregator.pagingBudgetMs` is 20 and page 1 takes longer than 20 ms while returning a full page with upstream total 200
- **WHEN** the search runs
- **THEN** no second upstream request is made
- **AND** page 1 items are returned and the outcome is `status: "success"` with `partial: true`

#### Scenario: Later-page error keeps earlier pages and marks partial
- **GIVEN** page 1 returns 100 items with upstream total 200 and page 2 returns HTTP 503
- **WHEN** the search runs
- **THEN** the response still contains the 100 items from page 1
- **AND** the indexer outcome is `status: "success"` with `fetchedPages: 1`, `upstreamTotal: 200`, and `partial: true`
- **AND** the page 2 failure is counted in request/error metrics and `total` includes the 100 unfetched rows

#### Scenario: Paging stops once page 1 fills the requested window
- **GIVEN** two indexers each return a full page of 100 unique items with upstream total 200 and the client requests `limit=100`
- **WHEN** the search runs
- **THEN** neither indexer receives a second-page request
- **AND** the response returns 100 items from the merged page-1 set

#### Scenario: Page fetches count as requests in metrics
- **GIVEN** page 1 succeeds and page 2 succeeds for indexer `alpha`
- **WHEN** `/metrics` is scraped
- **THEN** `aggregator_indexer_requests_total{indexer="alpha",status="success"}` has increased by 2
- **AND** `aggregator_search_results_total{indexer="alpha"}` counts the parsed items from both pages
