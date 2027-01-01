# configuration-and-secrets Specification

## Purpose

Defines how the aggregator is configured from a non-secret configuration file and a separate secrets file, how defaults and overrides are resolved, how invalid configuration fails fast, and how secrets, proxies, and User-Agent settings are protected and applied.

## Requirements

### Requirement: Separate configuration and secrets files
Non-secret settings SHALL be read from a YAML file at `CONFIG_PATH`, and secrets SHALL be read from a separate YAML file at `SECRETS_PATH`. When unset, `CONFIG_PATH` defaults to `./config.yaml` for local runs while the container image sets it to `/config/config.yaml`; `SECRETS_PATH` defaults to `/secrets/secrets.yaml`. Both files MUST be readable and valid; the service MUST NOT start without the secrets file.

#### Scenario: Environment paths override defaults
- **GIVEN** `CONFIG_PATH=/tmp/app/config.yaml` and `SECRETS_PATH=/tmp/app/secrets.yaml` with valid files
- **WHEN** the service starts
- **THEN** configuration is loaded from `/tmp/app/config.yaml`
- **AND** secrets are loaded from `/tmp/app/secrets.yaml`

#### Scenario: Missing secrets file aborts startup
- **GIVEN** `SECRETS_PATH` points to a file that does not exist
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code before listening on any port
- **AND** the error names the missing secrets path without exposing any secret values

### Requirement: Server and aggregator configuration schema
The config file SHALL support `server.port` (default 8080), optional `server.publicBaseUrl`, `server.name` (default `aiostreams-nzb-aggregator`), `aggregator.searchTimeoutMs` (default 10000), `aggregator.maxResults` (default 1000), `aggregator.grabLinkTtlHours` (default 24), `aggregator.upstreamUserAgent` (browser-like default), and optional `aggregator.proxyUrl`. Omitted optional settings MUST use their defaults, and invalid types or values MUST be rejected.

#### Scenario: Defaults applied when omitted
- **GIVEN** a minimal valid config containing only one indexer and no optional server or aggregator fields
- **WHEN** the service starts
- **THEN** `server.port` is 8080, `server.name` is `aiostreams-nzb-aggregator`
- **AND** `searchTimeoutMs` is 10000, `maxResults` is 1000, and `grabLinkTtlHours` is 24
- **AND** a browser-like `upstreamUserAgent` is configured

#### Scenario: Invalid numeric configuration rejected
- **GIVEN** a config with `server.port: 70000` or `aggregator.maxResults: 0`
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code and a validation error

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

### Requirement: Grab secret fail-fast validation
The secrets file MUST provide a `grabSecret` of at least 32 characters. If `grabSecret` is missing, empty, or shorter than 32 characters, startup MUST fail with a non-zero exit code rather than generating an ephemeral secret. This ensures signed grab links remain valid across restarts and replicas and avoids silently weak signing material.

#### Scenario: Missing grab secret aborts startup
- **GIVEN** a secrets file with no `grabSecret` key
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code
- **AND** no ephemeral secret is generated and no port is opened

#### Scenario: Short grab secret aborts startup
- **GIVEN** a secrets file with `grabSecret` shorter than 32 characters
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code
- **AND** the error does not print the secret value

### Requirement: Secrets never logged or exposed
The aggregator MUST NOT write any secret value to logs, error messages, metrics labels, HTTP responses, or health endpoints. This includes `auth.apiKeys`, `grabSecret`, upstream indexer `apiKey` values, and proxy URL credentials. Validation and runtime errors MAY name the affected field or indexer but MUST NOT include the secret.

#### Scenario: Startup validation error omits secret values
- **GIVEN** a secrets file where `grabSecret` is short and at least one valid client key and upstream key exist
- **WHEN** startup fails validation
- **THEN** the emitted error output mentions the `grabSecret` problem
- **AND** the output contains none of the client keys, upstream keys, or grab secret

#### Scenario: Metrics and health endpoints expose no secrets
- **GIVEN** a running service with configured secrets
- **WHEN** a client requests `/metrics`, `/healthz`, or `/readyz`
- **THEN** no response body contains any configured client key, upstream key, grab secret, or proxy credential

### Requirement: Upstream HTTP proxy configuration
The aggregator SHALL send upstream search and grab requests through `aggregator.proxyUrl` when configured. An indexer's own non-empty `proxyUrl` MUST override the global proxy for that indexer, and an empty indexer `proxyUrl` MUST force direct connections for that indexer. An absent global proxy and absent indexer override means direct connections. Proxy credentials embedded in URLs MUST be supported and never logged.

#### Scenario: Global proxy applied to search and grab
- **GIVEN** `aggregator.proxyUrl` is configured and no indexer overrides it
- **WHEN** the aggregator performs an upstream search and an upstream grab
- **THEN** both upstream requests are sent through the configured proxy
- **AND** log output contains neither the proxy URL credentials nor the proxy URL itself

