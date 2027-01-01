# Design

## Context

The EasyNews provider turns each parsed search row into a result item in `mapResponseRows` (`src/provider-easynews.ts`): lines 471–481 build the `ParsedItem` with `title: row.subject` (line 472), and line 456 gates the row with `titleMatchesEpisode(row.subject, episodeFilter)` before that. The row type is `EasynewsSearchRow` (`src/easynews.ts:25`), whose `subject` comes straight from the service's `subject` field in `parseRow` (`src/easynews.ts:314`). The `filename` field, however, is always populated after parsing: `deriveFilename` (`src/easynews.ts:289`) returns the service-supplied filename when one is present and otherwise derives one from the subject — stripping the extension when the subject ends with it, else returning the subject unchanged — and `parseRow` assigns the result at `src/easynews.ts:325`. Because that derivation happens at parse time and leaves no marker, the strings alone cannot tell a service filename from a derived one afterwards.

For most postings the subject is an opaque identifier (a 32- or 48-character hex string, sometimes with a numeric suffix) while the release name lives in the filename. The language inference (`inferLanguages`, `src/language.ts:368`) is a pure function over the item title; given a hex subject it finds no markers and abstains, so no language attribute is emitted. Title normalisation (`normaliseTitle`, `src/title-normalise.ts:193`) runs afterwards on the emitted title, and the number of rewritten titles is reported per request (`src/logger.ts:264`). The download path reads the raw parsed fields: the reference encoder call at `src/provider-easynews.ts:460` consumes `row.filename` and `row.extension` separately, the stale-signature refresh query interpolates `${current.filename}${current.extension}` (`src/provider-easynews.ts:752`) and rebuilds the reference from `match.filename`/`match.extension` (`src/provider-easynews.ts:771`), and the delivered `Content-Disposition` name comes from `item.filename` (`src/provider-easynews.ts:847`). Deduplication keys on a normalised title plus size within one percent (`src/search.ts:208`) and cross-indexer deduplication is opt-in and off by default (`deduplicateItems`, `src/search.ts:350`). Ordering does not use the title.

## Goals / Non-Goals

### Goals

- Title an EasyNews result item with the posting's own filename and its extension, falling back to the release subject only when the posting carries no filename.
- Record filename provenance on the parsed row explicitly, so the fallback is exact rather than reconstructed.
- Match the requested season and episode against the same text as the item title.
- Update tests and documentation to describe the new title source.
- Keep the download path, language inference, deduplication rules and the Newznab provider unchanged.

### Non-Goals

- Changing how EasyNews queries are built, per-account pacing, or the circuit breaker.
- Exposing the filename as an additional item attribute or emitting both subject and filename.
- Changing the language inference rules, the deduplication rules, the ordering rules, or the Newznab provider.
- Changing the download reference format or the stale-signature refresh.

## Decisions

### Decision 1: The item title is the posting's filename with its extension

The mapping at `src/provider-easynews.ts:472` sets `title: row.subject`; the design changes that source to the row's filename, falling back to `row.subject` only when the posting supplied no filename of its own. The filename is the release's actual file name — it is what a Usenet release is — and it is what a Newznab upstream's RSS title carries, so the two providers become consistent and the client's own parsing of resolution, codec and release group can work on EasyNews items. Keeping the subject was rejected because it is an opaque hex identifier for most postings, which is the root defect. Concatenating subject and filename was rejected because it would put an identifier into every title and corrupt the client's release parsing (and is listed out of scope in the proposal).

### Decision 2: The title includes the extension

The title is built from `row.filename` plus `row.extension` (`extension` carries its leading dot, `src/easynews.ts:28–29`), so it is the complete file name, matching how a Usenet release is named and how Newznab titles usually read. Dropping the extension was rejected because it leaves the title as an incomplete file name that diverges from what the file actually is. The trade-off is that a cross-indexer deduplication match requires both indexers to carry the same extension, since the normalised title now includes it.

### Decision 3: The parser records filename provenance explicitly

`deriveFilename` (`src/easynews.ts:289`) already supplies a filename when the service gives none, so provenance cannot be recovered afterwards by comparing strings; and equality would misfire on a posting whose real filename happens to equal its subject. The parser therefore records on `EasynewsSearchRow` whether the filename came from the service or was derived from the subject, leaving the existing `filename` and `extension` values untouched. Comparing the derived filename to the subject was rejected as unreliable. Dropping the derivation entirely was rejected because the reference encoder (`src/provider-easynews.ts:460`), the refresh query (`src/provider-easynews.ts:752`) and the delivered file name (`src/provider-easynews.ts:847`) all require a filename.

### Decision 4: The episode match reads the same text as the item title

`titleMatchesEpisode(row.subject, episodeFilter)` at `src/provider-easynews.ts:456` currently reads the same text the title was built from. The filter check now reads the same text the item title reflects, so a posting whose subject is opaque can still be matched on an `SxxEyy` in its filename, and the two never disagree. Matching on both texts was rejected because it would accept rows whose item title does not reflect the match.

### Decision 5: The download path is untouched

The reference encoder call (`src/provider-easynews.ts:460`), the stale-signature refresh query and rebuild (`src/provider-easynews.ts:752`, `:771`), and the delivered filename (`src/provider-easynews.ts:847`) describe the FILE, not its display title, and must keep reading the raw parsed `filename` and `extension`. Reusing the new title text for the reference was rejected because the reference format needs the filename and extension separately — the title concatenates them, which would lose the boundary the format encodes.

### Decision 6: No change to the language inference, the deduplication rules, or the Newznab provider

`inferLanguages` (`src/language.ts:368`) already recognises the relevant markers (including a `German` token followed by a `DL` token, across dot/space/hyphen separators) and simply was never given a title containing them; the deduplication rules (`src/search.ts:208`) already key on a normalised title and advertised size, and the Newznab provider already titles items with the upstream release name. Teaching the inference to recognise identifiers was rejected as solving the wrong problem. Leaving these untouched confines the change to where the wrong text was injected.

## Risks / Trade-offs

- **Client-visible titles change** — clients that key state on the old subject titles (watch history, a local cache) will see EasyNews items as new entries → surface the change in the release notes and troubleshooting guidance, and rely on clients re-parsing items as they are returned.
- **Title normalisation can rewrite real release names** — the emitted title is now a release name containing normalisable tokens, so the reported number of rewritten titles per request (`src/logger.ts:264`) can rise → accepted as expected; the existing metric makes the effect visible and no rule change is needed.
- **Cross-indexer deduplication can now match** — with `dedupAcrossIndexers` enabled (`src/search.ts:497`), an EasyNews item can match another indexer's item for the same release, provided both carry the same extension (Decision 2) → the behaviour is opt-in and matches the feature's intent.
