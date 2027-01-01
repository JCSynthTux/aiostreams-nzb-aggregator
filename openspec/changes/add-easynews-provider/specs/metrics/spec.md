# metrics Specification

## ADDED Requirements

### Requirement: Provider-scoped metric families
Metrics introduced for a provider MUST use only the documented label names and values, and MUST be pre-registered at startup for every configured indexer. A provider's own state, such as a source that has stopped being queried after repeated failures, MUST be exposed with the `indexer` label alone and MUST NOT introduce a new label name.

#### Scenario: Provider state metric uses only the indexer label
- **GIVEN** an indexer whose provider has stopped being queried after repeated failures
- **WHEN** a client scrapes `/metrics`
- **THEN** that provider's state metric is exposed with the `indexer` label
- **AND** the metric carries no other label

#### Scenario: Provider metrics are pre-registered
- **GIVEN** a fresh process with a configured provider indexer
- **WHEN** a client scrapes `/metrics` before any request
- **THEN** the provider's metric families exist at 0 for that indexer
