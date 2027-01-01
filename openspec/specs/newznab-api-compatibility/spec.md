# newznab-api-compatibility Specification

## Purpose

Defines the externally visible Newznab-compatible HTTP API that AIOStreams and other clients rely on: authentication, capabilities advertisement, search request handling, response item mapping, pagination, and Newznab XML error responses.

## Requirements

### Requirement: Client API key authentication
All `/api` requests SHALL authenticate with a client API key from the `apikey` query parameter or `X-Api-Key` header, matched against `auth.apiKeys` using constant-time comparison. The query `apikey` is authoritative when present and MUST NOT fall through to the header on mismatch. Invalid or missing credentials MUST return HTTP 401 with Newznab XML `<error code="100" description="Incorrect user credentials"/>`.

#### Scenario: Valid query API key accepted
- **GIVEN** a configured client key `k1`
- **WHEN** a client sends `GET /api?t=caps&apikey=k1`
- **THEN** the request is authenticated and processed
- **AND** no credentials error is returned

#### Scenario: Valid header API key accepted
- **GIVEN** a configured client key `k1`
- **WHEN** a client sends `GET /api?t=caps` with the header `X-Api-Key: k1`
- **THEN** the request is authenticated and processed

#### Scenario: Invalid query key does not fall back to header
- **GIVEN** a configured client key `k1`
- **WHEN** a client sends `GET /api?t=caps&apikey=wrong` with the header `X-Api-Key: k1`
- **THEN** the response has HTTP status 401 with Newznab XML error code 100

#### Scenario: Missing or invalid API key rejected
- **WHEN** a client sends `GET /api?t=movie&q=matrix` without an API key
- **THEN** the response has HTTP status 401
- **AND** the body is Newznab XML with error code 100 and description "Incorrect user credentials"

### Requirement: Supported search request types
The aggregator SHALL accept `GET /api` requests with `t=movie`, `t=tvsearch`, and `t=search` as searches. `t=caps` and `t=get` are handled by dedicated requirements. A missing or unsupported `t` value MUST return HTTP 400 with Newznab XML error code 200.

#### Scenario: Supported search types accepted
- **WHEN** a client sends an authenticated `GET /api` request with `t=movie`, `t=tvsearch`, or `t=search`
- **THEN** the request is treated as a search and dispatched to the search fan-out flow

#### Scenario: Unknown search type rejected
- **GIVEN** a valid client API key
- **WHEN** a client sends `GET /api?t=music&apikey=<valid>`
- **THEN** the response has HTTP status 400
- **AND** the body is Newznab XML with error code 200

#### Scenario: Missing search type rejected
- **GIVEN** a valid client API key
- **WHEN** a client sends `GET /api?apikey=<valid>`
- **THEN** the response has HTTP status 400
- **AND** the body is Newznab XML with error code 200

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

### Requirement: Search pagination parameters
Search requests SHALL interpret `limit` and `offset` as non-negative integers. Missing `limit` defaults to 100 and missing `offset` defaults to 0. A `limit` larger than `aggregator.maxResults` MUST be clamped to the maximum, and an `offset` at or beyond the maximum yields an empty result set. Malformed, negative, or non-integer values MUST return HTTP 400 with Newznab error code 200.

#### Scenario: Default pagination applied
- **GIVEN** a search request omitting `limit` and `offset`
- **WHEN** the aggregator queries upstream indexers
- **THEN** the effective limit is 100 and the effective offset is 0

#### Scenario: Malformed pagination rejected
- **GIVEN** a valid client API key
- **WHEN** a client sends `GET /api?t=movie&q=matrix&limit=-5&apikey=<valid>`
- **THEN** the response has HTTP status 400
- **AND** the body is Newznab XML with error code 200

### Requirement: Search response item field mapping
Search responses SHALL be Newznab RSS XML with one `<item>` per result. Items MUST pass through upstream `title`, `guid`, `comments`, `pubDate`, `size`, `enclosure`, `usenetdate`/`language`/`subs`/`poster`, and include a `<link>` equal to the enclosure grab URL. Language inference adds `language`/`subs` and provenance attrs without overriding upstream data; title normalisation may rewrite `title` with `aggregatorTitle*` provenance attrs when enabled.

#### Scenario: Upstream item fields preserved
- **GIVEN** an upstream indexer returns an item with title, guid, comments, pubDate, size, enclosure, and `usenetdate`, `language`, `subs`, `poster` attributes
- **WHEN** the aggregator returns search results
- **THEN** the response item contains the same title, guid, comments, pubDate, size, and enclosure length
- **AND** the response item contains `newznab:attr` entries for `usenetdate`, `language`, `subs`, and `poster` with the upstream values

#### Scenario: Upstream item missing optional fields
- **GIVEN** an upstream indexer returns an item with only title, guid, and an enclosure URL
- **WHEN** the aggregator returns search results
- **THEN** the response item is emitted successfully without the missing optional fields
- **AND** the response remains valid XML

