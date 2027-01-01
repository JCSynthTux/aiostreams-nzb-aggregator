# Proposal

## Why

The EasyNews provider titles each result item with the posting's release subject, but for most EasyNews postings the subject is an opaque identifier — a 32- or 48-character hex string, sometimes with a numeric suffix — while the actual release name lives in the posting's filename. A live capture of one hundred search rows showed ninety-nine rows with an opaque subject and one hundred with a real release name in the filename; the two fields were never the same string.

The consequence is that the aggregator's own language inference, which reads only the item title, abstains on a hex title and emits no language attribute at all. A client profile that requires a language therefore rejects the item, while a profile that merely excludes other languages lets it through. The client also receives a hex string instead of a release name, so its own parsing of resolution, codec and group cannot work, and title-based deduplication can never match an EasyNews item against another indexer's item for the same release.

## What Changes

- **Filename-based item title:** an EasyNews result item is titled with the posting's filename and its extension — the release's actual file name — falling back to the release subject when the posting carries no filename of its own.
- **Explicit filename provenance:** the row parser records whether the filename came from the service or was derived from the subject, so the fallback is exact rather than guessed.
- **Consistent episode matching:** the requested season and episode are matched against the same text as the item title, so a posting whose subject is opaque can still be matched on its filename.
- **Unchanged file handling:** the download reference, the stale-signature refresh query, and the grab filename keep using the raw parsed filename and extension, because those concern the file rather than its display title.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `easynews-provider`: the item title comes from the posting's filename with its extension rather than its release subject, and the episode match reads the same text.

## Impact

- **Client-visible output:** the titles of EasyNews result items change from an opaque identifier to a release name. A client that keys state on the old titles — watch history, a local cache — sees those entries as new items.
- **Language attribute:** with a real release name, the existing language inference now finds its markers and emits a language attribute, so a client profile that requires a language can match the item.
- **Title normalisation and deduplication:** the existing title normalisation can now rewrite a release name, so the reported number of rewritten titles can rise. Cross-indexer deduplication, when enabled, can now match an EasyNews item against another indexer's item for the same release.
- **Download path:** unchanged. The reference, the refresh query, and the delivered file name still come from the raw parsed filename and extension.
- **Configuration and secrets:** unchanged.
- **Other providers:** unchanged. The Newznab path already titles items with the upstream release name and is not touched.

## Out of Scope

- Changing the language inference rules. They already recognise the relevant markers; they were never given a title that contained them.
- Changing the deduplication rules, the ordering rules, or the Newznab provider.
- Changing how EasyNews queries are constructed, or the per-account pacing and the circuit breaker.
- Exposing the filename as a separate item attribute, or emitting both the subject and the filename.
- Changing the download reference format or the stale-signature refresh.
