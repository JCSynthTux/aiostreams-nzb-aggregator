# Proposal

## Why

A wrong-show incident (AIOStreams returned cached Sopranos S02E09 results as Harry Potter S01E01; the aggregator was proven correct) could not be diagnosed from the aggregator's request logs.

Request log `path` only allows `t`, `limit`, and `offset`, so the line `path:"/api?t=tvsearch&limit=100"` did not record which show, season, or episode was searched, nor what each upstream indexer returned.

This change adds search identity and per-indexer outcomes to `/api` request logs without logging secrets or, by default, raw title queries.

## What Changes

- Add structured fields to `/api` request log lines in the same JSON object, keeping `method`, `path`, `status`, and `duration_ms` unchanged: `tvdbid`, `imdbid`, `tmdbid`, `season`, `ep`, `year`, `cat` when present; `qHash` (first 12 hex chars of SHA-256 of the URL-decoded `q`) always; `items` and `total` and a nested per-indexer `indexers` outcome map for searches; `indexer` for `t=get`; nothing extra for `t=caps`.
- Extend `SearchResult` with per-indexer `outcomes` (`indexer`, `status`, `items`, optional `reason`).
- Add `logging.logTitles` (boolean, default `false`); when `true`, the raw decoded `q` is logged in a `q` field alongside `qHash`.
- Document the fields, hash correlation recipe, and troubleshooting steps in `config.example.yaml`, `docs/configuration.md`, `docs/observability.md`, `docs/troubleshooting.md`, and `README.md`.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `http-server-and-operations`: extend structured request logging with search identity, title hash, response counts, and per-indexer outcomes; extend log secret redaction with the `q`/`qHash` and `logTitles` rules.
- `configuration-and-secrets`: add the validated `logging.logTitles` boolean setting (default `false`).

## Out of Scope

- Logging response item titles, `apikey`, `guid`, headers, or upstream URLs/query strings.
- Streaming byte counts for `t=get` (request log is emitted before the body is streamed; `bytes` is omitted).
- AIOStreams-side changes, caches, or dashboards.
- Changing the path allow-list or existing request log core fields.