#### Scenario: Per-indexer proxy override
- **GIVEN** a global proxy is configured and indexer `alpha` has a different `proxyUrl`
- **WHEN** a search fans out to `alpha` and `beta`
- **THEN** the request to `alpha` uses `alpha`'s proxy
- **AND** the request to `beta` uses the global proxy

#### Scenario: Empty per-indexer proxy forces direct connection
- **GIVEN** a global proxy is configured and indexer `alpha` has `proxyUrl: ""`
- **WHEN** the aggregator queries `alpha`
- **THEN** the upstream request to `alpha` is sent directly without a proxy

### Requirement: Upstream User-Agent configuration and spoofing
Upstream search and grab requests SHALL set a configurable User-Agent using `aggregator.upstreamUserAgent` (default a browser-like desktop User-Agent) with per-indexer `userAgent` overrides. The aggregator MUST NOT forward the inbound client's User-Agent to any upstream indexer.

#### Scenario: Default spoofed User-Agent sent upstream
- **GIVEN** `aggregator.upstreamUserAgent` is configured and an indexer has no override
- **WHEN** the aggregator queries that indexer
- **THEN** the upstream request's User-Agent equals the configured value
- **AND** the inbound client's User-Agent is not forwarded

#### Scenario: Per-indexer User-Agent override
- **GIVEN** indexer `alpha` has `userAgent: IndexerAgent/1.0` while the global UA is `GlobalAgent/1.0`
- **WHEN** the aggregator searches `alpha` and `beta`
- **THEN** the request to `alpha` uses `IndexerAgent/1.0`
- **AND** the request to `beta` uses `GlobalAgent/1.0`

### Requirement: Logging configuration schema
The config file SHALL support a top-level `logging` object with `level` set to one of `debug`, `info`, `warn`, or `error`, defaulting to `info`. Invalid values or types MUST be rejected at startup with an error naming `logging.level` and the allowed values.

#### Scenario: Default log level applied when omitted
- **GIVEN** a valid config that omits `logging`
- **WHEN** configuration is loaded
- **THEN** the resolved log level is `info`

#### Scenario: Invalid logging level rejected
- **GIVEN** a config with `logging.level: verbose` or a non-string value
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code
- **AND** the error names `logging.level` and the allowed values without exposing secrets

### Requirement: Title logging configuration
The config file SHALL support `logging.logTitles` as a boolean defaulting to `false`. When `false`, search request logs MUST include only `qHash` and MUST NOT include the raw `q` title. When `true`, search request logs MUST include both `q` (the URL-decoded query value) and `qHash`. Non-boolean values MUST be rejected at startup with an error naming `logging.logTitles`.

#### Scenario: Title logging defaults to false
- **GIVEN** a valid config that omits `logging.logTitles`
- **WHEN** configuration is loaded and a client sends a search with `q=matrix`
- **THEN** `logging.logTitles` resolves to `false`
- **AND** the request log contains `qHash` but no raw `q` or `matrix` title text

#### Scenario: True logs the raw title
- **GIVEN** a config with `logging.logTitles: true`
- **WHEN** a client sends a search with `q=The%20Sopranos`
- **THEN** the request log contains `q` equal to `The Sopranos` and the matching `qHash`

#### Scenario: Non-boolean title logging rejected
- **GIVEN** a config with `logging.logTitles` set to a non-boolean such as `"yes"` or `1`
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code
- **AND** the error names `logging.logTitles` without exposing secrets

### Requirement: Cross-indexer deduplication configuration
The config file SHALL support `aggregator.dedupAcrossIndexers` as a boolean defaulting to `false`. When `false`, the aggregator SHALL deduplicate only within each indexer; when `true`, it SHALL also deduplicate matching releases across indexers. Non-boolean values MUST be rejected at startup with an error naming `aggregator.dedupAcrossIndexers`.

#### Scenario: Default disables cross-indexer deduplication
- **GIVEN** a valid config that omits `aggregator.dedupAcrossIndexers`
- **WHEN** configuration is loaded
- **THEN** `aggregator.dedupAcrossIndexers` resolves to `false`

#### Scenario: True enables cross-indexer deduplication
- **GIVEN** a config with `aggregator.dedupAcrossIndexers: true`
- **WHEN** configuration is loaded
- **THEN** `aggregator.dedupAcrossIndexers` resolves to `true`

#### Scenario: Non-boolean cross-indexer deduplication rejected
- **GIVEN** a config with `aggregator.dedupAcrossIndexers` set to a non-boolean such as `"yes"` or `1`
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code
- **AND** the error names `aggregator.dedupAcrossIndexers` without exposing secrets

### Requirement: Language inference configuration
The config file SHALL support `aggregator.languageInference.enabled` as a strict boolean defaulting to `false` and `aggregator.languageInference.minConfidence` as one of `high` or `medium` defaulting to `high`. Omitted values MUST use their defaults. Invalid types or values MUST be rejected at startup with an error naming the offending `aggregator.languageInference.*` field without exposing secrets.

