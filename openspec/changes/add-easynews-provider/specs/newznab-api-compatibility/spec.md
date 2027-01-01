# newznab-api-compatibility Specification

## MODIFIED Requirements

### Requirement: Search parameter forwarding
On searches the aggregator SHALL forward only supported non-empty parameters: `t`, `q`, `imdbid`, `tmdbid`, `tvdbid`, `season`, `ep`, `year`, `cat`, `limit`, `offset`, and `extended`. The client search type `t` (`movie`, `tvsearch`, or `search`) MUST be forwarded. Empty values MUST NOT be forwarded. Category defaults follow `aggregator-search-fanout`; the client `apikey` and unsupported parameters MUST NOT be forwarded. A Newznab-style provider is bound by this requirement.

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

### Requirement: Extended attribute always forwarded
For every search request, the aggregator SHALL send `extended=1` to each upstream indexer that uses Newznab query parameters regardless of whether the client supplied `extended`, supplied `extended=0`, or omitted it.

#### Scenario: Extended defaults to one
- **GIVEN** a search request without an `extended` parameter
- **WHEN** the aggregator queries an enabled indexer
- **THEN** the upstream request includes `extended=1`

#### Scenario: Client extended value overridden
- **GIVEN** a search request with `extended=0`
- **WHEN** the aggregator queries an enabled indexer
- **THEN** the upstream request includes `extended=1` and does not include `extended=0`

### Requirement: Capabilities document
`GET /api?t=caps` SHALL return Newznab capabilities XML locally without querying upstream indexers. It MUST advertise `server.name`, limits `max = min(aggregator.maxResults, Σ enabled maxUpstreamLimit × maxUpstreamPages)` with default 100, available `movie`/`tvsearch`/`search` modes with supported parameters, and the standard 22-id Newznab movie and TV category tree (see scenarios). A provider that manages its own paging contributes its own achievable depth in place of that product.

#### Scenario: Caps document describes the aggregator
- **GIVEN** `server.name` is `My Aggregator` and the achievable paging depth is 500
- **WHEN** a client requests `GET /api?t=caps&apikey=<valid>`
- **THEN** the response is Newznab caps XML with server title `My Aggregator`
- **AND** it advertises `movie`, `tvsearch`, and `search` as available search modes
- **AND** it advertises movie and TV categories including 2000 and 5000
- **AND** the limits section reports maximum 500 and default 100

#### Scenario: Caps does not contact indexers
- **GIVEN** enabled indexers are unreachable
- **WHEN** a client requests `GET /api?t=caps&apikey=<valid>`
- **THEN** the response is HTTP 200 with the caps XML
- **AND** no upstream indexer request is made

#### Scenario: Caps lists the standard TV and movie categories
- **GIVEN** a client requests `GET /api?t=caps&apikey=<valid>`
- **WHEN** the category tree is inspected
- **THEN** `5010` is `TV/WEB-DL` and `5020` is `TV/Foreign`
- **AND** `5060` is `TV/Sport`, `5070` is `TV/Anime`, `5080` is `TV/Documentary`, and `5090` is `TV/x265`
- **AND** movie subcategories `2070` (`Movies/DVD`), `2080` (`Movies/WEB-DL`), and `2090` (`Movies/x265`) are listed

#### Scenario: Caps limits max reports achievable paging depth
- **GIVEN** `aggregator.maxResults` is 1000, `aggregator.maxUpstreamPages` is 2, three enabled indexers have `maxUpstreamLimit: 100`, and one disabled indexer has `maxUpstreamLimit: 100`
- **WHEN** a client requests `GET /api?t=caps&apikey=<valid>`
- **THEN** the limits section reports `max="600"` (three enabled indexers × 100 × 2; the disabled indexer is excluded)
- **AND** the default remains 100

#### Scenario: Caps max is capped by aggregator.maxResults
- **GIVEN** `aggregator.maxResults` is 500 and the paging depth of enabled indexers exceeds 500
- **WHEN** a client requests `GET /api?t=caps&apikey=<valid>`
- **THEN** the limits section reports `max="500"`

### Requirement: Upstream enclosure origin and length validation
During mapping, an enclosure URL MUST be an absolute `http`/`https` URL on the `indexer.url` origin or an exact `grabHosts` hostname, and the signed aggregator URL MUST be at most 2048 characters. Untrusted-host drops MUST be logged once per indexer without incrementing `aggregator_indexer_errors_total`; other rejections MUST increment `invalid_response`. This applies to a provider that supplies an upstream enclosure URL.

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

## ADDED Requirements

### Requirement: Provider-scoped search parameter forwarding
A provider that does not use Newznab query parameters MUST receive the search kind and the applicable search terms in the provider's own parameter set instead of Newznab query parameters, and MUST NOT receive the Newznab-only parameters. Such a provider MUST NOT receive the client `apikey`.

#### Scenario: Non-Newznab provider receives its own parameters
- **GIVEN** an indexer whose provider does not use Newznab query parameters
- **WHEN** a client sends a search
- **THEN** the upstream request carries the search kind and the applicable search terms in the provider's own parameter set
- **AND** the upstream request carries no Newznab-only parameter

#### Scenario: Non-Newznab provider does not receive the client key
- **GIVEN** an indexer whose provider does not use Newznab query parameters
- **WHEN** a client sends a search
- **THEN** the upstream request does not carry the client `apikey`
