# http-server-and-operations Specification

## Purpose

Defines the aggregator's HTTP surface and operational behaviour: routing, public base URL resolution, health and readiness, structured logging with redaction, graceful shutdown, stateless deployment, port handling, and container runtime expectations.

## Requirements

### Requirement: HTTP route table and method handling
The server SHALL serve `GET /api` (dispatching Newznab `t=caps`, search types, and `t=get`), `GET /metrics`, `GET /healthz`, and `GET /readyz`. Requests to unknown paths MUST return HTTP 404, and requests using an unsupported method on a known route MUST return HTTP 405 with an `Allow: GET` header. No other routes or admin endpoints are exposed.

#### Scenario: Known routes respond
- **WHEN** a client sends a supported `GET` request to `/api`, `/healthz`, `/readyz`, or `/metrics`
- **THEN** the request is handled by the corresponding route rather than returning 404 or 405

#### Scenario: Unknown path returns 404
- **WHEN** a client sends `GET /admin`
- **THEN** the response has HTTP status 404

#### Scenario: Unsupported method returns 405
- **WHEN** a client sends `POST /healthz`
- **THEN** the response has HTTP status 405
- **AND** the response includes the `Allow: GET` header

### Requirement: Health and readiness endpoints
`GET /healthz` SHALL return HTTP 200 without authentication whenever the process is alive. `GET /readyz` SHALL return HTTP 200 without authentication only after configuration and secrets have loaded successfully and the server is accepting requests, and MUST return HTTP 503 while the service is draining during shutdown. Neither endpoint may expose secrets or upstream details.

#### Scenario: Health and readiness unauthenticated
- **GIVEN** a running service with valid configuration
- **WHEN** a client requests `GET /healthz` and `GET /readyz` without an API key
- **THEN** both respond with HTTP 200
- **AND** neither response requires or mentions API credentials

#### Scenario: Readiness fails during shutdown drain
- **GIVEN** the service has received a shutdown signal and is draining in-flight work
- **WHEN** a client requests `GET /readyz`
- **THEN** the response has HTTP status 503

### Requirement: Public base URL resolution
Enclosure URLs SHALL use `server.publicBaseUrl`, normalized by removing redundant trailing slashes, when configured. When unset, the aggregator MUST derive the origin from the inbound request's scheme and validated `Host` header. The aggregator MUST ignore `X-Forwarded-Proto` and `X-Forwarded-Host` headers for this purpose.

#### Scenario: Configured public base URL wins
- **GIVEN** `server.publicBaseUrl` is `https://nzb.example.com/`
- **WHEN** a client searches using `Host: internal:8080`
- **THEN** enclosure URLs begin with `https://nzb.example.com/api?t=get&`

#### Scenario: Host fallback when public base URL unset
- **GIVEN** `server.publicBaseUrl` is unset
- **WHEN** a client sends `GET /api?t=movie&q=matrix` with `Host: nzb.local:8080` over HTTP
- **THEN** enclosure URLs begin with `http://nzb.local:8080/api?t=get&`

#### Scenario: Forwarded headers ignored
- **GIVEN** `server.publicBaseUrl` is unset and a request includes `X-Forwarded-Host: spoof.example` and `X-Forwarded-Proto: https`
- **WHEN** enclosure URLs are generated for that request
- **THEN** the enclosure URLs use the request's direct scheme and `Host`
- **AND** the enclosure URLs do not contain `spoof.example`

### Requirement: Host header validation and public base URL warning
When `server.publicBaseUrl` is unset, the aggregator MUST validate the `Host` header against a `hostname[:port]` shape (no scheme, path, userinfo, whitespace, or control characters) before using it in the fallback origin. A malformed or missing `Host` MUST cause `/api` requests to fail with HTTP 400 Newznab error code 200 instead of being embedded in enclosure URLs. A startup warning MUST be logged when `server.publicBaseUrl` is unset.

#### Scenario: Malformed Host rejected for fallback origin
- **GIVEN** `server.publicBaseUrl` is unset
- **WHEN** a client sends `GET /api?t=movie&q=matrix` with a malformed `Host` header such as `evil.example/path`
- **THEN** the response has HTTP status 400 with Newznab XML error code 200
- **AND** no enclosure URL is generated from the malformed value

#### Scenario: Startup warns when public base URL unset
- **GIVEN** configuration omits `server.publicBaseUrl`
- **WHEN** the service starts
- **THEN** a startup warning log line states that `publicBaseUrl` is unset and enclosure URLs will use the request `Host`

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

### Requirement: Log level filtering
The aggregator SHALL resolve the log level from `logging.level` in the config file (default `info`), and the `LOG_LEVEL` environment variable, when set and non-empty, MUST override it. Accepted values are `debug`, `info`, `warn`, and `error`. Log lines below the configured severity MUST be suppressed. Invalid values in either source MUST fail startup with a clear error.

#### Scenario: Warn level suppresses info request logs
- **GIVEN** the service starts with `LOG_LEVEL=warn`
- **WHEN** a client sends a successful request that would log at `info`
- **THEN** no `info`-level request log line is emitted
- **AND** warning or error events are still emitted as JSON

