# newznab-api-compatibility Specification

## MODIFIED Requirements

### Requirement: Search parameter forwarding
On searches the aggregator SHALL forward only supported parameters when present: `t`, `q`, `imdbid`, `tmdbid`, `tvdbid`, `season`, `ep`, `year`, `cat`, `limit`, `offset`, plus `extended`. The client's search type `t` (`movie`, `tvsearch`, or `search`) MUST be forwarded to every upstream indexer. When `cat` is omitted, effective category defaults follow `aggregator-search-fanout`. The client's `apikey` (replaced by each indexer's key) and unsupported parameters MUST NOT be forwarded.

#### Scenario: tvsearch forwarded
- **GIVEN** an enabled indexer named `alpha`
- **WHEN** a client sends a `t=tvsearch` search
- **THEN** the upstream request to `alpha` has `t=tvsearch`

#### Scenario: movie forwarded
- **GIVEN** an enabled indexer named `alpha`
- **WHEN** a client sends a `t=movie` search
- **THEN** the upstream request to `alpha` has `t=movie`

#### Scenario: search forwarded
- **GIVEN** an enabled indexer named `alpha`
- **WHEN** a client sends a `t=search` search
- **THEN** the upstream request to `alpha` has `t=search`

#### Scenario: Supported parameters forwarded
- **GIVEN** an enabled indexer named `alpha`
- **WHEN** a client searches with `t=tvsearch&q=show&tvdbid=123&season=2&ep=3&cat=5000&year=2024`
- **THEN** the upstream request to `alpha` contains those supported parameters and `extended=1`
- **AND** the upstream request carries `alpha`'s configured API key in its `apikey` parameter

#### Scenario: Client key and unsupported parameters not forwarded
- **GIVEN** an enabled indexer named `alpha` with configured key `upstream-alpha-key`
- **WHEN** a client sends `t=movie&q=matrix&apikey=client-key&foo=bar`
- **THEN** the upstream request contains `t=movie` and `apikey=upstream-alpha-key`
- **AND** the upstream request does not contain `client-key` or `foo=bar`