#### Scenario: Language inference defaults to disabled with high confidence
- **GIVEN** a valid config that omits `aggregator.languageInference`
- **WHEN** configuration is loaded
- **THEN** `aggregator.languageInference.enabled` is `false`
- **AND** `aggregator.languageInference.minConfidence` is `high`

#### Scenario: Enabled with medium confidence accepted
- **GIVEN** a config with `aggregator.languageInference: { enabled: true, minConfidence: medium }`
- **WHEN** configuration is loaded
- **THEN** `aggregator.languageInference.enabled` is `true`
- **AND** `aggregator.languageInference.minConfidence` is `medium`

#### Scenario: Invalid language inference setting rejected
- **GIVEN** a config with `aggregator.languageInference.enabled: "yes"` or `aggregator.languageInference.minConfidence: low`
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code
- **AND** the error names the invalid `aggregator.languageInference` field without exposing secrets

### Requirement: Paging configuration
The config file SHALL support `aggregator.maxUpstreamPages` (integer 1–3, default 2) and `aggregator.pagingBudgetMs` (positive integer, default 2500). Omitted values MUST use defaults; invalid types or values MUST be rejected at startup naming the offending field without exposing secrets.

#### Scenario: Paging settings default when omitted
- **GIVEN** a valid config that omits `aggregator.maxUpstreamPages` and `aggregator.pagingBudgetMs`
- **WHEN** configuration is loaded
- **THEN** `aggregator.maxUpstreamPages` is 2
- **AND** `aggregator.pagingBudgetMs` is 2500

#### Scenario: Configured paging settings accepted
- **GIVEN** a config with `aggregator.maxUpstreamPages: 3` and `aggregator.pagingBudgetMs: 1200`
- **WHEN** configuration is loaded
- **THEN** `aggregator.maxUpstreamPages` is 3
- **AND** `aggregator.pagingBudgetMs` is 1200

#### Scenario: Invalid paging settings rejected
- **GIVEN** a config with `aggregator.maxUpstreamPages` set to `0`, `4`, `-1`, `1.5`, or `"2"`, or `aggregator.pagingBudgetMs` set to `0`, `-1`, `1.5`, or `"2500"`
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code
- **AND** the error names the invalid `aggregator.maxUpstreamPages` or `aggregator.pagingBudgetMs` field without exposing secrets

### Requirement: Quota configuration and Redis secret
Config SHALL support optional `aggregator.quotaDefaults` and `indexers[].quotas` with units `api` and `nzb`, each accepting `limit` (integer ≥ 1), `reset` (`daily`), `resetTime` (`HH:MM`), and `timezone` (IANA, default `UTC`). Config SHALL also accept `aggregator.quotaStoreTimeoutMs`, a positive integer defaulting to 500. Secrets SHALL support optional `redisUrl` (`redis://` or `rediss://`), required when any enabled indexer has quotas and never logged or exposed. Invalid values fail startup.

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

#### Scenario: Quota store timeout defaults to 500 milliseconds
- **GIVEN** a valid config that omits `aggregator.quotaStoreTimeoutMs`
- **WHEN** configuration is loaded
- **THEN** the resolved quota store timeout is 500

#### Scenario: Quota store timeout is configurable
- **GIVEN** a valid config with `aggregator.quotaStoreTimeoutMs: 2000`
- **WHEN** configuration is loaded
- **THEN** the resolved quota store timeout is 2000

#### Scenario: Invalid quota store timeout rejected
- **GIVEN** a config with `aggregator.quotaStoreTimeoutMs` of 0, a negative value, or a non-integer
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code naming `aggregator.quotaStoreTimeoutMs`
- **AND** the error contains no secret values

### Requirement: Title normalisation configuration
The config file SHALL support `aggregator.titleNormalisation.enabled` as a strict boolean defaulting to `false`. Omitted `aggregator.titleNormalisation` or an empty mapping MUST use the default. Invalid types MUST be rejected at startup with an error naming the offending `aggregator.titleNormalisation` field without exposing secrets.

#### Scenario: Title normalisation defaults to disabled
- **GIVEN** a valid config that omits `aggregator.titleNormalisation`
- **WHEN** configuration is loaded
- **THEN** `aggregator.titleNormalisation.enabled` is `false`

#### Scenario: Title normalisation enabled accepted
- **GIVEN** a config with `aggregator.titleNormalisation: { enabled: true }`
- **WHEN** configuration is loaded
- **THEN** `aggregator.titleNormalisation.enabled` is `true`

#### Scenario: Non-boolean title normalisation rejected
- **GIVEN** a config with `aggregator.titleNormalisation.enabled` set to a non-boolean such as `"yes"`, `"false"`, `1`, or `null`, or `aggregator.titleNormalisation` set to a non-object
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code
- **AND** the error names the invalid `aggregator.titleNormalisation` field without exposing secrets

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
