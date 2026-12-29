# metrics Specification

## MODIFIED Requirements

### Requirement: Indexer error metrics
The aggregator SHALL expose `aggregator_indexer_errors_total{indexer,reason}` with `reason` limited to `timeout`, `network`, `http_status`, or `invalid_response`. Each failed upstream request MUST increment one matching reason. Oversized signed grab URL rejections MUST increment `invalid_response`. Enclosure-host drops not matching the indexer origin or `grabHosts` MUST NOT increment the counter.

#### Scenario: HTTP status error counted
- **GIVEN** indexer `alpha` returns HTTP 503 to an upstream request
- **WHEN** the aggregator classifies the failure
- **THEN** `aggregator_indexer_errors_total{indexer="alpha",reason="http_status"}` increases by 1

#### Scenario: Invalid response error counted
- **GIVEN** indexer `beta` returns unparseable XML or a Newznab `<error>` document
- **WHEN** the aggregator classifies the failure
- **THEN** `aggregator_indexer_errors_total{indexer="beta",reason="invalid_response"}` increases by 1
- **AND** no `reason` label value outside the four allowed values is emitted

#### Scenario: Rejected mapping item counted as invalid response
- **GIVEN** indexer `alpha` returns an item whose enclosure URL would produce an oversized signed grab URL
- **WHEN** the aggregator drops the item during mapping
- **THEN** `aggregator_indexer_errors_total{indexer="alpha",reason="invalid_response"}` increases by 1

#### Scenario: Host-rejected mapping item not counted as invalid response
- **GIVEN** indexer `alpha` has no `grabHosts` and returns an item whose enclosure URL is on an untrusted host
- **WHEN** the aggregator drops the item during mapping
- **THEN** `aggregator_indexer_errors_total` is not incremented for `alpha`
