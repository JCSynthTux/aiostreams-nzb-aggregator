# easynews-provider Specification

## Purpose

Defines the optional EasyNews upstream source: how it is selected and opted into, how its credentials are resolved, how EasyNews result rows are mapped into search results, how multi-page and season/episode-aware retrieval works, how NZBs are retrieved at grab time, how per-account requests are paced, and how failures are isolated.

## Requirements

### Requirement: EasyNews source availability and opt-in
The aggregator SHALL support EasyNews as an upstream source, selectable per indexer with `provider: easynews`. The source SHALL be opt-in: the aggregator MUST NOT contact EasyNews unless an enabled indexer declares `provider: easynews` and resolves its own credentials. No EasyNews credential SHALL be bundled, defaulted, or shared between indexers.

#### Scenario: EasyNews is not contacted without a configured source
- **GIVEN** a configuration with only `newznab` indexers
- **WHEN** a client performs a search
- **THEN** no request is sent to the EasyNews service

#### Scenario: Disabled EasyNews indexer is not contacted
- **GIVEN** an indexer with `provider: easynews` and `enabled: false`
- **WHEN** a client performs a search
- **THEN** no request is sent to the EasyNews service for that indexer

#### Scenario: Each EasyNews indexer uses its own credentials
- **GIVEN** two enabled `provider: easynews` indexers with different resolved credentials
- **WHEN** a client performs a search
- **THEN** each indexer's requests carry only that indexer's own credentials

### Requirement: EasyNews search request
The aggregator SHALL query the EasyNews search endpoint over HTTPS with HTTP Basic authentication using the resolved credentials, and SHALL request the configured page size from the requested page number. The aggregator MUST NOT send EasyNews credentials to any host other than the EasyNews service.

#### Scenario: Basic authentication is used for EasyNews requests
- **GIVEN** an enabled `provider: easynews` indexer with resolved credentials
- **WHEN** a client performs a search
- **THEN** the upstream request carries HTTP Basic authentication with those credentials

#### Scenario: Credentials are not sent to another host
- **GIVEN** an enabled `provider: easynews` indexer
- **WHEN** the provider performs an upstream request
- **THEN** the Basic authentication header is sent only to the EasyNews service host

### Requirement: EasyNews result mapping
The aggregator SHALL map each EasyNews row onto a search result item: the title is the row's filename and extension — the release's actual file name — or its release subject when it carries no filename; the identifier is the row's identifier; the publication date is the row's published timestamp. The aggregator SHALL drop, not fail the search on, rows whose identifier or extension cannot be parsed, whose download signature is missing, and rows without a usable title, and MUST count them.

#### Scenario: Valid row mapped to a search result item
- **GIVEN** the EasyNews service returns a row with a subject, an identifier, an extension, and a timestamp
- **WHEN** the aggregator maps the response
- **THEN** one search result item is produced with that title, identifier, and publication date
- **AND** the item participates in the normal merge, deduplication, and ordering rules

#### Scenario: Unparsable row is dropped without failing the search
- **GIVEN** the EasyNews service returns one valid row and one row whose identifier or extension cannot be parsed
- **WHEN** the aggregator maps the response
- **THEN** only the valid row becomes a search result item
- **AND** the indexer is still treated as a successful upstream request
- **AND** the dropped row count increases by 1

#### Scenario: Item title uses the posting filename
- **GIVEN** an EasyNews row whose release subject is an opaque identifier and whose filename is a release name
- **WHEN** the aggregator maps the response
- **THEN** the item title is that filename with its extension
- **AND** the item title does not contain the opaque subject

#### Scenario: Release subject is used when the row carries no filename
- **GIVEN** an EasyNews row with no filename of its own
- **WHEN** the aggregator maps the response
- **THEN** the item title is the row's release subject

#### Scenario: Release markers in the filename are visible in the item title
- **GIVEN** an EasyNews row whose filename contains `German.DL` and whose release subject is an opaque identifier
- **WHEN** the aggregator maps the response
- **THEN** the item title contains `German` and `DL`

### Requirement: EasyNews multi-page retrieval
The aggregator SHALL retrieve up to the smaller of the configured `maxPages` and `aggregator.maxUpstreamPages` for one search and SHALL stop when the requested result window is filled, the page budget is reached, or the EasyNews service reports no further results. Every EasyNews upstream request MUST count as one upstream request in the request and error metrics. The achievable depth contributed to the advertised capabilities maximum is its `pageSize` times that page count.

#### Scenario: Second page fetched while the result window is not full
- **GIVEN** a configured page budget of two pages and a client request whose window is not filled by the first page
- **WHEN** the aggregator searches
- **THEN** a second EasyNews page is requested
- **AND** the upstream request count increases by two

#### Scenario: Page budget stops further retrieval
- **GIVEN** a configured page budget of one page
- **WHEN** the aggregator searches and the first page does not fill the result window
- **THEN** no second EasyNews page is requested
- **AND** the outcome reports the request as partial

