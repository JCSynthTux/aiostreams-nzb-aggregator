# nzb-grab-proxy Specification

## MODIFIED Requirements

### Requirement: Mapping-time enclosure origin and length validation
During search mapping the aggregator SHALL accept an upstream enclosure URL only if it resolves to an absolute `http`/`https` URL on the `indexer.url` origin or a hostname in `indexer.grabHosts`, and the signed grab URL is at most 2048 characters. Untrusted-host drops MUST be logged as one aggregated warning (`droppedItems`, `firstEnclosureHost`) with no `invalid_response` metric; other rejections MUST increment that metric.

#### Scenario: Enclosure on foreign host rejected during mapping
- **GIVEN** indexer `alpha` is configured with URL `https://alpha.example` and no `grabHosts` and returns an item whose enclosure URL is `https://evil.example/nzb`
- **WHEN** a client performs a search
- **THEN** the item is dropped from the search response
- **AND** a warning includes `droppedItems` and `firstEnclosureHost` `evil.example`
- **AND** `aggregator_indexer_errors_total{indexer="alpha",reason="invalid_response"}` does not increase

#### Scenario: Enclosure on configured grabHost accepted and signed
- **GIVEN** indexer `alpha` is configured with URL `https://alpha.example` and `grabHosts: [downloads.alpha.example]` and returns an item whose enclosure URL is `https://downloads.alpha.example/nzb/1`
- **WHEN** a client performs a search
- **THEN** the item is included in the search response with a signed aggregator grab URL
- **AND** the grab token payload targets `https://downloads.alpha.example/nzb/1`

#### Scenario: Oversized signed grab URL rejected during mapping
- **GIVEN** an upstream enclosure URL on the configured indexer origin or a `grabHosts` host would produce a signed aggregator grab URL longer than 2048 characters
- **WHEN** a client performs a search
- **THEN** the item is dropped from the search response
- **AND** `aggregator_indexer_errors_total{indexer="alpha",reason="invalid_response"}` increases by 1

### Requirement: Grab-time target validation and redirect containment
At grab time the signed target and every redirect hop (maximum three) MUST be re-validated for `http`/`https` scheme and trust against the indexer origin plus `grabHosts`, using `redirect: "manual"`. Any untrusted or non-HTTP(S) redirect MUST abort with HTTP 500, Newznab code 900 (`invalid_response`), without leaking the injected `apikey`.

#### Scenario: Signed target on foreign origin rejected at grab time
- **GIVEN** a valid signed token for indexer `alpha` whose target URL origin differs from `alpha`'s configured origin and is not in `grabHosts`
- **WHEN** a client requests the grab link
- **THEN** the response has HTTP status 400 with Newznab XML error code 900
- **AND** no upstream fetch is made

#### Scenario: Signed target on configured grabHost accepted at grab time
- **GIVEN** a valid signed token for indexer `alpha` whose target URL is on a hostname in `alpha`'s `grabHosts`
- **WHEN** a client requests the grab link
- **THEN** the upstream fetch is issued to that host with `alpha`'s configured API key

#### Scenario: Cross-origin redirect rejected with no apikey leaked
- **GIVEN** a valid signed grab target on the same origin as indexer `alpha` and the upstream responds with HTTP 302 to `Location: https://evil.example/nzb`
- **WHEN** a client requests the grab link
- **THEN** the response has HTTP status 500 with Newznab XML error code 900
- **AND** no request is sent to `evil.example`
- **AND** `alpha`'s injected `apikey` is not leaked to any untrusted target

#### Scenario: Redirect to configured grabHost followed
- **GIVEN** a valid signed grab target on the indexer origin and the upstream responds with HTTP 302 to a hostname listed in `grabHosts`
- **WHEN** a client requests the grab link
- **THEN** the redirect is followed with `alpha`'s configured `apikey`

#### Scenario: Same-origin redirect followed
- **GIVEN** a valid signed grab target on indexer `alpha` and the upstream responds with HTTP 302 to `Location: /nzb/redirected.nzb` on the same origin
- **WHEN** a client requests the grab link
- **THEN** the aggregator follows the redirect to the same-origin URL with `alpha`'s configured `apikey`
- **AND** the NZB response is streamed with HTTP status 200 and `Content-Type: application/x-nzb`
