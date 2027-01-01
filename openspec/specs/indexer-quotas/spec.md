# indexer-quotas Specification

## Purpose

Defines optional per-indexer daily API and NZB quota tracking for the aggregator: configuration, Redis-backed reservation before dispatch, skip/partial/XML-error behaviour on exhaustion, in-band upstream limit synchronisation, fail-open store handling, automatic timezone-aware window resets, and quota metrics.

## Requirements

### Requirement: Per-indexer quota configuration
The aggregator SHALL support optional daily quotas per indexer and unit (`api`, `nzb`). `aggregator.quotaDefaults.<unit>` accepts finite `limit` (≥ 1), `reset` (`daily`), `resetTime` (`HH:MM`), and `timezone` (IANA, default `UTC`). Units MAY be marked unlimited with `api: unlimited`/`nzb: unlimited`, or both with `quotas: unlimited`; `limit: "unlimited"`/`null` is rejected. Only enabled finite units require `redisUrl`; omitted/`{}` quotas mean not configured.

#### Scenario: Defaults merge under per-indexer values
- **GIVEN** `aggregator.quotaDefaults.api` sets `limit: 1000`, `reset: daily`, `resetTime: "00:00"`, `timezone: "UTC"` and an enabled indexer sets `quotas.api.resetTime: "04:30"` with no other API fields
- **WHEN** configuration is loaded with a valid `redisUrl` secret
- **THEN** the resolved API quota has `limit: 1000`, `reset: daily`, `resetTime: "04:30"`, and `timezone: "UTC"`

#### Scenario: Unlimited forms resolve without Redis
- **GIVEN** enabled indexers configure `quotas: unlimited`, `quotas.api: unlimited`, and `quotas: { api: { limit: 1000, reset: daily, resetTime: "00:00", timezone: "UTC" }, nzb: unlimited }`
- **WHEN** configuration is loaded without `redisUrl` for the fully unlimited indexer and with a valid `redisUrl` for the mixed indexer
- **THEN** the fully unlimited indexer resolves `api` and `nzb` with `limit: null`, `reset: daily`, `resetTime: "00:00"`, and `timezone: "UTC"` and loads without Redis
- **AND** the mixed indexer resolves a finite `api.limit: 1000` and `nzb.limit: null`

#### Scenario: Omitted and empty quotas mean not configured
- **GIVEN** an enabled indexer omits `quotas` or sets `quotas: {}`
- **WHEN** configuration is loaded
- **THEN** the resolved indexer has no `quotas` and no `redisUrl` is required
- **AND** the runtime exposes no quota metrics series for that indexer

#### Scenario: Invalid quota settings rejected
- **GIVEN** a config where a quota unit sets `limit: 0`, `limit: "unlimited"`, `limit: null`, `reset: hourly`, `resetTime: "24:00"`, or `timezone: "Mars/Base"`
- **WHEN** the service tries to start
- **THEN** startup fails with a `ConfigError` naming the invalid field and containing no secret values
- **AND** the `limit: "unlimited"` error points at `api: unlimited`

#### Scenario: Enabled quotas require redisUrl but disabled quotas do not
- **GIVEN** an enabled indexer with a finite `quotas.api` limit and no `redisUrl` in secrets
- **WHEN** the service tries to start
- **THEN** startup fails with a `ConfigError` naming `redisUrl` and containing no secret values
- **AND** the same config with the indexer `enabled: false` loads successfully without `redisUrl`

#### Scenario: No quotas leaves the runtime stateless
- **GIVEN** a valid config with no `quotas` under any indexer
- **WHEN** the runtime dependencies are created
- **THEN** no quota manager or Redis client is created and no Redis metrics are exposed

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

### Requirement: Exhaustion disables an indexer until its window resets
The quota window SHALL be a timezone-aware daily window that preserves local reset time across DST transitions. Reaching `used >= limit` marks a unit exhausted until the window resets; the indexer stays enabled for caps but is skipped at request time, and rollover re-enables it automatically with an info log and no config write.

#### Scenario: Daily window follows configured timezone across DST
- **GIVEN** reset time `00:00` in `America/New_York`
- **WHEN** the daily window is computed on the spring-forward and fall-back transition days
- **THEN** the window lengths are 23 hours and 25 hours respectively while the reset time stays local midnight

#### Scenario: Rollover re-enables an exhausted indexer
- **GIVEN** indexer `alpha` is exhausted at the end of its quota window
- **WHEN** the injected clock advances past `resetsAt` and a new search arrives
- **THEN** the reservation succeeds with `used: 1` in the new window, `aggregator_indexer_quota_exhausted` returns to 0, and an info log records the transition back to available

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

### Requirement: Store failure fails open
Quota store errors and timeouts (the configured quota store timeout, 500 ms by default) MUST fail open: reservations allow the request uncounted, `aggregator_quota_store_up` becomes 0, and `aggregator_quota_store_errors_total{op}` increments. Transitions log one warning down and one info on recovery without leaking `redisUrl`; `/metrics` reads only the in-memory mirror and shutdown closes the store.

