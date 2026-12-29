# newznab-api-compatibility Specification

## MODIFIED Requirements

### Requirement: Search parameter forwarding
On searches the aggregator SHALL forward only supported non-empty parameters: `t`, `q`, `imdbid`, `tmdbid`, `tvdbid`, `season`, `ep`, `year`, `cat`, `limit`, `offset`, and `extended`. The client search type `t` (`movie`, `tvsearch`, or `search`) MUST be forwarded. Empty values MUST NOT be forwarded. Category defaults follow `aggregator-search-fanout`; the client `apikey` and unsupported parameters MUST NOT be forwarded.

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

#### Scenario: Blank parameters omitted
- **GIVEN** an enabled indexer named `alpha`
- **WHEN** a client searches with `t=tvsearch&q=&season=&ep=`
- **THEN** the upstream request to `alpha` has `t=tvsearch` and does not contain empty `q`, `season`, or `ep` parameters

#### Scenario: Client key and unsupported parameters not forwarded
- **GIVEN** an enabled indexer named `alpha` with configured key `upstream-alpha-key`
- **WHEN** a client sends `t=movie&q=matrix&apikey=client-key&foo=bar`
- **THEN** the upstream request contains `t=movie` and `apikey=upstream-alpha-key`
- **AND** the upstream request does not contain `client-key` or `foo=bar`

### Requirement: Upstream enclosure origin and length validation
During mapping, an enclosure URL MUST be an absolute `http`/`https` URL on the `indexer.url` origin or an exact `grabHosts` hostname, and the signed aggregator URL MUST be at most 2048 characters. Untrusted-host drops MUST be logged once per indexer without incrementing `aggregator_indexer_errors_total`; other rejections MUST increment `invalid_response`.

#### Scenario: Upstream enclosure on foreign origin dropped
- **GIVEN** indexer `alpha` is configured with URL `https://alpha.example` and no `grabHosts` and returns an item whose enclosure URL is on `https://evil.example`
- **WHEN** a client performs a search
- **THEN** the item is dropped from the search response
- **AND** `aggregator_indexer_errors_total{indexer="alpha",reason="invalid_response"}` does not increase
- **AND** a warning reports `firstEnclosureHost` `evil.example`

#### Scenario: Upstream enclosure on grabHost kept
- **GIVEN** indexer `alpha` has `grabHosts: [downloads.alpha.example]` and returns an item whose enclosure URL is on `https://downloads.alpha.example`
- **WHEN** a client performs a search
- **THEN** the item is returned with a signed aggregator enclosure URL

#### Scenario: Oversized signed enclosure URL dropped
- **GIVEN** indexer `alpha` returns an upstream enclosure URL on its configured origin or a `grabHosts` host that would produce a signed aggregator enclosure URL longer than 2048 characters
- **WHEN** a client performs a search
- **THEN** the item is dropped from the search response
- **AND** `aggregator_indexer_errors_total{indexer="alpha",reason="invalid_response"}` increases
