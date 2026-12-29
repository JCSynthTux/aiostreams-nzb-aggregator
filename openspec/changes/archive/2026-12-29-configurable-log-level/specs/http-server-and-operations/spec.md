# http-server-and-operations Specification

## MODIFIED Requirements

### Requirement: Log level filtering
The aggregator SHALL resolve the log level from `logging.level` in the config file (default `info`), and the `LOG_LEVEL` environment variable, when set and non-empty, MUST override it. Accepted values are `debug`, `info`, `warn`, and `error`. Log lines below the configured severity MUST be suppressed. Invalid values in either source MUST fail startup with a clear error.

#### Scenario: Warn level suppresses info request logs
- **GIVEN** the service starts with `LOG_LEVEL=warn`
- **WHEN** a client sends a successful request that would log at `info`
- **THEN** no `info`-level request log line is emitted
- **AND** warning or error events are still emitted as JSON

#### Scenario: Config log level suppresses info request logs
- **GIVEN** the service starts with `logging.level: warn` and `LOG_LEVEL` unset
- **WHEN** a client sends a successful request that would log at `info`
- **THEN** no `info`-level request log line is emitted
- **AND** warning or error events are still emitted as JSON

#### Scenario: Environment overrides config log level
- **GIVEN** `logging.level: debug` and `LOG_LEVEL=error`
- **WHEN** configuration is loaded
- **THEN** the resolved log level is `error`

#### Scenario: Invalid config log level aborts startup
- **GIVEN** `logging.level: verbose` in the config file
- **WHEN** the service starts
- **THEN** startup fails with a non-zero exit code and an error naming `logging.level`

#### Scenario: Invalid log level aborts startup
- **GIVEN** `LOG_LEVEL=verbose` in the environment
- **WHEN** the service starts
- **THEN** startup fails with a non-zero exit code and an error naming `LOG_LEVEL`