### Requirement: EasyNews season and episode matching
For a television search the aggregator SHALL construct EasyNews queries for the requested season and episode — the `SxxEyy` form, compact `1x02` form, and absolute episode numbering — and SHALL accept a returned row only when its item title — filename with extension, or the release subject when none — matches the requested season and episode. The episode forms MUST be joined by an alternation operator the EasyNews search interprets; otherwise results collapse and yield no episode-matching rows.

#### Scenario: Season and episode are part of the query
- **GIVEN** a client searches for a series with a season and an episode
- **WHEN** the aggregator queries the EasyNews service
- **THEN** the query includes the requested season and episode in the supported forms

#### Scenario: Row for a different episode is rejected
- **GIVEN** a client searches for season one episode two and the EasyNews service returns a row for season one episode three
- **WHEN** the aggregator maps the response
- **THEN** that row does not become a search result item

#### Scenario: Absolute episode numbering matches the requested episode
- **GIVEN** a client searches for a series episode and the EasyNews service returns a row numbered with absolute episode numbering
- **WHEN** the aggregator maps the response
- **THEN** that row becomes a search result item when its episode matches the requested one

#### Scenario: Episode is matched against the posting filename
- **GIVEN** an EasyNews row whose filename contains `S02E02` and whose release subject is an opaque identifier
- **WHEN** the aggregator matches the row against a requested season and episode
- **THEN** the row matches

#### Scenario: Row for a different episode is rejected on its filename
- **GIVEN** a client searches for season two episode two and an EasyNews row's filename contains `S02E03`
- **WHEN** the aggregator maps the response
- **THEN** that row does not become a search result item

#### Scenario: Episode-scoped search returns episode-matching rows
- **GIVEN** a client searches for a series with a season and an episode
- **WHEN** the aggregator queries the EasyNews service
- **THEN** the response contains rows matching the requested season and episode
- **AND** the response is not collapsed to a single unrelated row

#### Scenario: Episode forms are joined with an alternation the service interprets
- **GIVEN** a client searches for a series with a season and an episode
- **WHEN** the aggregator builds the EasyNews query
- **THEN** the enumerated episode forms are joined by the service's alternation operator rather than by the word `OR`

### Requirement: EasyNews NZB retrieval
When a client requests a grab link for an EasyNews item, the aggregator SHALL obtain the NZB from the EasyNews service using the download reference captured for that item and SHALL stream the NZB bytes to the client. The NZB MUST contain standard message-id segments so the client can retrieve postings over its own Usenet connection. The client MUST NOT need EasyNews credentials.

#### Scenario: NZB is retrieved and streamed to the client
- **GIVEN** a valid unexpired grab link for an EasyNews item
- **WHEN** the client requests the grab link
- **THEN** the response has HTTP status 200 and `Content-Type` `application/x-nzb`
- **AND** the body is the NZB document returned by the EasyNews service
- **AND** the NZB contains standard message-id segments

#### Scenario: Stale download reference is refreshed once before failing
- **GIVEN** the EasyNews service rejects a download reference as stale
- **WHEN** the client requests the grab link
- **THEN** the provider refreshes the download reference once and retries
- **AND** a second failure returns HTTP 500 with Newznab XML error code 900

### Requirement: EasyNews account concurrency limit
The aggregator SHALL limit the number of concurrent EasyNews requests made with one account to the configured maximum, defaulting to one, and the limit MUST apply to every EasyNews request including NZB retrieval. Requests beyond the limit MUST wait for a slot rather than exceed it, and a request that cannot obtain a slot within the indexer timeout MUST fail as that indexer's failure without affecting other indexers.

#### Scenario: Concurrent EasyNews requests never exceed the configured maximum
- **GIVEN** a configured concurrency maximum of one
- **WHEN** several EasyNews requests are issued at the same time
- **THEN** at most one request is in flight against the EasyNews service for that account at any moment

#### Scenario: Waiting for a slot does not affect other indexers
- **GIVEN** an EasyNews indexer whose requests are waiting for a concurrency slot
- **WHEN** a client performs a search that also queries other indexers
- **THEN** the other indexers' results are returned without waiting for the EasyNews slot

### Requirement: EasyNews failure isolation and circuit breaker
An EasyNews failure MUST NOT fail the overall search; the affected indexer MUST be omitted and the failure MUST be recorded under the same isolation and metric rules as any other upstream failure. After `maxConsecutiveFailures` consecutive EasyNews authentication or allowance failures, the aggregator MUST stop querying the EasyNews service for that indexer for the lifetime of the process and MUST record that state in logs and metrics.

#### Scenario: Failing EasyNews indexer is omitted from the search
- **GIVEN** an EasyNews indexer whose request fails and another indexer that returns two valid items
- **WHEN** a client performs a search
- **THEN** the response is HTTP 200 containing only the two items from the healthy indexer
- **AND** the EasyNews failure is recorded in logs and metrics

#### Scenario: Repeated authentication failures stop further EasyNews requests
- **GIVEN** an EasyNews indexer whose authentication has failed the configured number of times
- **WHEN** a client performs another search
- **THEN** no further request is sent to the EasyNews service for that indexer
- **AND** the stopped state is visible in logs and metrics
