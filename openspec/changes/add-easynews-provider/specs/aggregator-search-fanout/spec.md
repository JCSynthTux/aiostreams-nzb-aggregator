# aggregator-search-fanout Specification

## MODIFIED Requirements

### Requirement: Parallel fan-out to enabled indexers
For every accepted search, the aggregator SHALL query all enabled indexers concurrently and SHALL NOT query disabled indexers. Each indexer SHALL be queried through the provider it selects. A `newznab` provider MUST use the indexer's configured base URL and `apiPath` (default `/api`) with the caller's search parameters mapped for that indexer; another provider MAY define its own request construction and parsing.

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

#### Scenario: Provider selects the upstream interaction
- **GIVEN** indexer `alpha` uses the `newznab` provider and indexer `beta` uses the `easynews` provider
- **WHEN** a client performs a search
- **THEN** `alpha` is queried at its configured base URL plus `apiPath` and `beta` is queried through the EasyNews provider
- **AND** both contribute to one merged result set

### Requirement: Widened upstream result window
A `newznab` provider SHALL be queried with `offset=0` and `limit = min(offset + limit, aggregator.maxResults, indexer.maxUpstreamLimit)` using the effective client offset/limit, with `maxUpstreamLimit` defaulting to `aggregator.maxResults`. Extra pages follow "Upstream paging depth and budget". When offset is at or beyond `maxResults`, no indexer is queried and an empty result is returned.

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

### Requirement: Per-indexer category remap and strip
An indexer with `catMode: strip` MUST NOT receive a `cat` parameter. Otherwise, when an indexer has `catMap`, each comma-separated code in the effective `cat` MUST be replaced by its mapped upstream code when a mapping exists and left unchanged when none exists. `catMode: strip` takes precedence over `cat` and `catMap`; without `catMap` the effective `cat` passes through unchanged. The `catMap` remap behaviour is retained. A provider without category support MUST NOT receive a `cat` parameter.

#### Scenario: Category code remapped
- **GIVEN** indexer `alpha` has `catMap` mapping `2000` to `2040` and indexer `beta` has no mapping
- **WHEN** a client searches with `cat=2000,5000`
- **THEN** `alpha` is queried with `cat=2040,5000`
- **AND** `beta` is queried with `cat=2000,5000`

#### Scenario: Category parameter stripped
- **GIVEN** indexer `alpha` has `catMode: strip` and `catMap` mapping `2000` to `2040`
- **WHEN** a client searches with `cat=2000`
- **THEN** the upstream request to `alpha` does not contain a `cat` parameter

#### Scenario: Provider without category support receives no cat
- **GIVEN** an indexer whose provider does not support categories
- **WHEN** a client performs a search with `cat=2000`
- **THEN** the upstream request for that indexer contains no `cat` parameter

### Requirement: Default category when client omits cat
When the client omits `cat`, the effective `cat` for a `newznab` indexer without `catMode: strip` MUST be the default movie/TV category list advertised by `t=caps`, not omitted passthrough. A provider that does not support categories MUST NOT receive a `cat` parameter.

#### Scenario: Default movie and TV categories sent when client omits cat
- **GIVEN** indexer `alpha` does not have `catMode: strip`
- **WHEN** a client performs a search without a `cat` parameter
- **THEN** the upstream request to `alpha` contains `cat` equal to the same default movie/TV category list advertised by `t=caps`

#### Scenario: Strip mode omits default categories too
- **GIVEN** indexer `alpha` has `catMode: strip`
- **WHEN** a client performs a search without a `cat` parameter
- **THEN** the upstream request to `alpha` does not contain a `cat` parameter

### Requirement: Upstream paging depth and budget
A `newznab` provider SHALL fetch up to `aggregator.maxUpstreamPages` pages per enabled indexer per search, sequentially per indexer and in parallel across indexers, bounded by shared `aggregator.pagingBudgetMs` and per-indexer timeout. A next page requires a full previous page, upstream total (if reported) > `offset + limit`, merged unique count below the client window, and pages remaining. Outcomes expose `fetchedPages`, `upstreamTotal`, `partial`; each page counts as a request.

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

## ADDED Requirements

### Requirement: Provider paging bounds and request accounting
A provider that manages its own paging SHALL respect `aggregator.maxUpstreamPages` and `aggregator.pagingBudgetMs` as upper bounds on the upstream requests it makes for one search, SHALL satisfy the same result window through its own paging and report the same outcome fields, and every upstream request it issues MUST count as one request in the request and error metrics.

#### Scenario: Provider without offset paging satisfies the same window
- **GIVEN** a provider that pages by page number rather than by offset
- **WHEN** a client requests a search with `offset=0&limit=10`
- **THEN** the merged response contains at most the requested window
- **AND** the outcome reports `upstreamTotal` and `fetchedPages`

#### Scenario: Provider-owned paging respects the shared budget
- **GIVEN** a provider that issues two upstream requests to fill one page and a paging budget of 20 ms
- **WHEN** a client performs a search
- **THEN** no third upstream request is made for that indexer
- **AND** the outcome reports `fetchedPages: 1`

#### Scenario: Provider upstream requests are counted
- **GIVEN** a provider that issues two upstream requests for one logical page
- **WHEN** the client performs a search
- **THEN** `aggregator_indexer_requests_total` for that indexer increases by 2

#### Scenario: Provider stops at the page budget
- **GIVEN** a paging budget of 20 ms and a provider that would need a third upstream request
- **WHEN** the client performs a search
- **THEN** no third upstream request is made for that indexer
- **AND** the outcome is marked partial
