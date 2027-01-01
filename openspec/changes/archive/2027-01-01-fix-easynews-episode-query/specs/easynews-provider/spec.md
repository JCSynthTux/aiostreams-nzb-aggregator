# easynews-provider Specification

## MODIFIED Requirements

### Requirement: EasyNews season and episode matching
For a television search the aggregator SHALL construct EasyNews queries for the requested season and episode — the `SxxEyy` form, compact `1x02` form, and absolute episode numbering — and SHALL accept a returned row only when its item title — filename with extension, or the release subject when none — matches the requested season and episode. The episode forms MUST be joined by an alternation operator the EasyNews search interprets; otherwise results collapse and yield no episode-matching rows.

#### Scenario: Season and episode are part of the query
- **GIVEN** a client searches for a series with a season and an episode
- **WHEN** the aggregator queries the EasyNews service
- **THEN** the query includes the requested season and episode in the supported forms

#### Scenario: Row for a different episode is rejected
- **GIVEN** a client searches for season one episode two and the EasyNews service returns a row for season one episode three
- **WHEN** the aggregator maps the response
- **THEN** that row does not become a search result item

#### Scenario: Absolute episode numbering matches the requested episode
- **GIVEN** a client searches for a series episode and the EasyNews service returns a row numbered with absolute episode numbering
- **WHEN** the aggregator maps the response
- **THEN** that row becomes a search result item when its episode matches the requested one

#### Scenario: Episode is matched against the posting filename
- **GIVEN** an EasyNews row whose filename contains `S02E02` and whose release subject is an opaque identifier
- **WHEN** the aggregator matches the row against a requested season and episode
- **THEN** the row matches

#### Scenario: Row for a different episode is rejected on its filename
- **GIVEN** a client searches for season two episode two and an EasyNews row's filename contains `S02E03`
- **WHEN** the aggregator maps the response
- **THEN** that row does not become a search result item

#### Scenario: Episode-scoped search returns episode-matching rows
- **GIVEN** a client searches for a series with a season and an episode
- **WHEN** the aggregator queries the EasyNews service
- **THEN** the response contains rows matching the requested season and episode
- **AND** the response is not collapsed to a single unrelated row

#### Scenario: Episode forms are joined with an alternation the service interprets
- **GIVEN** a client searches for a series with a season and an episode
- **WHEN** the aggregator builds the EasyNews query
- **THEN** the enumerated episode forms are joined by the service's alternation operator rather than by the word `OR`