#### Scenario: Each item has a per-item link equal to its enclosure URL
- **GIVEN** an upstream indexer returns two items with distinct enclosure URLs
- **WHEN** the aggregator emits search results
- **THEN** each `<item>` includes a `<link>` element
- **AND** each `<link>` equals that item's `<enclosure url="...">` value
- **AND** the two links are distinct

#### Scenario: Inferred language attributes emitted when enabled
- **GIVEN** `aggregator.languageInference.enabled: true` and an upstream item with title `Movie.2024.GERMAN.DL.1080p` and no `language` attribute
- **WHEN** the aggregator returns the search result
- **THEN** the item includes `newznab:attr` `language` with value `German,English`
- **AND** includes `aggregatorLanguageSource` `regex`, `aggregatorLanguageConfidence` `high`, and `aggregatorLanguageMatched` containing the matched marker

#### Scenario: Upstream language attribute not overridden
- **GIVEN** `aggregator.languageInference.enabled: true` and an upstream item with `language` `French` and a title containing `GERMAN.DL`
- **WHEN** the aggregator returns the search result
- **THEN** the item's `language` attribute remains `French`
- **AND** no inferred `language`, `subs`, or provenance attributes are added

#### Scenario: Normalised title emitted when title normalisation is enabled
- **GIVEN** `aggregator.titleNormalisation.enabled: true` and an upstream item titled `Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K`
- **WHEN** the aggregator returns the search result
- **THEN** the item `<title>` is `Breaking.Bad.S01E01.German.EAC3.5.1.DL.2160p.WEB.SDR.HEVC-NIMA4K`
- **AND** the item includes `aggregatorTitleNormalised` `true` and `aggregatorTitleRewrites` `EAC3D→EAC3;+5.1`

#### Scenario: Original title preserved when title normalisation is disabled
- **GIVEN** `aggregator.titleNormalisation.enabled: false` (default) and an upstream item titled `Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K`
- **WHEN** the aggregator returns the search result
- **THEN** the item `<title>` is the original upstream title
- **AND** no `aggregatorTitle*` attributes are present

#### Scenario: Title normalisation and language inference compose
- **GIVEN** both language inference and title normalisation enabled and an upstream item titled `Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K` with no `language` attribute
- **WHEN** the aggregator returns the search result
- **THEN** the item includes `language` `German,English`
- **AND** the emitted title is `Breaking.Bad.S01E01.German.EAC3.5.1.DL.2160p.WEB.SDR.HEVC-NIMA4K`

#### Scenario: Inference disabled leaves item attributes unchanged
- **GIVEN** `aggregator.languageInference.enabled: false` (default)
- **WHEN** the aggregator returns an item whose title contains language markers and has no upstream `language` attribute
- **THEN** the item contains no `language`, `subs`, or `aggregatorLanguage*` attributes

### Requirement: Search response XML text and guid semantics
Emitted `guid` elements MUST carry `isPermaLink="true"` when the value is an absolute `http`/`https` URL and `isPermaLink="false"` otherwise. XML-illegal control characters (all except tab, LF, and CR) MUST be stripped from all text content and attribute values.

#### Scenario: Guid perma-link flag reflects URL shape
- **GIVEN** upstream items whose `guid` values are an absolute URL `https://alpha.example/details/1` and a non-URL identifier `abc-123`
- **WHEN** the aggregator emits search results
- **THEN** the URL guid is emitted with `isPermaLink="true"`
- **AND** the non-URL guid is emitted with `isPermaLink="false"`

#### Scenario: XML-illegal control characters stripped
- **GIVEN** an upstream item whose title and attribute value contain control characters such as `\u0000` or `\u0007` plus allowed tab, LF, and CR characters
- **WHEN** the aggregator emits the search result
- **THEN** the illegal control characters are removed from text content and attribute values
- **AND** tab, LF, and CR characters are preserved

### Requirement: Upstream XML parsing and text fidelity
The aggregator SHALL parse upstream Newznab RSS using `fast-xml-parser` configured with `processEntities: true`, `htmlEntities: false`, `parseTagValue: false`, and `isArray: ["item"]`. Upstream text MUST be decoded once on parse and escaped once on output so that `&amp;`, `<`, CDATA sections, and numeric entities round-trip to a single correct `&amp;` or `<` in the response XML without double escaping. A feed containing exactly one `<item>` MUST yield one result.

#### Scenario: Title with entities and CDATA round-trips without double escaping
- **GIVEN** an upstream feed contains item titles with `&amp;`, `&lt;`, a `<![CDATA[...]]>` section, and a numeric entity such as `&#38;`
- **WHEN** the aggregator parses the feed and emits the search response
- **THEN** each title decodes once and escapes once so the output contains a single correct `&amp;` or `<` for each entity
- **AND** no output title contains `&amp;amp;` or `&amp;lt;`

#### Scenario: Single-item feed yields one result
- **GIVEN** an upstream feed contains exactly one `<item>` element
- **WHEN** the aggregator parses the feed and emits the search response
- **THEN** the parser returns an array of one item
- **AND** the search response contains one result

