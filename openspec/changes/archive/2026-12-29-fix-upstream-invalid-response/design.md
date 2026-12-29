# Design

## Root cause

The production `invalid_response` failures came from two compounding defects:

1. `src/search.ts` `buildUpstreamQuery` forwarded only an allow-list of query parameters (`q`, `imdbid`, `tmdbid`, `tvdbid`, `season`, `ep`, `year`) and never emitted the client's Newznab function `t`. Every upstream request therefore lacked `t`. The three upstream indexers (Newznab-family servers advertising `<limits max="100" default="100"/>`) respond to such a request with HTTP 200 and `<error code="200" description="Missing parameter"/>`.
2. `src/newznab.ts` `parseUpstreamRss` treated any non-RSS XML root, including that `<error>` document, as an anonymous `InvalidResponseError`, and search warnings logged only `indexer` and `reason`. Operators could not see the upstream error code or response shape.

`v0.4.1` fixed the missing `t` (forwarded first in the upstream query for `movie`, `tvsearch`, and `search`). The remaining work hardens the surrounding behaviour.

## Decisions

- **Diagnostics on every invalid response.** Search and grab failures include `status`, `contentType`, `bodyBytes`, `elapsedMs`, and a `detail`. For parse failures `detail` is the parser message plus a sanitized preview of the first 120 characters of the body. For Newznab `<error>` roots `detail` is `Newznab error <code>: <description>` and the warning carries `upstreamCode` and `upstreamDescription`. Auth/quota codes (100, 101, 102, 403, 429, 500, 501) log the explicit message `upstream rejected request`. Metrics keep the fixed `invalid_response` reason.
- **Secret-free logging.** `sanitizeUpstreamDetail` strips control characters, replaces configured secrets, removes URL query strings, redacts credential-like parameters, bearer tokens and long opaque tokens, and caps the result. Request log path allowlisting is unchanged.
- **XML resilience.** Leading UTF-8 BOM and whitespace before `<?xml` are stripped before validation because PHP-generated feeds commonly have a stray newline; the parser still rejects HTML and malformed XML as `invalid_response`. Item attributes are found under `newznab:attr`, unprefixed `attr`, or any `*:attr` key. Valid RSS with no `<item>` elements remains a `success` with zero results.
- **Blank parameters.** Parameters with empty string values are not forwarded upstream; Newznab servers often treat empty `q=`/`season=`/`ep=` as `Missing parameter`.
- **Trusted grab hosts.** `indexer.grabHosts` is a list of bare hostnames (default empty) trusted in addition to the exact origin of `indexer.url`. The same `isTrustedUpstreamUrl` check guards mapping-time enclosure acceptance, grab token signing/verification, and redirect hops; scheme must still be `http`/`https` and the API key is still only injected for the resolved fetch. Host-mismatch drops are logged once per indexer with `droppedItems` and `firstEnclosureHost` and do not increment `aggregator_indexer_errors_total` (not an upstream failure); other mapping-time rejections (e.g. oversized signed URLs) still count as `invalid_response`.
- **Upstream limit cap.** `maxUpstreamLimit` defaults to `aggregator.maxResults` and caps the widened upstream `limit` (`min(offset + limit, maxResults, indexer.maxUpstreamLimit)`), so operators can set `100` for indexers whose caps advertise `limits max="100"` without changing client behaviour.
