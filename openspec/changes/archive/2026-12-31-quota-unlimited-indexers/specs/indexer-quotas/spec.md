# indexer-quotas Specification

## MODIFIED Requirements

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

## ADDED Requirements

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
