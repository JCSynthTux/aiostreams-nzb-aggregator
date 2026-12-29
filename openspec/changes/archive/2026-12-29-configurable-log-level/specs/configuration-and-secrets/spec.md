# configuration-and-secrets Specification

## ADDED Requirements

### Requirement: Logging configuration schema
The config file SHALL support a top-level `logging` object with `level` set to one of `debug`, `info`, `warn`, or `error`, defaulting to `info`. Invalid values or types MUST be rejected at startup with an error naming `logging.level` and the allowed values.

#### Scenario: Default log level applied when omitted
- **GIVEN** a valid config that omits `logging`
- **WHEN** configuration is loaded
- **THEN** the resolved log level is `info`

#### Scenario: Invalid logging level rejected
- **GIVEN** a config with `logging.level: verbose` or a non-string value
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code
- **AND** the error names `logging.level` and the allowed values without exposing secrets
