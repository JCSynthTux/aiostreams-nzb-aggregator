# configuration-and-secrets Specification

## ADDED Requirements

### Requirement: Language inference configuration
The config file SHALL support `aggregator.languageInference.enabled` as a strict boolean defaulting to `false` and `aggregator.languageInference.minConfidence` as one of `high` or `medium` defaulting to `high`. Omitted values MUST use their defaults. Invalid types or values MUST be rejected at startup with an error naming the offending `aggregator.languageInference.*` field without exposing secrets.

#### Scenario: Language inference defaults to disabled with high confidence
- **GIVEN** a valid config that omits `aggregator.languageInference`
- **WHEN** configuration is loaded
- **THEN** `aggregator.languageInference.enabled` is `false`
- **AND** `aggregator.languageInference.minConfidence` is `high`

#### Scenario: Enabled with medium confidence accepted
- **GIVEN** a config with `aggregator.languageInference: { enabled: true, minConfidence: medium }`
- **WHEN** configuration is loaded
- **THEN** `aggregator.languageInference.enabled` is `true`
- **AND** `aggregator.languageInference.minConfidence` is `medium`

#### Scenario: Invalid language inference setting rejected
- **GIVEN** a config with `aggregator.languageInference.enabled: "yes"` or `aggregator.languageInference.minConfidence: low`
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code
- **AND** the error names the invalid `aggregator.languageInference` field without exposing secrets
