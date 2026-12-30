# Proposal

## Why

AIOStreams v2.39.4 logs showed the aggregator returning 83 results for a Sopranos episode search that AIOStreams deduplicated down to 1 (`removed:80 kept:1`), while the same upstream indexers configured natively in AIOStreams returned 135 -> 64 -> 8 filtered streams. Two problems combined:

- Aggregator `<item>` elements had no per-item `<link>` (RSS readers fell back to the channel `<link>` = base URL), and the signed grab URL used only `t=get&guid=...`. AIOStreams hashes Newznab NZB URLs from `t` + `id` (`debrid/utils.ts` `NZB_URL_SHAPES`), so without `id` every aggregator URL canonicalised to `.../api` and all items shared one NZB hash/library entry and thus one filename dedup key, collapsing all results into one.
- The aggregator pre-merged the same release across indexers by default, whereas native AIOStreams shows each indexer's copy separately and deduplicates across addons itself; and `sizesWithinOnePercent` treated a missing size as a match, merging items on title alone.

## What Changes

- Emit a per-item `<link>` element equal to the item's signed aggregator grab (enclosure) URL.
- Carry the signed token in both `guid` and `id` query parameters on grab URLs so Newznab-aware clients (AIOStreams) derive a unique stable NZB identity per item; `guid` remains the canonical grab parameter.
- Add `aggregator.dedupAcrossIndexers` (boolean, default `false`): by default deduplicate only within each indexer (one item per release per indexer); when `true` restore cross-indexer merging with the priority winner.
- Never treat a missing size as a duplicate title match; title-only matches require both sizes present and within ±1%.
- Document the setting and the incident fix in `config.example.yaml`, `docs/configuration.md`, and `docs/troubleshooting.md`.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `newznab-api-compatibility`: per-item `<link>` equal to the enclosure grab URL; grab URLs carry the signed token in `guid` and `id`.
- `aggregator-search-fanout`: deduplication scoped per indexer by default, cross-indexer when enabled, missing size not a duplicate.
- `configuration-and-secrets`: validated `aggregator.dedupAcrossIndexers` boolean (default `false`).

## Out of Scope

- No AIOStreams changes, client filters, or production deployment changes.
- Existing `<comments>`, `<guid>` permaLink semantics, ordering, pagination, and grab-token validation are unchanged.
- The grab endpoint keeps requiring `guid`; `id` is an additional identifier only.
