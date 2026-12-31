# http-server-and-operations Specification

## MODIFIED Requirements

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
