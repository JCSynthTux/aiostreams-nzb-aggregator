# http-server-and-operations Specification

## MODIFIED Requirements

### Requirement: Log secret redaction
Logs MUST NOT contain API keys, `grabSecret`, upstream keys, cookies, proxy credentials, or URLs with query strings. Logged paths MUST retain only `t`, `limit`, and `offset`; auth headers MUST NOT be logged. Search and grab failure warnings MUST include `indexer`, `reason`, `status`, `contentType`, `bodyBytes`, `elapsedMs`, and a sanitized `detail`; Newznab `<error>` roots MUST also include `upstreamCode` and `upstreamDescription`.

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
