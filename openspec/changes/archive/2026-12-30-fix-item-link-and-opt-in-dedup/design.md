# Design

## Per-item `<link>` and `id` grab parameter

`rssXml` emits `<link>` for every `<item>` equal to `item.enclosureUrl` (the signed `/api?t=get&guid=<token>&id=<token>&apikey=<key>` URL). The `<enclosure>` element already carries that URL; `<link>` mirrors it for RSS clients and gives every item a unique link instead of the channel URL.

AIOStreams v2.39.4's Newznab scanner does not read `<link>` (`NEWZNAB_PROFILE` fields in `builtins/base/nab/api.ts`; `scan.ts` steps over `link`), and its usenet deduplicator keys on `stream.filename` and `infoHash:${stream.nzbUrl}` where `nzbUrl` is the enclosure URL (`streams/deduplicator.ts`). The actual production collapse came from `hashNzbUrl` (`debrid/utils.ts`): Newznab `/api?t=get` URLs only match the canonical shape when both `t` and `id` are present; otherwise `cleanNzbUrl` strips the entire query, so every aggregator item hashed to `md5(".../api")`, shared one library entry/selected filename, and then shared one `filename:` dedup key. Adding `id=<same token as guid>` makes the grab URL match the Newznab shape (`?t=get&id=<token>` after canonicalisation), giving each item a unique stable hash and library entry like native indexer items. Keeping `guid` preserves existing grab handling and compatibility; the grab handler continues to read `guid`.

## Cross-indexer dedup opt-in

`aggregator.dedupAcrossIndexers` defaults to `false`. `deduplicateDecorated` runs the existing union-find dedup per `sourceIndexerName` when `false` and across all items when `true`; ordering and winner selection are unchanged. `sizesWithinOnePercent` returns `false` when either size is absent, so title matching requires both sizes present and within ±1% in both modes; GUID/URL matches still dedupe within the active scope. Response `total` remains the post-dedup count.

## Trade-offs

- Default keeps more items (one per indexer per release) so clients such as AIOStreams can dedupe with their own profile; operators who rely on the aggregator's prior collapsing can set `dedupAcrossIndexers: true`.
- Adding `id` lengthens grab URLs by one token copy; URL length is still bounded by the existing 2048-character check.
