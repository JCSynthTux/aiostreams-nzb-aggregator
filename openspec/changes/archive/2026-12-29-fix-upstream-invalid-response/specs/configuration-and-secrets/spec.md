# configuration-and-secrets Specification

## MODIFIED Requirements

### Requirement: Per-indexer configuration schema
The `indexers` list SHALL define each upstream with non-empty unique `name` and http/https `url`, plus optional `apiPath` (default `/api`), `enabled` (default true), `timeoutMs`, `userAgent`, `proxyUrl`, `priority` (default 100), `catMode` (`passthrough` default or `strip`), `catMap`, `grabHosts` (default `[]`; bare lowercase hostnames), and `maxUpstreamLimit` (positive integer, default `aggregator.maxResults`).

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
