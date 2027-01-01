# Proposal

## Why

The EasyNews provider builds a television query by joining the season-and-episode forms with the word `OR`. The EasyNews search has no `OR` operator: it treats the word as literal text, so the whole query collapses to a single unrelated row. Measured against the live service, a plain title query returns 1821 results, the same query with a pipe-separated alternation returns 1191, and the same query with `OR` returns 1.

The effect is that EasyNews contributes nothing to any episode-scoped search. A live comparison of the aggregator's own responses for the same title shows 604 EasyNews results in a plain search and 0 in the equivalent search carrying a season and an episode, while the Newznab indexers return results in both. Any client that searches per episode — the normal case for a series — therefore never sees an EasyNews result at all.

The service's alternation operator is the pipe character. The reference implementations use it, and one of them carries a source comment about the alternation group being broken by phrasing.

## What Changes

- **Correct alternation operator:** the season-and-episode forms are joined with the operator the EasyNews search interprets, so an episode-scoped query returns the rows for that episode instead of collapsing.
- **A behavioural guarantee:** the constructed query must be one the service interprets as an alternation, so that an episode-scoped search returns episode-matching rows rather than none.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `easynews-provider`: the season-and-episode query must use an alternation the EasyNews search interprets, and an episode-scoped search must return episode-matching rows.

## Impact

- **Search results:** television searches carrying a season and an episode begin returning EasyNews rows, which currently never appear. The same rows are then filtered against the requested episode, so only matching rows become results.
- **Upstream traffic:** an episode-scoped EasyNews search issues the same number of upstream requests as before, but they return results instead of collapsing. The alternation is looser than a single exact episode token, so more candidate rows come back and are then filtered locally.
- **Client API:** unchanged.
- **Configuration and secrets:** unchanged.
- **Other providers:** unchanged.

## Out of Scope

- Changing how the requested episode is matched against a returned row.
- Changing the number of EasyNews pages fetched, the page size, or the account concurrency limit.
- Changing the language inference, the title mapping, or the grab path.
- Supporting any additional EasyNews query operator.
