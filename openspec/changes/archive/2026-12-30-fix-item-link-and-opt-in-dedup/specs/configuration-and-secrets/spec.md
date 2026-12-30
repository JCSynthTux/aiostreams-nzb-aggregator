# configuration-and-secrets Specification

## ADDED Requirements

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
