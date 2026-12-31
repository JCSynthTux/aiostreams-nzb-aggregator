# configuration-and-secrets Specification

## ADDED Requirements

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
