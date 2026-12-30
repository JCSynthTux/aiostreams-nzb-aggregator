# http-server-and-operations Specification

## MODIFIED Requirements

### Requirement: Structured JSON request logging
The aggregator SHALL write structured JSON log lines to stdout, one JSON object per line. Every HTTP request MUST produce a log line containing at least `ts`, `level`, `msg`, `method`, `path`, `status`, and `duration_ms`. `/api` requests MUST add search identity, counts, and per-indexer outcomes as specified in the scenarios below. Log output MUST remain valid JSON lines at all configured log levels.

#### Scenario: Request log contains required fields
- **GIVEN** a running service logging at `info`
- **WHEN** a client sends a request to a known route
- **THEN** stdout receives at least one parseable JSON object for that request
- **AND** the object contains `ts`, `level`, `msg`, `method`, `path`, `status`, and `duration_ms`
- **AND** `status` and `duration_ms` reflect the response

#### Scenario: Error responses are logged as JSON
- **GIVEN** a client sends an unauthenticated request that returns HTTP 401
- **WHEN** the request completes
- **THEN** the request log line is valid JSON with `status` 401 and a numeric `duration_ms`

#### Scenario: Search request log contains identity, counts, and per-indexer outcomes
- **GIVEN** a running service with one indexer returning items and another failing
- **WHEN** a client sends `GET /api?t=tvsearch&tvdbid=75299&imdbid=tt0141842&tmdbid=1398&season=2&ep=9&year=1999&cat=5000&q=matrix&apikey=...`
- **THEN** the request log contains `tvdbid` `75299`, `imdbid` `tt0141842`, `tmdbid` `1398`, `season` `2`, `ep` `9`, `year` `1999`, `cat` `5000`, `qHash` equal to the first 12 hex characters of SHA-256 of `matrix`, `items`, `total`, and an `indexers` object with per-indexer `status` and either `items` or a failure `reason`

#### Scenario: Failure outcome represented per indexer
- **GIVEN** an enabled indexer times out or returns HTTP 503 during a search
- **WHEN** the search response is logged
- **THEN** `indexers.<name>` has `status` `error` and `reason` `timeout` or `http_status` respectively

#### Scenario: Grab request log identifies resolved indexer
- **GIVEN** a signed grab token for indexer `alpha`
- **WHEN** a client sends `GET /api?t=get&guid=...&apikey=...`
- **THEN** the request log contains `indexer` `alpha`
- **AND** the log contains neither the `guid` token nor any API key

#### Scenario: Caps request log has no search fields
- **GIVEN** a running service
- **WHEN** a client sends `GET /api?t=caps&apikey=...`
- **THEN** the request log contains none of `tvdbid`, `imdbid`, `tmdbid`, `season`, `ep`, `year`, `cat`, `qHash`, `q`, `items`, `total`, `indexer`, or `indexers`

### Requirement: Log secret redaction
Logs MUST NOT contain API keys, `grabSecret`, upstream keys, cookies, proxy credentials, or URLs with query strings. Logged paths MUST retain only `t`, `limit`, and `offset`; auth headers MUST NOT be logged. `q` titles MUST be logged only when `logging.logTitles` is `true`; otherwise only `qHash` is logged. Upstream and grab failure warnings MUST include the diagnostic fields specified in the scenarios below.

#### Scenario: Query API key omitted from logged path
- **GIVEN** a client sends `GET /api?t=caps&apikey=super-secret-client-key`
- **WHEN** the request is logged
- **THEN** the `path` field contains `t=caps`
- **AND** the `path` field does not contain `apikey` at all
- **AND** no log line contains `super-secret-client-key`

#### Scenario: Allowlisted query parameters retained and others dropped
- **GIVEN** a client sends `GET /api?t=movie&q=matrix&limit=25&offset=5&guid=secret-token&custom=secret-value`
- **WHEN** the request is logged
- **THEN** the `path` field retains `t`, `limit=25`, and `offset=5`
- **AND** the `path` field omits `guid`, `q`, and `custom` parameters

#### Scenario: Search identity fields keep secrets and raw titles out by default
- **GIVEN** `logging.logTitles` is `false`
- **WHEN** a client authenticates with `X-Api-Key: header-secret-key` and sends `GET /api?t=tvsearch&tvdbid=75299&season=2&ep=9&q=Sopranos&guid=secret-token&apikey=super-secret-client-key`
- **THEN** no log line contains `super-secret-client-key`, `header-secret-key`, `secret-token`, or `Sopranos`
- **AND** the request log contains `qHash` for `Sopranos` and `tvdbid` `75299`

#### Scenario: Raw title logged only when logTitles enabled
- **GIVEN** `logging.logTitles` is `true`
- **WHEN** a client sends `GET /api?t=search&q=The%20Sopranos&apikey=super-secret-client-key`
- **THEN** the request log `q` field equals `The Sopranos`
- **AND** `qHash` equals the first 12 hex characters of SHA-256 of `The Sopranos`
- **AND** no log line contains `super-secret-client-key` or `X-Api-Key`

#### Scenario: Header API key and upstream secrets omitted
- **GIVEN** a client authenticates with `X-Api-Key: header-secret-key` and an upstream indexer fails with a URL containing `apikey=upstream-secret-key`
- **WHEN** the request and failure are logged
- **THEN** no log line contains `header-secret-key` or `upstream-secret-key`
- **AND** the failure log identifies the indexer name and failure reason

#### Scenario: Invalid upstream response warning includes diagnostics
- **GIVEN** an upstream indexer returns HTTP 200 with a Newznab `<error code="200" description="Missing parameter"/>` body
- **WHEN** the aggregator logs the invalid response
- **THEN** the warning includes `status` 200, `contentType`, `bodyBytes`, `elapsedMs`, a `detail` string containing the code and description, `upstreamCode` `200`, and `upstreamDescription` `Missing parameter`
- **AND** no log line contains the upstream URL query string, `apikey`, cookies, or proxy credentials

#### Scenario: Newznab auth or quota error logs upstream rejected request
- **GIVEN** an upstream indexer returns HTTP 200 with `<error code="100" description="Incorrect user credentials"/>` or `<error code="102" description="Insufficient privileges"/>`
- **WHEN** the aggregator logs the failure
- **THEN** the warning message is `upstream rejected request`
- **AND** it includes `reason` `invalid_response`, `upstreamCode`, and `upstreamDescription`

#### Scenario: Malformed upstream XML warning includes parser detail
- **GIVEN** an upstream indexer returns HTTP 200 with malformed XML or an HTML page containing an `apikey` value and a URL with a query string
- **WHEN** the aggregator logs the invalid response
- **THEN** the warning includes `status`, `contentType`, `bodyBytes`, `elapsedMs`, and a `detail` string with the parser message and at most the first 120 characters of the sanitized body
- **AND** the `detail` contains no API keys, tokens, URL query strings, cookies, or proxy credentials

#### Scenario: Grab failure warning includes diagnostics and sanitized detail
- **GIVEN** an upstream NZB fetch fails with HTTP 503 or a network error
- **WHEN** the aggregator logs the grab failure
- **THEN** the warning includes `indexer`, `reason`, `status`, `contentType`, `bodyBytes`, `elapsedMs`, and a sanitized `detail`
- **AND** no log line contains the upstream key or a URL with a query string
