# configuration-and-secrets Specification

## ADDED Requirements

### Requirement: Quota configuration and Redis secret
Config SHALL support optional `aggregator.quotaDefaults` and `indexers[].quotas` with units `api` and `nzb`, each accepting `limit` (integer ≥ 1), `reset` (`daily`), `resetTime` (`HH:MM`), and `timezone` (IANA, default `UTC`). Secrets SHALL support optional `redisUrl` (`redis://` or `rediss://`), required when any enabled indexer has quotas and never logged or exposed. Invalid values fail startup.

#### Scenario: Quota defaults fill missing indexer fields
- **GIVEN** `aggregator.quotaDefaults.api` sets `limit: 1000`, `reset: daily`, `resetTime: "00:00"`, `timezone: "UTC"` and indexer `alpha` sets `quotas.api.resetTime: "04:30"` and `quotas.api.timezone: "Africa/Johannesburg"`
- **WHEN** configuration and secrets containing `redisUrl` are loaded
- **THEN** the resolved `alpha` API quota is `{limit: 1000, reset: daily, resetTime: "04:30", timezone: "Africa/Johannesburg"}`
- **AND** the runtime config exposes `redisUrl` without logging it

#### Scenario: Enabled quota without redisUrl aborts startup
- **GIVEN** config enables indexer `alpha` with `quotas.api` and the secrets file omits `redisUrl`
- **WHEN** the service tries to start
- **THEN** startup fails with a `ConfigError` naming `redisUrl`
- **AND** the error contains no client keys, grab secret, upstream keys, or Redis URL values

#### Scenario: Invalid quota fields or redisUrl rejected without leaks
- **GIVEN** a config with `quotas.api.limit: 0`, `reset: hourly`, `resetTime: "25:00"`, or `timezone: "Not/AZone"`, or a secrets file with `redisUrl: "http://redis.example:6379"`
- **WHEN** the service tries to start
- **THEN** startup fails with a `ConfigError` naming the invalid field or `redisUrl` and containing none of the secret values

#### Scenario: Disabled indexer quota does not require Redis
- **GIVEN** config indexer `alpha` has `enabled: false` and `quotas.api`, and secrets omit `redisUrl`
- **WHEN** configuration is loaded
- **THEN** startup succeeds with the resolved quota attached to the disabled indexer and no Redis requirement
