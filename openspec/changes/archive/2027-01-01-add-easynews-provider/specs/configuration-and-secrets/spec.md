# configuration-and-secrets Specification

## MODIFIED Requirements

### Requirement: Per-indexer configuration schema
The `indexers` list SHALL define each upstream with non-empty unique `name` and http/https `url`, plus optional `provider` (`newznab` default or `easynews`), `apiPath` (default `/api`, `newznab` providers only), `enabled` (default true), `timeoutMs`, `userAgent`, `proxyUrl`, `priority` (default 100), `catMode` (`passthrough` default or `strip`), `catMap`, `grabHosts` (default `[]`; bare lowercase hostnames), and `maxUpstreamLimit` (positive integer, default `aggregator.maxResults`).

#### Scenario: Indexer defaults applied
- **GIVEN** an indexer configured only with `name: alpha` and `url: https://alpha.example`
- **WHEN** configuration is loaded
- **THEN** `alpha` is enabled, uses `apiPath` `/api`, has priority 100, `grabHosts` `[]`, `maxUpstreamLimit` equal to `aggregator.maxResults`, and uses global timeout, User-Agent, and proxy settings

#### Scenario: Duplicate indexer names rejected
- **GIVEN** a config with two indexers both named `alpha`
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code naming the duplicate indexer

#### Scenario: grabHosts normalized and maxUpstreamLimit applied
- **GIVEN** an indexer with `grabHosts: [Downloads.Alpha.Example, downloads.alpha.example, cdn.alpha.example]` and `maxUpstreamLimit: 100`
- **WHEN** configuration is loaded
- **THEN** the resolved `grabHosts` is `["downloads.alpha.example", "cdn.alpha.example"]`
- **AND** the resolved `maxUpstreamLimit` is 100

#### Scenario: Invalid grabHosts or maxUpstreamLimit rejected
- **GIVEN** a config with a `grabHosts` entry containing a scheme, port, or path, or a `maxUpstreamLimit` that is not a positive integer
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code naming the invalid field without exposing secrets

#### Scenario: Provider defaults to newznab
- **GIVEN** an indexer configured with only `name` and `url`
- **WHEN** configuration is loaded
- **THEN** the resolved provider for that indexer is `newznab`

### Requirement: Secrets file schema and indexer key join
The secrets file SHALL contain `auth.apiKeys` (a non-empty list of non-empty client keys), `grabSecret` (a string of at least 32 characters), and `indexers` entries with `name` and provider-conditional credentials. Secret indexer entries MUST be joined to configured indexers by `name`. A `newznab` indexer MUST resolve to a non-empty `apiKey`; an `easynews` indexer MUST resolve to a non-empty `username` and `password`. Disabled indexers MAY omit credentials.

#### Scenario: Indexer API keys joined by name
- **GIVEN** config indexer `alpha` has no inline key and secrets contain `{name: alpha, apiKey: alpha-secret}`
- **WHEN** configuration is loaded
- **THEN** upstream requests for `alpha` use `alpha-secret`
- **AND** `alpha-secret` is not written to config or logs

#### Scenario: Disabled indexer may omit API key
- **GIVEN** config indexer `beta` has `enabled: false` and no matching secrets entry
- **WHEN** configuration is loaded
- **THEN** startup succeeds
- **AND** `beta` is never queried

#### Scenario: EasyNews credentials joined by name
- **GIVEN** config indexer `easynews` has `provider: easynews` and secrets contain `{name: easynews, username: u, password: p}`
- **WHEN** configuration is loaded
- **THEN** upstream requests for `easynews` use those credentials
- **AND** the credentials are not written to config or logs

#### Scenario: EasyNews indexer missing credentials aborts startup
- **GIVEN** an enabled indexer with `provider: easynews` and no matching secrets entry
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code
- **AND** the error identifies the indexer as missing EasyNews credentials
- **AND** no port is opened

#### Scenario: Cross-provider credential keys rejected
- **GIVEN** an `easynews` indexer whose secrets entry carries `apiKey`, or a `newznab` indexer whose secrets entry carries `username` or `password`
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code naming the indexer and the unexpected key
- **AND** the error contains no secret values

### Requirement: Fail-fast startup validation
The service SHALL validate config and secrets at startup and MUST exit non-zero without binding a port if either file is unreadable, malformed YAML, fails schema validation (unknown keys MUST be rejected), has an empty `auth.apiKeys` list or blank client key, has an enabled indexer without the credentials its provider requires, or contains invalid URLs, proxy URLs, port, timeout, result limit, or TTL values. The service MUST NOT start partially with invalid inputs.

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

#### Scenario: Enabled EasyNews indexer missing credentials aborts startup
- **GIVEN** an enabled indexer with `provider: easynews` and no matching secrets entry
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code
- **AND** the error identifies the indexer as missing EasyNews credentials
- **AND** no port is opened

## ADDED Requirements

### Requirement: EasyNews indexer settings
An indexer with `provider: easynews` MAY declare an `easynews` settings object. It SHALL accept `pageSize` (integer 1-1000, default 1000), `maxPages` (integer 1-10, default 3), `concurrency` (integer 1-2, default 1), and `maxConsecutiveFailures` (integer 1-10, default 3). The object MUST NOT appear on a `newznab` indexer, and an unknown key inside it MUST be rejected at startup.

#### Scenario: EasyNews settings defaults applied
- **GIVEN** an `easynews` indexer with no `easynews` settings object
- **WHEN** configuration is loaded
- **THEN** the resolved `pageSize` is 1000, `maxPages` is 3, and `concurrency` is 1

#### Scenario: EasyNews settings accepted
- **GIVEN** an `easynews` indexer with `easynews: { pageSize: 500, maxPages: 2, concurrency: 2 }`
- **WHEN** configuration is loaded
- **THEN** the resolved `pageSize` is 500, `maxPages` is 2, and `concurrency` is 2

#### Scenario: EasyNews settings rejected on a newznab indexer
- **GIVEN** a `newznab` indexer with an `easynews` settings object
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code naming the indexer and the unexpected key
- **AND** the error contains no secret values

#### Scenario: Invalid EasyNews setting rejected
- **GIVEN** an `easynews` indexer with `pageSize: 0`, `maxPages: 0`, or `concurrency: 3`
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code naming the offending field
- **AND** the error contains no secret values

#### Scenario: Circuit breaker threshold defaults applied
- **GIVEN** an `easynews` indexer with no `maxConsecutiveFailures` setting
- **WHEN** configuration is loaded
- **THEN** the resolved `maxConsecutiveFailures` is 3

### Requirement: Provider-specific indexer keys
An indexer MUST NOT set the keys that its provider does not use. An `easynews` indexer MUST NOT set `apiPath`, `catMode`, `catMap`, `grabHosts`, or `maxUpstreamLimit`, and its `url` MUST be `https://members.easynews.com`.

#### Scenario: Provider-specific keys rejected
- **GIVEN** an `easynews` indexer that sets `apiPath`, `catMode`, `catMap`, `grabHosts`, or `maxUpstreamLimit`
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code naming the indexer and the unexpected key
- **AND** the error contains no secret values

#### Scenario: EasyNews url must be the service base URL
- **GIVEN** an `easynews` indexer whose `url` is not `https://members.easynews.com`
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code naming `url`
- **AND** the error contains no secret values

#### Scenario: apiPath rejected on an easynews indexer
- **GIVEN** an indexer with `provider: easynews` and `apiPath: /api`
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code naming `apiPath`
- **AND** the error contains no secret values
