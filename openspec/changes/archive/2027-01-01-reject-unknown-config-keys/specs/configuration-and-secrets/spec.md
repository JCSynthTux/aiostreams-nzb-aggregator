# configuration-and-secrets Specification

## MODIFIED Requirements

### Requirement: Fail-fast startup validation
The service SHALL validate config and secrets at startup and MUST exit non-zero without binding a port if either file is unreadable, malformed YAML, fails schema validation (unknown keys MUST be rejected), has an empty `auth.apiKeys` list or blank client key, has an enabled indexer without a non-empty joined API key, or contains invalid URLs, proxy URLs, port, timeout, result limit, or TTL values. The service MUST NOT start partially with invalid inputs.

#### Scenario: Enabled indexer missing API key aborts startup
- **GIVEN** config enables indexer `alpha` and the secrets file has no entry for `alpha`
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code
- **AND** the error identifies `alpha` as missing an API key
- **AND** no port is opened

#### Scenario: Empty client API keys abort startup
- **GIVEN** a secrets file with `auth.apiKeys: []`
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code
- **AND** the service does not listen

#### Scenario: Malformed YAML aborts startup
- **GIVEN** a config file containing invalid YAML syntax
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code and a parse error

## ADDED Requirements

### Requirement: Unknown keys and legacy quota shapes
Every object level of config and secrets MUST reject unknown keys without lenient stripping. Errors MUST name the JSON path, unexpected key(s), and accepted keys for that object, and MUST NOT echo secret or unknown values. Only keys prefixed `x-` or `_` are ignored (stripped recursively). Legacy quota shapes (`indexers[].api`/`nzb`, `aggregator.api`/`nzb`) and `limit: "unlimited"`/`null` MUST get targeted migration hints.

#### Scenario: Unknown key in config rejected with path, key, and accepted keys
- **GIVEN** a config with an unknown key at the root, `server`, `aggregator`, `aggregator.quotaDefaults`, `aggregator.languageInference`, `aggregator.titleNormalisation`, `logging`, `indexers[]`, `quotas`, or a quota unit
- **WHEN** the service tries to start
- **THEN** startup fails with a `ConfigError` naming the JSON path and the unexpected key
- **AND** the error lists the accepted keys for that object (for example `server.bogus: unrecognized key; accepted keys: port, publicBaseUrl, name`)
- **AND** the error contains no secret values or unknown key values

#### Scenario: Unknown key in secrets rejected without echoing values
- **GIVEN** a secrets file with an unknown key at the root, under `auth`, or in an `indexers[]` entry alongside valid client keys, grab secret, upstream API keys, and Redis URL
- **WHEN** the service tries to start
- **THEN** startup fails with a `ConfigError` naming the path, the unexpected key, and the accepted keys for that object
- **AND** the error contains none of the configured secret values or unknown key values

#### Scenario: Legacy indexer quota keys get a targeted hint
- **GIVEN** a config with `indexers[].api: { limit: 1000, ... }` or `indexers[].nzb: { limit: 500, ... }`
- **WHEN** the service tries to start
- **THEN** startup fails with a `ConfigError` containing `indexers[<name>]: 'api'/'nzb' must be nested under 'quotas' (e.g. quotas: { api: { limit: 1000, reset: daily, ... } })`
- **AND** the error contains no secret values

#### Scenario: Legacy aggregator quota keys and unsupported limit forms get targeted hints
- **GIVEN** a config with `aggregator.api` or `aggregator.nzb`, or a quota unit with `limit: "unlimited"` or `limit: null`
- **WHEN** the service tries to start
- **THEN** `aggregator.api`/`aggregator.nzb` fails with a `ConfigError` containing `aggregator: quota defaults belong under 'quotaDefaults'`
- **AND** `limit: "unlimited"`/`limit: null` fails with a `ConfigError` pointing at `api: unlimited` or `nzb: unlimited` instead of `limit`

#### Scenario: x- and _ prefixed keys are ignored recursively
- **GIVEN** config and secrets files containing keys prefixed `x-` or `_` at the root and nested inside any object, including ones whose values are arbitrary structures
- **WHEN** configuration is loaded
- **THEN** those keys are stripped before validation and startup succeeds with all real settings applied
- **AND** no other extra keys are tolerated
