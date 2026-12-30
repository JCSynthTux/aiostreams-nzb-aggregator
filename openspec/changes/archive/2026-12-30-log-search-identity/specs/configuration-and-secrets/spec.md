# configuration-and-secrets Specification

## ADDED Requirements

### Requirement: Title logging configuration
The config file SHALL support `logging.logTitles` as a boolean defaulting to `false`. When `false`, search request logs MUST include only `qHash` and MUST NOT include the raw `q` title. When `true`, search request logs MUST include both `q` (the URL-decoded query value) and `qHash`. Non-boolean values MUST be rejected at startup with an error naming `logging.logTitles`.

#### Scenario: Title logging defaults to false
- **GIVEN** a valid config that omits `logging.logTitles`
- **WHEN** configuration is loaded and a client sends a search with `q=matrix`
- **THEN** `logging.logTitles` resolves to `false`
- **AND** the request log contains `qHash` but no raw `q` or `matrix` title text

#### Scenario: True logs the raw title
- **GIVEN** a config with `logging.logTitles: true`
- **WHEN** a client sends a search with `q=The%20Sopranos`
- **THEN** the request log contains `q` equal to `The Sopranos` and the matching `qHash`

#### Scenario: Non-boolean title logging rejected
- **GIVEN** a config with `logging.logTitles` set to a non-boolean such as `"yes"` or `1`
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code
- **AND** the error names `logging.logTitles` without exposing secrets