#### Scenario: Config log level suppresses info request logs
- **GIVEN** the service starts with `logging.level: warn` and `LOG_LEVEL` unset
- **WHEN** a client sends a successful request that would log at `info`
- **THEN** no `info`-level request log line is emitted
- **AND** warning or error events are still emitted as JSON

#### Scenario: Environment overrides config log level
- **GIVEN** `logging.level: debug` and `LOG_LEVEL=error`
- **WHEN** configuration is loaded
- **THEN** the resolved log level is `error`

#### Scenario: Invalid config log level aborts startup
- **GIVEN** `logging.level: verbose` in the config file
- **WHEN** the service starts
- **THEN** startup fails with a non-zero exit code and an error naming `logging.level`

#### Scenario: Invalid log level aborts startup
- **GIVEN** `LOG_LEVEL=verbose` in the environment
- **WHEN** the service starts
- **THEN** startup fails with a non-zero exit code and an error naming `LOG_LEVEL`

### Requirement: Graceful shutdown
On `SIGTERM` or `SIGINT`, the aggregator SHALL mark itself unready, stop accepting new connections, and allow in-flight requests to complete for up to a 10-second drain deadline before closing connections and exiting with code 0. If the drain deadline expires, remaining connections MUST be closed and the process MUST still exit cleanly.

#### Scenario: In-flight request completes during shutdown
- **GIVEN** an upstream search request is in progress
- **WHEN** the process receives `SIGTERM`
- **THEN** readiness reports 503 while draining
- **AND** the in-flight request completes with its normal response if within the drain deadline
- **AND** the process exits with code 0 after connections close

#### Scenario: Shutdown stops accepting new connections
- **GIVEN** the process receives `SIGTERM` and enters draining
- **WHEN** a new client attempts to connect during the drain window
- **THEN** the connection is not accepted for new request processing
- **AND** the process exits after in-flight work finishes

### Requirement: Stateless runtime and no persistent storage
The aggregator SHALL keep no local persistent state and MUST NOT write configuration, secrets, metrics, sessions, or grab state to disk or external stores. The sole exception is optional quota counters in Redis with bounded TTLs when enabled indexers configure quotas; with no quotas no external store is used. Config changes require restart; replicas sharing config/secrets serve any request.

#### Scenario: No files written during operation
- **GIVEN** a running aggregator with read-only config and secrets mounts
- **WHEN** searches, grabs, metrics scrapes, and health checks are performed
- **THEN** the service operates successfully without writing any files
- **AND** no local cache, database, or session store is required

#### Scenario: Config changes require restart
- **GIVEN** a running aggregator loaded its configuration at startup
- **WHEN** the mounted config file is edited without restarting
- **THEN** the running process continues using its startup configuration until restarted

#### Scenario: Quota counters are the only external state
- **GIVEN** an enabled indexer with configured quotas and a reachable Redis
- **WHEN** searches and grabs consume quota units
- **THEN** the only external writes are quota counter keys under `agg:quota:` with a TTL extending one hour past the window reset
- **AND** no config, secrets, metrics, sessions, or grab state are written to disk or Redis

#### Scenario: No quotas means no external store
- **GIVEN** a running aggregator whose config defines no quota units
- **WHEN** searches, grabs, and metrics scrapes are performed
- **THEN** no Redis connection or quota store is created and the service remains fully stateless

#### Scenario: Search and grabs work when the quota store is down
- **GIVEN** an enabled indexer with configured quotas and Redis unreachable
- **WHEN** a client searches and then grabs an NZB
- **THEN** both requests reach the upstream indexer and succeed
- **AND** the service fails open and logs one warning about the unavailable quota store

### Requirement: Port binding and PORT override
The server SHALL listen on `server.port` (default 8080). If the `PORT` environment variable is set, it MUST override `server.port` when it is a valid integer from 1 to 65535. An invalid `PORT` value MUST cause startup to fail with a non-zero exit code.

#### Scenario: PORT overrides configured port
- **GIVEN** `server.port` is 8080 and `PORT=9090`
- **WHEN** the service starts
- **THEN** it listens on port 9090 instead of 8080

#### Scenario: Invalid PORT rejected
- **GIVEN** `PORT=not-a-port`
- **WHEN** the service starts
- **THEN** startup fails with a non-zero exit code before listening

### Requirement: Container runtime expectations
The container image SHALL run as a non-root user, read configuration from `/config/config.yaml` and `/secrets/secrets.yaml` by default, honour the `PORT` environment variable, require only read-only mounts for configuration files, and write nothing to the container filesystem. The image MUST expose the HTTP port for orchestration health checks against `/healthz` and `/readyz`.

#### Scenario: Container starts non-root with mounted config
- **GIVEN** the container image is run as a non-root user with config and secrets mounted read-only at the default paths
- **WHEN** the container starts
- **THEN** the process runs as a non-root UID
- **AND** `/healthz` and `/readyz` return HTTP 200
- **AND** the service can serve `/api` searches and grabs without writing to the container filesystem