#### Scenario: Search and grab still work when the store is down
- **GIVEN** an enabled indexer with configured quotas and an unreachable Redis port
- **WHEN** a client searches and grabs
- **THEN** both requests reach the upstream indexer and succeed
- **AND** `aggregator_quota_store_up` is 0 and `aggregator_quota_store_errors_total{op="reserve"}` increases
- **AND** exactly one warning about failing open is logged for the outage transition

#### Scenario: Store recovery is logged once
- **GIVEN** the quota store previously failed and `aggregator_quota_store_up` is 0
- **WHEN** a later reservation or refresh succeeds
- **THEN** `aggregator_quota_store_up` returns to 1 and one info log records recovery

#### Scenario: Configured quota store timeout bounds the fail-open wait
- **GIVEN** a configured `aggregator.quotaStoreTimeoutMs` of 2000 and an unresponsive Redis
- **WHEN** a client performs a search
- **THEN** the reservation fails open after at most the configured timeout
- **AND** the search still reaches the upstream indexers and succeeds

### Requirement: Quota metrics
The aggregator SHALL expose per-`(indexer,unit)` gauges `aggregator_indexer_quota_limit`, `_used`, `_exhausted`, and `_resets_at_seconds`, plus `aggregator_quota_store_up` and `aggregator_quota_store_errors_total{op}` when quotas are configured, all pre-registered at startup. Values come from the mirror; `unit` is `api` or `nzb`.

#### Scenario: Fresh process pre-registers quota series
- **GIVEN** enabled indexer `alpha` has `api` and `nzb` quotas configured
- **WHEN** `GET /metrics` is scraped before any request
- **THEN** limit, used, exhausted, and resets_at series exist for `indexer="alpha"` with `unit="api"` and `unit="nzb"`
- **AND** `aggregator_quota_store_up` is exposed and `aggregator_quota_store_errors_total{op="reserve"}`, `op="mark"`, and `op="refresh"` exist at 0

#### Scenario: Quota usage and exhaustion metrics update
- **GIVEN** indexer `alpha` has `api.limit: 3`
- **WHEN** three API reservations are consumed
- **THEN** `aggregator_indexer_quota_used{indexer="alpha",unit="api"}` is 3, `aggregator_indexer_quota_exhausted{indexer="alpha",unit="api"}` is 1, and `aggregator_indexer_quota_resets_at_seconds` reports the current window's reset timestamp

### Requirement: Unlimited units
Explicitly unlimited quota units SHALL never be denied or skipped locally. With a quota store they SHALL count usage via the same key/INCR path with a non-denying sentinel limit, exporting limit `+Inf`, `exhausted` 0, and the daily reset time. Unlimited-only configs without Redis SHALL stay stateless, exporting `+Inf` without `used` or store series. In-band limit errors SHALL still exhaust the window, warn `configured: "unlimited"`, and suggest a numeric limit.

#### Scenario: Unlimited unit is never skipped and counts usage when a store exists
- **GIVEN** enabled indexer `free` has `quotas: unlimited` and a quota store is configured
- **WHEN** five searches are performed
- **THEN** all five searches query `free` successfully with no skipped outcome
- **AND** `aggregator_indexer_quota_limit{indexer="free",unit="api"}` is `+Inf`, `aggregator_indexer_quota_used{indexer="free",unit="api"}` is 5, and `aggregator_indexer_quota_exhausted` is 0

#### Scenario: Unlimited-only config without Redis stays stateless and omits used series
- **GIVEN** enabled indexer `free` has `quotas: unlimited`, no indexer has a finite quota unit, and secrets omit `redisUrl`
- **WHEN** the runtime dependencies are created and searches are performed
- **THEN** no quota manager or Redis client is created and the searches succeed
- **AND** `/metrics` exposes `aggregator_indexer_quota_limit{indexer="free",unit="api"} +Inf`, `aggregator_indexer_quota_exhausted{indexer="free",unit="api"} 0`, and a `resets_at_seconds` series
- **AND** no `aggregator_indexer_quota_used{indexer="free"` series and no `aggregator_quota_store_up`/`aggregator_quota_store_errors_total` series are exported

#### Scenario: Mixed capped API and unlimited NZB
- **GIVEN** indexer `capped` has `api.limit: 2` and `nzb: unlimited`, and indexer `free` has `quotas: unlimited`
- **WHEN** three searches and a grab from `capped` are performed
- **THEN** on the third search `capped` is `skipped` with `reason: "quota_api"` while `free` is still queried and succeeds
- **AND** the grab from `capped` still succeeds even after `capped`'s API quota is exhausted
- **AND** `aggregator_indexer_quota_limit{indexer="capped",unit="nzb"}` and `{indexer="free",unit="api"}` are `+Inf` while used counts remain real

#### Scenario: In-band limit error on an unlimited unit is honoured for the window
- **GIVEN** indexer `alpha` has `api: unlimited` and returns HTTP 200 Newznab `<error code="500" description="Request limit reached"/>`
- **WHEN** the client searches
- **THEN** the outcome has `reason: "quota_exhausted"` and `quota: { unit: "api", used: 1, limit: "unlimited" }`
- **AND** a warning with `configured: "unlimited"` and a suggestion to configure a numeric limit is logged
- **AND** the next search skips `alpha` with `reason: "quota_api"` and `quota.limit: "unlimited"` without an upstream call
- **AND** after the window resets, `alpha` is available again
