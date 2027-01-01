# Proposal

## Why

AIOStreams users can only reach Usenet content indexed by Newznab-compatible indexers. EasyNews indexes a large, partly non-overlapping body of Usenet postings, but exposes no Newznab API and no public API: its members' web endpoints must be called directly, and third-party integrations are Stremio addons returning playable URLs rather than NZBs.

The aggregator is the natural place for this: it already owns upstream credential handling, per-indexer quotas, failure isolation, signed grab links, and NZB proxying. An optional EasyNews source lets an operator search it through the same single Newznab endpoint AIOStreams uses, without deploying a second service.

The source is opt-in and account-scoped. EasyNews enforces a per-account concurrency allowance and its terms permit use only by newsreaders and the website, so the operator supplies their own credentials and explicitly accepts the terms-of-service and account-ban risk. Nothing is bundled and no credential is shared.

## What Changes

- **Optional EasyNews upstream:** an indexer may declare `provider: easynews`, which queries EasyNews directly with HTTP Basic authentication and maps its result rows onto the aggregator's normal search result items.
- **Provider-based upstream architecture:** upstream interaction moves behind a provider contract so a non-Newznab source can be served by the same fan-out, merge, dedupe, ordering, and pagination pipeline as a Newznab indexer.
- **Provider-conditional configuration:** indexers select a provider, and the configuration and secrets schemas resolve credentials accordingly — an API key for Newznab providers, a username and password for EasyNews providers.
- **Provider-conditional grab links:** a grab token can carry a provider-owned download reference instead of an upstream URL, so the provider retrieves the NZB with its own credentials at grab time and the client never needs them.
- **EasyNews search quality:** multi-page retrieval, per-page result sizing, and season/episode-aware query construction and matching.
- **Account-safe request pacing:** a per-account concurrency limit, a configurable page budget, and a circuit breaker that stops an EasyNews source after repeated authentication or allowance failures.
- **Bridge recipe:** a documented, configuration-only way to register an existing Newznab-compatible EasyNews bridge as an ordinary indexer, so the capability can be tried without any code change before the native provider lands.
- **Provider-scoped upstream requests:** the Newznab parameter whitelist and the always-forwarded extended attribute bind only Newznab-style providers; another provider receives the search kind and the applicable search terms in its own parameter set, and never the client key. The advertised capabilities depth reflects each provider's own paging.

## Capabilities

### New Capabilities

- `easynews-provider`: optional EasyNews upstream source — availability and opt-in, credential resolution, search request and result mapping, multi-page retrieval, season/episode-aware matching, NZB retrieval, account concurrency limiting, and failure isolation.

### Modified Capabilities

- `configuration-and-secrets`: indexers select a provider; per-indexer configuration and secret schemas become provider-conditional.
- `aggregator-search-fanout`: upstream interaction is dispatched per provider; result windowing, paging, and category handling become provider-scoped while the outcome contract stays unchanged.
- `nzb-grab-proxy`: grab tokens can carry a provider-owned download reference; provider-supplied credentials are applied at grab time and never enter the token.
- `indexer-quotas`: quota exhaustion is signalled by provider-specific signals in addition to Newznab error documents.
- `newznab-api-compatibility`: upstream parameter forwarding, the always-forwarded extended attribute, and the advertised capabilities depth become provider-scoped.
- `metrics`: provider-introduced metric families reuse the documented label vocabulary and are pre-registered for every configured indexer.

## Impact

- **Configuration:** a new `provider` key on indexers, a provider-scoped `easynews` settings object, and a provider-conditional secrets entry. Existing configurations are unaffected: `provider` defaults to `newznab`.
- **Secrets:** an EasyNews indexer resolves `username` and `password`; a Newznab indexer resolves `apiKey`. Unknown and cross-provider keys remain rejected at startup.
- **Code:** upstream fetch, parse, and grab paths gain a provider dispatch; the existing Newznab path keeps its current behaviour.
- **Client API:** unchanged in shape. AIOStreams continues to use one Newznab endpoint; `t=caps`, `t=movie|tvsearch|search`, and `t=get` keep their current shapes. The advertised capabilities depth accounts for a provider's own paging.
- **Operations:** EasyNews adds an outbound dependency on `members.easynews.com` and per-account request pacing. No new process, port, or stateful dependency is introduced.

## Out of Scope

- Bundling, sharing, or defaulting EasyNews credentials.
- Any EasyNews source that is not explicitly configured by the operator.
- Automatic provider selection, fallback between providers, or provider auto-detection.
- Cross-provider deduplication changes beyond the existing `aggregator.dedupAcrossIndexers` switch.
- Title enrichment from external metadata services (Wikidata, TMDB, IMDb).
- A shared or distributed EasyNews concurrency limit across replicas; the limit is per process.
- Dead-file probing and pre-verification of EasyNews postings.
- Quality, resolution, language, or file-size filtering beyond the aggregator's existing normalisation, language-inference, and title-normalisation pipeline.
- A caching layer for EasyNews responses.
- Support for any EasyNews endpoint other than the search and NZB-generation endpoints.
- Automatic translation between Newznab query parameters and a provider's own protocol beyond the search kind and the applicable search terms.
