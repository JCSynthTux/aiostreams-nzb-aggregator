# configuration-and-secrets Specification

## ADDED Requirements

### Requirement: Paging configuration
The config file SHALL support `aggregator.maxUpstreamPages` (integer 1–3, default 2) and `aggregator.pagingBudgetMs` (positive integer, default 2500). Omitted values MUST use defaults; invalid types or values MUST be rejected at startup naming the offending field without exposing secrets.

#### Scenario: Paging settings default when omitted
- **GIVEN** a valid config that omits `aggregator.maxUpstreamPages` and `aggregator.pagingBudgetMs`
- **WHEN** configuration is loaded
- **THEN** `aggregator.maxUpstreamPages` is 2
- **AND** `aggregator.pagingBudgetMs` is 2500

#### Scenario: Configured paging settings accepted
- **GIVEN** a config with `aggregator.maxUpstreamPages: 3` and `aggregator.pagingBudgetMs: 1200`
- **WHEN** configuration is loaded
- **THEN** `aggregator.maxUpstreamPages` is 3
- **AND** `aggregator.pagingBudgetMs` is 1200

#### Scenario: Invalid paging settings rejected
- **GIVEN** a config with `aggregator.maxUpstreamPages` set to `0`, `4`, `-1`, `1.5`, or `"2"`, or `aggregator.pagingBudgetMs` set to `0`, `-1`, `1.5`, or `"2500"`
- **WHEN** the service tries to start
- **THEN** startup fails with a non-zero exit code
- **AND** the error names the invalid `aggregator.maxUpstreamPages` or `aggregator.pagingBudgetMs` field without exposing secrets
