# http-server-and-operations Specification

## MODIFIED Requirements

### Requirement: Log secret redaction
Request logs and error logs MUST NOT contain API keys, `grabSecret`, upstream indexer keys, or proxy credentials. Logged paths MUST retain only query parameters `t`, `limit`, and `offset`, dropping all others. Authentication headers such as `X-Api-Key` MUST NOT be logged. Upstream failures MUST log indexer name and classification without full URLs. Invalid upstream response warnings MUST include response diagnostics and parser/Newznab error details as described in the scenarios.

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
- **THEN** the warning includes `status` 200, `contentType`, `bodyBytes`, `elapsedMs`, and a `detail` with `code` `200` and `description` `Missing parameter`
- **AND** no log line contains the upstream URL query string, `apikey`, cookies, or proxy credentials

#### Scenario: Malformed upstream XML warning includes parser detail
- **GIVEN** an upstream indexer returns HTTP 200 with malformed XML
- **WHEN** the aggregator logs the invalid response
- **THEN** the warning includes `status`, `contentType`, `bodyBytes`, `elapsedMs`, and a `detail` with a parser `code` and `description`
