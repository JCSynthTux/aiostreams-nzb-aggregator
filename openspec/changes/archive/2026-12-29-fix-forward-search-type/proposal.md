# Proposal

## Why

Production searches return no results from all three configured indexers (`althub`, `miatrix`, `ninjacentral`). In-cluster reproduction with the real indexer keys shows every indexer is healthy: `t=caps` returns valid XML and `t=tvsearch`/`t=search` return valid RSS, but the aggregator's upstream request has no `t` parameter, for example `/api?q=ubuntu&cat=...&extended=1&limit=1000&offset=0&apikey=...`. Each indexer answers HTTP 200 with `<error code="200" description="Missing parameter"/>`.

Root cause: `src/search.ts` `buildUpstreamQuery` forwards only an allow-list of query parameters that does not include `t`, and `src/server.ts` `extractSearchParams` does not read `t` from the client request. `parseUpstreamRss` in `src/newznab.ts` rejects the `<error>` root as non-RSS (`InvalidResponseError`), so every indexer is classified `invalid_response` and the search returns an empty result set.

## What Changes

- Forward the client's search type `t` (`movie`, `tvsearch`, or `search`) to every upstream indexer, emitted first in the upstream query.
- Detect a Newznab `<error>` root in upstream XML and carry its upstream `code` and `description` on `InvalidResponseError`.
- Include response diagnostics (`status`, `contentType`, `bodyBytes`, `elapsedMs`) and a parser/Newznab `detail` in invalid upstream response warnings (and the same diagnostics in grab failure warnings) without logging URLs with query strings, API keys, cookies, or proxy credentials.
- Add regression tests for `t` forwarding across all three search types, the production failure fixture, and Newznab error classification/logging.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `newznab-api-compatibility`: forward the client's search type `t` to upstream indexers.
- `http-server-and-operations`: invalid upstream response and grab failure warnings include response diagnostics and secret-free parser/Newznab error details.

## Out of Scope

- Enclosure-host handling or changing the upstream enclosure origin rule.
- Adding `grabHosts` or `maxUpstreamLimit`.
- Changing other forwarded parameters, authentication, pagination, deduplication, or ordering behaviour.
