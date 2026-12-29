# Proposal

## Why

Production searches on `v0.4.0` returned no results from all three configured indexers (`althub`, `miatrix`, `ninjacentral`). Live logs showed every search failing fast with `invalid_response`:

```
{"level":"warn","msg":"upstream search response invalid","indexer":"ninjacentral","reason":"invalid_response"}
{"level":"warn","msg":"upstream search response invalid","indexer":"althub","reason":"invalid_response"}
{"level":"warn","msg":"upstream search response invalid","indexer":"miatrix","reason":"invalid_response"}
{"msg":"request","method":"GET","path":"/api?t=tvsearch&limit=1000","status":200,"duration_ms":156}
```

Root cause (already fixed and released in `v0.4.1` via `fix-forward-search-type`): `buildUpstreamQuery` never forwarded the search type `t`, so every upstream request looked like `/api?cat=...&extended=1&limit=1000&offset=0&apikey=...`. These indexers run Newznab software that requires `t` and answers HTTP 200 with `<error code="200" description="Missing parameter"/>`, which `parseUpstreamRss` rejected as a non-RSS document without logging why.

The same incident exposed diagnostic and hardening gaps that this change closes: invalid-response warnings did not say what came back (status, content type, size, timing, sanitized parser/Newznab detail, upstream error code); Newznab `<error>` roots were not distinguished or logged with their code/description; XML with a BOM or leading whitespace before `<?xml` was rejected; alternative `attr` namespace prefixes were not parsed; indexers that serve NZBs from a separate download host could not be configured; and operators could not cap the upstream `limit` below `aggregator.maxResults` even when the indexer caps advertise a lower maximum.

## What Changes

- Enrich upstream search and grab failure warnings with `status`, `contentType`, `bodyBytes`, `elapsedMs`, and a short secret-free `detail`; for Newznab `<error>` roots also log `upstreamCode` and `upstreamDescription`, and use the explicit `upstream rejected request` message for auth/quota codes (100/101/102/403/429/500/501).
- Sanitize logged `detail` previews: strip control characters, redact configured secrets, drop URL query strings, redact credential-like parameters/bearer tokens/long opaque tokens, cap at 120 characters.
- Tolerate a UTF-8 BOM and leading whitespace before the XML declaration, accept `newznab:attr`, unprefixed `attr`, and alternate-prefixed `*:attr` elements, and keep zero-item valid RSS as a success with zero results.
- Add optional per-indexer `grabHosts` (extra exact hostnames trusted for enclosure URLs, grab tokens, and grab redirects; default only the `url` origin) and log host-mismatch drops as one aggregated warning with `droppedItems` and `firstEnclosureHost` instead of counting them as `invalid_response`.
- Omit blank forwarded search parameters so an empty `q=`/`season=`/`ep=` cannot trigger upstream `Missing parameter` errors.
- Add optional per-indexer `maxUpstreamLimit` (default `aggregator.maxResults`) to cap the upstream `limit`.
- Update configuration docs/example and OpenSpec specs, with fixture-based regression tests.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `aggregator-search-fanout`: per-indexer upstream limit cap, zero-item success, XML normalization/namespace tolerance, and aggregated host-drop logging.
- `nzb-grab-proxy`: configurable trusted enclosure/grab hosts and mapping-time drop classification.
- `http-server-and-operations`: detailed secret-free diagnostics for invalid upstream responses and grab failures.
- `configuration-and-secrets`: `grabHosts` and `maxUpstreamLimit` per-indexer keys.
- `newznab-api-compatibility`: blank parameters omitted, namespace-tolerant attributes, and `grabHosts` enclosure validation.
- `metrics`: untrusted-host enclosure drops no longer increment `invalid_response`; other mapping rejections still do.

## Out of Scope

- Re-fixing the missing `t` forwarding (already shipped in `v0.4.1`).
- Caps caching or automatic discovery of indexer limits (operators set `maxUpstreamLimit` explicitly).
- Changing the fixed metrics `reason` enum or adding new metric families.
- Changes to authentication, deduplication, ordering, or pagination semantics.
