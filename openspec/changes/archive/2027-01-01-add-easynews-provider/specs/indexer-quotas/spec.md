# indexer-quotas Specification

## MODIFIED Requirements

### Requirement: Dispatch-time reservation
Before an upstream request the aggregator SHALL reserve one quota unit (one `api` per search page, one `nzb` per grab), and a provider that issues more than one upstream request for a logical page or grab reserves a unit for each of them. Denied reservations MUST skip the upstream call and its request metrics, yielding `skipped`/`quota_api` on page 1 or `partial`/`quota_api` on later pages; denied grabs return HTTP 200 Newznab error code 900.

#### Scenario: Exhausted API quota skips the indexer without an upstream call
- **GIVEN** enabled indexer `alpha` has `api.limit: 3` and three search page reservations have been used in the current window
- **WHEN** a client sends another search
- **THEN** the outcome for `alpha` has `status: "skipped"`, `reason: "quota_api"`, and `quota: {unit: "api", used: 3, limit: 3}`
- **AND** no upstream request is made for `alpha` and its `aggregator_indexer_requests_total` counter does not increase

#### Scenario: Paging page denied produces a partial outcome
- **GIVEN** indexer `alpha` has `api.limit: 1`, returns a full first page, and more rows remain
- **WHEN** the search attempts page 2 and the reservation is denied
- **THEN** the first page's items are kept and the outcome for `alpha` has `status: "partial"`, `reason: "quota_api"`, `partial: true`, and `fetchedPages: 1`
- **AND** only one upstream request is made for `alpha`

#### Scenario: Grab denied returns HTTP 200 Newznab XML error
- **GIVEN** indexer `alpha` has an exhausted `nzb` quota whose next reset is `2027-01-01T00:00:00+02:00` in `Africa/Johannesburg`
- **WHEN** a client requests a signed grab link for `alpha`
- **THEN** the response has HTTP status 200 with `Content-Type` `application/xml`
- **AND** the body is a Newznab `<error code="900" description="Indexer quota exceeded (nzb); resets at 2027-01-01T00:00:00+02:00"/>` document
- **AND** no upstream grab request is made

#### Scenario: Provider refresh request reserves an API unit
- **GIVEN** an indexer whose provider issues an upstream refresh request while serving a grab
- **WHEN** that refresh request is made
- **THEN** an `api` quota unit is reserved for it

### Requirement: In-band exhaustion signal
Upstream Newznab quota errors (`code` 429 or limit wording in the description) and HTTP 429 SHALL mark the relevant unit exhausted and classify the outcome reason as `quota_exhausted` instead of `invalid_response` or `http_status`. Search targets `api`; grabs target `nzb` when the description mentions `nzb`/`download`, otherwise `api`. A provider that does not emit Newznab error documents SHALL signal exhaustion through a signal documented for that provider.

#### Scenario: Search Newznab request-limit error marks API quota exhausted
- **GIVEN** indexer `alpha` has an `api` quota with `limit: 10` and returns HTTP 200 with `<error code="500" description="Request limit reached"/>`
- **WHEN** the client searches
- **THEN** the outcome for `alpha` has `status: "error"` and `reason: "quota_exhausted"`
- **AND** `aggregator_indexer_errors_total{indexer="alpha",reason="quota_exhausted"}` increments by 1 and `invalid_response` does not
- **AND** the quota used becomes 10 and the next search skips `alpha` with `quota_api`

#### Scenario: Grab download-limit error marks NZB quota exhausted
- **GIVEN** indexer `alpha` returns HTTP 200 with `<error code="500" description="NZB download limit reached"/>` for a grab
- **WHEN** the grab is processed
- **THEN** the response is HTTP 200 with Newznab XML error code 900 describing `(nzb)` and the reset time
- **AND** the `nzb` quota is marked exhausted and the `api` quota is unchanged

#### Scenario: Upstream HTTP 429 is treated as quota exhaustion
- **GIVEN** indexer `alpha` returns HTTP 429 to a search or grab
- **WHEN** the failure is classified
- **THEN** the relevant quota unit is marked exhausted and the outcome reason is `quota_exhausted`

#### Scenario: Provider-specific exhaustion signal marks API quota exhausted
- **GIVEN** an `easynews` provider returns HTTP 200 with an empty response body
- **WHEN** the client performs a search
- **THEN** the outcome for that indexer has `reason: "quota_exhausted"`
- **AND** `aggregator_indexer_errors_total` with `reason="quota_exhausted"` increments by 1
- **AND** the next search skips that indexer with `quota_api`
