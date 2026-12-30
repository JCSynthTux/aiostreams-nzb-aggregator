# aggregator-search-fanout Specification

## MODIFIED Requirements

### Requirement: Result merging and deduplication
The aggregator SHALL merge parsed upstream items and remove duplicates within a scope: per indexer by default (`aggregator.dedupAcrossIndexers: false`), or across indexers when `true`. Duplicates match on same non-empty normalized title with both sizes within ±1%, upstream GUID, or normalized upstream URL; missing size MUST NOT match by title. Winner: lowest `priority`, then indexer name, then input order.

#### Scenario: Same title deduplicated across indexers
- **GIVEN** `aggregator.dedupAcrossIndexers` is `true`, indexer `alpha` has priority 10, and indexer `beta` has priority 20
- **AND** both return the same normalized title with sizes within ±1%
- **WHEN** the aggregator merges the results
- **THEN** only one item appears in the response
- **AND** the retained item has `sourceIndexerName` `alpha`

#### Scenario: Same title with materially different sizes both kept
- **GIVEN** indexer `alpha` returns title `Movie.2024.1080p` with size 1.0 GB and indexer `beta` returns title `Movie.2024.1080p` with size 4.4 GB
- **WHEN** the aggregator merges the results
- **THEN** both items appear in the response
- **AND** neither item is removed as a duplicate

#### Scenario: Same title with sizes within one percent deduplicated
- **GIVEN** `aggregator.dedupAcrossIndexers` is `true` and indexer `alpha` with priority 10 and indexer `beta` with priority 20 return items with the same normalized title and sizes 1.000 GB and 1.005 GB (within ±1%)
- **WHEN** the aggregator merges the results
- **THEN** only one item appears in the response
- **AND** the retained item is from `alpha` due to duplicate-resolution priority

#### Scenario: Matching GUID or URL deduplicated
- **GIVEN** `aggregator.dedupAcrossIndexers` is `true` and two items share the same upstream GUID but different titles
- **WHEN** the aggregator merges the results
- **THEN** only one item with that GUID appears
- **AND** items sharing the same normalized upstream URL are likewise deduplicated

#### Scenario: Higher-priority indexer wins duplicate
- **GIVEN** `aggregator.dedupAcrossIndexers` is `true`, indexer `alpha` has priority 10, and indexer `beta` has priority 20
- **AND** both return the same normalized title with sizes within ±1%
- **WHEN** the aggregator deduplicates the items
- **THEN** the retained item has `sourceIndexerName` equal to `alpha`

#### Scenario: Default keeps the same release from two indexers as two items
- **GIVEN** `aggregator.dedupAcrossIndexers` is `false` and indexers `alpha` and `beta` return the same normalized title with sizes within ±1%
- **WHEN** the aggregator merges the results
- **THEN** both items appear in the response
- **AND** their `sourceIndexerName` values are `alpha` and `beta`

#### Scenario: Same-indexer duplicates removed by default
- **GIVEN** `aggregator.dedupAcrossIndexers` is `false` and one indexer returns two items with the same normalized title and sizes within ±1%
- **WHEN** the aggregator merges the results
- **THEN** only one of those items appears in the response

#### Scenario: Cross-indexer deduplication enabled merges with priority winner
- **GIVEN** `aggregator.dedupAcrossIndexers` is `true`, indexer `alpha` has priority 10, and indexer `beta` has priority 20
- **AND** both return the same normalized title with sizes within ±1%
- **WHEN** the aggregator merges the results
- **THEN** only one item appears in the response
- **AND** the retained item has `sourceIndexerName` `alpha`

#### Scenario: Missing size is not a duplicate even when enabled
- **GIVEN** `aggregator.dedupAcrossIndexers` is `true` and two items have the same normalized title but at least one size is missing
- **WHEN** the aggregator merges the results
- **THEN** both items appear in the response
