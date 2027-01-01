# easynews-provider Specification

## MODIFIED Requirements

### Requirement: EasyNews result mapping
The aggregator SHALL map each EasyNews row onto a search result item: the title is the row's filename and extension — the release's actual file name — or its release subject when it carries no filename; the identifier is the row's identifier; the publication date is the row's published timestamp. The aggregator SHALL drop, not fail the search on, rows whose identifier or extension cannot be parsed, whose download signature is missing, and rows without a usable title, and MUST count them.

#### Scenario: Valid row mapped to a search result item
- **GIVEN** the EasyNews service returns a row with a subject, an identifier, an extension, and a timestamp
- **WHEN** the aggregator maps the response
- **THEN** one search result item is produced with that title, identifier, and publication date
- **AND** the item participates in the normal merge, deduplication, and ordering rules

#### Scenario: Unparsable row is dropped without failing the search
- **GIVEN** the EasyNews service returns one valid row and one row whose identifier or extension cannot be parsed
- **WHEN** the aggregator maps the response
- **THEN** only the valid row becomes a search result item
- **AND** the indexer is still treated as a successful upstream request
- **AND** the dropped row count increases by 1

#### Scenario: Item title uses the posting filename
- **GIVEN** an EasyNews row whose release subject is an opaque identifier and whose filename is a release name
- **WHEN** the aggregator maps the response
- **THEN** the item title is that filename with its extension
- **AND** the item title does not contain the opaque subject

#### Scenario: Release subject is used when the row carries no filename
- **GIVEN** an EasyNews row with no filename of its own
- **WHEN** the aggregator maps the response
- **THEN** the item title is the row's release subject

#### Scenario: Release markers in the filename are visible in the item title
- **GIVEN** an EasyNews row whose filename contains `German.DL` and whose release subject is an opaque identifier
- **WHEN** the aggregator maps the response
- **THEN** the item title contains `German` and `DL`

### Requirement: EasyNews season and episode matching
For a television search the aggregator SHALL construct EasyNews queries that account for the requested season and episode, including the `SxxEyy` form, the compact `1x02` form, and absolute episode numbering, and SHALL accept a returned row only when the row's item title — the row's filename with its extension, or its release subject when the row has no filename — matches the requested season and episode.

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