### Requirement: Source indexer attribution attribute
Every returned search item SHALL include a `newznab:attr` entry named `sourceIndexerName` whose value is the configured name of the indexer that supplied the item. Other upstream `newznab:attr` entries, including `hydraIndexerName` and `prowlarrindexer` when present, MUST be preserved verbatim.

#### Scenario: Attribution added to result
- **GIVEN** enabled indexer `nzbgeek` supplies a result
- **WHEN** the aggregator returns that result in its search response
- **THEN** the item includes `newznab:attr` with `name="sourceIndexerName"` and `value="nzbgeek"`

#### Scenario: Existing attributes preserved
- **GIVEN** an upstream item includes custom attribute `newznab:attr name="prowlarrindexer" value="upstream-name"`
- **WHEN** the aggregator returns that item
- **THEN** the response item includes the `prowlarrindexer` attribute with its upstream value
- **AND** the response item includes the aggregator's `sourceIndexerName` attribute

### Requirement: Enclosure URLs target the aggregator
Each search result enclosure URL MUST point to the aggregator's own `/api?t=get` endpoint with a signed opaque token, carried in both the `guid` and `id` query parameters, and the requesting client's URI-component-encoded `apikey`, never directly to the upstream indexer URL. The enclosure `type` MUST contain the substring `nzb`, defaulting to `application/x-nzb` when the upstream type is missing or lacks `nzb`.

#### Scenario: Enclosure URL rewritten
- **GIVEN** `server.publicBaseUrl` is `https://nzb.example.com` and the caller authenticated with key `k1`
- **WHEN** a result from upstream indexer `alpha` is returned
- **THEN** its enclosure URL starts with `https://nzb.example.com/api?t=get&guid=`
- **AND** the enclosure URL contains `apikey=k1`
- **AND** the enclosure URL does not contain the upstream host or upstream API key

#### Scenario: Caller API key encoded in enclosure URL
- **GIVEN** `server.publicBaseUrl` is `https://nzb.example.com` and the caller authenticated with key `k+1&2`
- **WHEN** the aggregator emits an enclosure URL
- **THEN** the URL contains `apikey=k%2B1%262`
- **AND** the raw `&` character is not present inside the `apikey` value

#### Scenario: Enclosure URL carries a stable per-item id token
- **GIVEN** two results from upstream indexers are returned
- **WHEN** the aggregator emits their enclosure URLs
- **THEN** each URL's `id` query parameter equals its `guid` query parameter
- **AND** the two URLs have different `id` values

#### Scenario: Non-NZB enclosure type normalised
- **GIVEN** an upstream item has enclosure type `application/octet-stream`
- **WHEN** the aggregator returns that item
- **THEN** the enclosure type is `application/x-nzb`
- **AND** the enclosure type contains `nzb`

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

### Requirement: Search response envelope
Search responses SHALL be RSS 2.0 XML in the Newznab namespace with `<newznab:response offset="..." total="..."/>` as a child of `<channel>`. `offset` MUST equal the requested offset; `total` MUST equal `mergedUniqueCount + remainingUpstream` per `aggregator-search-fanout` (potentially exceeding `maxResults`). Empty results yield valid RSS with zero items and total 0.

#### Scenario: Envelope reports offset and total
- **GIVEN** a search with `offset=2&limit=1` over three merged deduplicated results
- **WHEN** the aggregator responds
- **THEN** the response contains one item
- **AND** `newznab:response` reports `offset="2"` and `total="3"`

#### Scenario: Response element is child of channel
- **GIVEN** a valid search with at least one result
- **WHEN** the aggregator emits RSS XML
- **THEN** `<newznab:response>` appears as a child of `<channel>`
- **AND** placing it after the `<item>` elements is allowed

#### Scenario: Empty result set is valid XML
- **GIVEN** all enabled indexers return zero items or fail
- **WHEN** the aggregator responds to a valid search
- **THEN** the response is HTTP 200 with valid RSS XML containing zero items
- **AND** `newznab:response` reports `total="0"`

#### Scenario: Envelope total includes unfetched upstream rows
- **GIVEN** an indexer reports upstream total 200 but paging stops after fetching 100 unique rows
- **WHEN** the aggregator responds
- **THEN** the response contains 100 items with `limit=1000` sliced from fetched rows
- **AND** `newznab:response` reports `total="200"`

### Requirement: Newznab XML error format
All error responses on `/api` SHALL be Newznab XML with an XML declaration and a single `<error code="..." description="..."/>` element. Authentication failures use code 100, missing or invalid parameters use code 200, and grab or upstream failures use code 900. Error responses MUST NOT return HTML or JSON bodies.

#### Scenario: Error body uses Newznab XML
- **GIVEN** a valid client API key
- **WHEN** a client sends `GET /api?t=unknown&apikey=<valid>`
- **THEN** the response body starts with an XML declaration and contains `<error code="200"`
- **AND** the response content type indicates XML
- **AND** the body is not HTML or JSON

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
