# Design

## Context

Motivation and scope live in `proposal.md`; this document records the current code shape and the external protocol facts the design depends on, then the decisions that follow from them.

**Current code shape.** Upstream interaction is hard-wired to Newznab in three places. URL construction happens in `src/search.ts` (`buildUpstreamUrl`, building `indexer.url + indexer.apiPath`). Response parsing happens in `src/search.ts` by calling `parseUpstreamRssWithMeta` from `src/newznab.ts`. Item mapping happens through `mapItemWithOutcome` in `src/newznab.ts`, also called from `src/search.ts`. `SearchService` is the only exported contract (`src/search.ts`), so everything behind it can change without touching the client-facing API.

`IndexerSchema` in `src/config.ts` has no `provider`, `type`, or `kind` key: every indexer is implicitly Newznab. Every object in the config and secrets schemas is `.strict()`, so any new key must be declared explicitly and unknown keys are rejected at startup with an actionable error. An enabled indexer must resolve a non-empty `apiKey` from the secrets file, and `apikey` is injected as a query parameter on every upstream request (`src/upstream-client.ts`).

Grab links are stateless HMAC-SHA256-signed tokens (`src/grab.ts`) whose payload carries the indexer name, the upstream URL, and an expiry. The upstream `apikey` is stripped from the signed target and re-injected at grab time, and `grabHosts` is the allowlist of extra hosts a signed target may point at. Quotas are per indexer name and unit (`api`, `nzb`), and in-band exhaustion is detected from Newznab `<error>` documents or HTTP 429. The client-facing API is Newznab — `t=caps`, `t=movie|tvsearch|search`, `t=get` — and that contract must not change.

**EasyNews service facts.** There is no official API; the members' web JSON endpoints are used directly. Authentication is HTTP Basic only — no cookies, no Cloudflare handling, no browser, no Referer or Origin requirement. The base URL is `https://members.easynews.com`.

Search is `GET /2.0/search/solr-search/advanced` with query parameters `fly=2`, `sb=1`, `st=adv`, `safeO=0`, `u=1`, `gx=1`, `fty[]=VIDEO`, `s1=relevance`, `s1d=-`, `s2=dsize`, `s2d=-`, `s3=dtime`, `s3d=-`, plus `pby` (page size) and `pno` (1-based page number). The query text goes under exactly one of `gps` (all fields) or `fil` (file names only), never both; `gps` is the primary mode and `fil` is the narrower mode used to re-find one item when refreshing a stale signature. HTTP Basic authentication is sufficient: no cookie, browser User-Agent, Referer, or Origin is required. The response body is JSON, but the `Content-Type` header is `text/html; charset=utf-8`, so the parser MUST NOT branch on the content type. Observed top-level keys are `sid`, `results` (total match count), `perPage` (a string), `numPages`, `baseURL`, `dlFarm`, `dlPort`, `downURL`, `thumbURL`, `page`, `groups`, `data`, `returned`, `unfilteredResults`, `hidden`, `classicThumbs`, `fields`, `hthm`, `hInfo`, `st`, `sS`, `stemmed`, `largeThumb`, `largeThumbSize`, and `gsColumns`. Each row is an object carrying both numeric-string keys `"0"` through `"20"` and 77 named keys. The top level carries an authoritative `fields` map that maps each semantic field name to its positional index, so positional indices can be resolved at runtime instead of hard-coded. That map places the hash at `0`, an empty placeholder at `1`, the extension including its leading dot at `2` (index `11` is the id, not the extension), resolution at `3`, size as a string at `4`, post date at `5`, release subject at `6`, poster at `7`, mid at `8`, groups at `9`, filename without extension at `10`, id at `11`, video codec at `12`, disposition at `13`, runtime as a string at `14`, bitrate at `15`, sample rate at `16`, frame rate at `17`, audio codec at `18`, set id at `19`, and expiry at `20`. The signature is a separate named row key `sig`, not a positional index; it is opaque and about 122 characters long. Note that the named `runtime` value is an integer while positional index `14` is a string. Rows also carry named fields for size and timestamp and the password/virus flags. Video filtering is done locally by the client (extension allow/deny plus the password/virus flags), not by a server-side extension filter.

NZB generation is `POST https://members.easynews.com/2.0/api/dl-nzb` with an `application/x-www-form-urlencoded` body of `autoNZB=1` plus one form field per selected item where the field name is the 0-based item index suffixed with `&sig=<the row's sig value>` and the field value is `{hash}|{base64(filename-without-extension)}:{base64(extension-including-leading-dot)}` — standard base64 with padding stripped. There is no field named `i`. The response content type is `text/nzb`, not `application/x-nzb`. The NZB document has root `nzb` in the namespace `http://www.newzbin.com/DTD/2003/nzb` with an XML declaration in `iso-8859-1`; there is no `<head>` element. It contains one top-level `<file>` element carrying `poster`, `date` (empty), and `subject` attributes, with a `<groups>` element containing one `<group>` and a `<segments>` element. Each `<segment>` carries `bytes` and `number` attributes and plain message-id text about 39 characters long, alphanumeric with one `@`; a single item can produce thousands of segments. No CDN host and no per-segment credential appears inside the NZB; the consumer retrieves postings over its own NNTP connection with its own credentials. Only `members.easynews.com` is contacted for both search and NZB generation.

The row's `sig` expires: files answer 404 without it, or once it has grown old, and a stale signature can be refreshed by re-running a targeted search and re-matching the item. Account allowance is about two concurrent searches; beyond that, responses are delayed or empty, and an empty successful response body is the signal that the search allowance is exhausted. The service exposes no health endpoint; the root and API paths answer 401 when unauthenticated, so an authenticated search returning 200 is the only liveness signal. The storage layer can answer 206 with content for a file that is no longer alive, so a body must be validated rather than trusted from the status code alone. The Easynews agreement permits use by newsreaders and on the website; scraping or add-on style use likely falls outside it, so account restriction is a real operational risk.

## Goals / Non-Goals

### Goals

- Serve EasyNews as an optional upstream source through the existing Newznab endpoint without changing the client contract.
- Introduce a provider seam above the whole per-indexer search interaction, with Newznab as one provider whose behaviour is unchanged.
- Keep EasyNews outcomes (windowing, paging, partial reporting) identical in shape to Newznab so the merge, deduplication, ordering, and pagination pipeline needs no provider awareness.
- Generate NZBs at grab time with provider-owned credentials that never enter signed tokens or reach clients.
- Bound and pace account usage inside the EasyNews provider so it cannot slow other indexers, and degrade predictably on account failures.
- Make the ToS and account risk explicit, opt-in, local to configuration, and reversible.
- Offer a documented configuration-only bridge as a first task group so operators can exercise the capability before the native provider lands.

### Non-Goals

- Bundling, defaulting, or sharing EasyNews credentials; automatic provider selection, fallback, or auto-detection.
- Changing the client-facing Newznab API or cross-provider deduplication behaviour beyond `aggregator.dedupAcrossIndexers`.
- Dead-file probing, pre-verification, caching of EasyNews responses, or supporting any EasyNews endpoint other than search and NZB generation.
- A distributed or cross-replica account concurrency limit.
- Title enrichment from external metadata services or filters beyond the existing normalisation and language-inference pipeline.
- Making the bridge a supported primary path or shipping code that depends on it.

## Decisions

### Decision 1: Provider seam above the whole per-indexer search interaction

Upstream interaction moves behind a per-indexer provider contract whose boundary is the entire search interaction for one indexer: taking the parsed client request and indexer configuration, and returning the items plus the existing outcome fields. The dispatch sits at the level of the per-indexer search step in `src/search.ts`, not inside the page-fetch helper. The Newznab provider receives the existing URL construction, RSS parsing, and item mapping as its implementation; the EasyNews provider owns its own request and response handling.

Rationale: the present page-fetch path is Newznab-RSS-specific by construction — it builds `indexer.url + apiPath`, sends `apikey`, and expects RSS XML to parse with `parseUpstreamRssWithMeta`. A branch inside that function would couple two protocols in one function, make the Newznab path harder to keep unchanged, and leave EasyNews paging and grab semantics entangled with Newznab assumptions. Placing the seam above the interaction lets each provider define what one upstream request is while the fan-out, merge, and quota layers stay provider-agnostic.

Alternatives considered: a protocol branch inside the existing page-fetch function was rejected because it couples two protocols and risks regressions in the Newznab path; a separate EasyNews-only search path outside the provider abstraction was rejected because it would duplicate merge, deduplication, ordering, quota, and failure-isolation logic.

### Decision 2: Newznab provider is a pure wrapper with no behavioural change

The Newznab provider wraps the existing behaviour verbatim — the same URL construction from `src/search.ts`, the same `parseUpstreamRssWithMeta` and `mapItemWithOutcome` from `src/newznab.ts`, the same `apikey` injection from `src/upstream-client.ts`, the same quota and error semantics. No existing code path is meant to change observable output, ordering, error text, or metrics.

Rationale: the repository has eleven existing baseline specs and an established test suite over this behaviour. Making the Newznab provider a pure wrapper keeps all of them valid and green, giving the refactor a safety net: any failure in the existing suite during implementation signals a seam defect rather than an expected difference. It also keeps the default configuration path byte-for-byte familiar to current operators.

Alternatives considered: rewriting the Newznab path to a cleaner protocol abstraction at the same time was rejected because it mixes a refactor with a feature and would orphan the baseline specs; leaving Newznab outside the provider interface and only wrapping EasyNews was rejected because it creates two search orchestration paths and the special case the seam is meant to remove.

### Decision 3: EasyNews provider owns its windowing, paging, and outcome reporting

The EasyNews provider owns request construction, page size and page number (`pby`, `pno`), multi-page retrieval within a configured page budget, category handling, and response parsing. The effective page count is the smaller of the provider's configured `maxPages` and the aggregator's shared `maxUpstreamPages`, and the depth the provider contributes to the advertised capabilities maximum is its `pageSize` times that effective page count. It reports the same outcome fields as Newznab — `fetchedPages`, `upstreamTotal`, and `partial` — so the aggregator's merge, deduplication, ordering, and pagination pipeline is unchanged. Every EasyNews page request counts as one upstream request in the request and error metrics.

Rationale: Newznab's paging model (offset-like page fetch against one URL) and EasyNews's model (1-based `pno` with a configured `pby`) share only the outcome contract, not the mechanics. Letting the provider own its windowing keeps the aggregator's pipeline untouched, preserves the meaning of `partial` (the configured page budget stopped retrieval before the requested window was filled), and ensures metrics and the dashboard concurrency view see EasyNews traffic as normal upstream requests.

Alternatives considered: centralising paging in the aggregator for both providers was rejected because the two protocols page differently and it would move EasyNews-specific limits into the shared layer; fetching a single fixed EasyNews page and relying on the client to page was rejected because it discards the configured page budget and produces silent gaps in results.

### Decision 4: EasyNews rows map into the existing normalized item type

Each EasyNews row becomes the aggregator's existing normalized search result item — release subject as title, a stable identifier derived from the row's hash, the row's timestamp as publication date, and the extension and size information carried through the mapping. Title normalisation, language inference, deduplication, and deterministic ordering therefore apply to EasyNews results without any provider-specific code in those stages.

Rationale: the pipeline already defines what a result item is and how results are compared. Mapping at that boundary means EasyNews results are indistinguishable to AIOStreams and to the ordering rules, and no second normalisation path can drift from the first. Media filtering that EasyNews does not do server-side — the extension allow/deny list and the password/virus flags — happens during this mapping over the local row fields.

Alternatives considered: carrying raw EasyNews rows into the merger and converting later was rejected because it leaks provider shape into shared code and breaks deduplication and ordering assumptions; synthesising a fake RSS document and reusing `parseUpstreamRssWithMeta` was rejected because it forces EasyNews into XML and makes error handling and row validation harder to reason about.

### Decision 5: Per-row validation with counted drops

Each search row is validated individually: the fields the mapping depends on must be present and parseable after name-first lookup with a positional fallback resolved through the top-level `fields` map, the extension is taken from the extension field and not the id field, the `sig` must be present, and the title must be usable. A row whose download signature is missing is dropped along with the other unusable rows, and dropped rows are counted. A row failing validation is dropped and counted; dropped rows MUST be counted and that count MUST be exposed as a provider metric pre-registered for every configured indexer. The indexer fails only when the whole response is unusable (non-JSON, missing result container, transport failure, authentication failure, or an exhausted allowance signalled by an empty successful body).

Rationale: EasyNews row fields can vary in shape when postings lack a normal extension or subject, and the service reports each field under both a named key and a positional key. Dropping bad rows per row keeps a search useful when one malformed posting appears in a page, while the counter makes silent data loss visible in logs and metrics. Failing the whole indexer only on unusable responses matches the existing isolation rule that a bad upstream omits that indexer rather than the search.

Alternatives considered: failing the indexer on the first bad row was rejected as too brittle against a single malformed posting; silently ignoring bad rows without a counter was rejected because the operator could not tell a sparse upstream from a broken parser.

### Decision 6: NZB generated at grab time; signed token carries a provider download reference

The EasyNews NZB is requested at grab time, never during search. The signed grab token for an EasyNews item carries the provider's own download reference — the item's hash, filename, extension, and signature — instead of an upstream URL. The provider supplies its own credentials when calling the EasyNews NZB endpoint, so credentials never enter the token and never reach the client. The Newznab token shape and `grabHosts` trust checks remain as they are for Newznab items.

Rationale: the row's `sig` expires and the NZB document is small enough to fetch on demand, so producing NZBs at search time would waste allowance on items the user never grabs and would still go stale. Keeping credentials out of the token preserves the stateless grab-link design and guarantees that a shared or leaked grab link cannot expose the operator's EasyNews account: the link authorises one item, and the server holds the credentials.

Alternatives considered: embedding an upstream EasyNews URL with credentials in the signed token was rejected because credentials would be readable by any client holding the link and would break the property that `apikey` is stripped from the signed target; generating and caching NZBs at search time was rejected because of allowance cost and signature expiry.

### Decision 7: Refresh a stale signature with one targeted re-search and a single retry

When the EasyNews NZB request rejects the download reference as stale (404, or an old signature), the provider re-runs one targeted search, re-matches the item, obtains a fresh signature, and retries the NZB request once. If the retry fails, the grab fails with the aggregator's standard error shape — HTTP 500 with Newznab XML error code 900.

Rationale: signature expiry is a normal lifecycle property, not a user error, and a single targeted re-search costs one request while restoring grabs for items that were legitimately found. Bounding the refresh to one attempt keeps the failure mode predictable and prevents a retry loop from burning the account allowance or masking a dead item as a transient problem. Returning the standard error shape keeps the client contract unchanged.

Alternatives considered: failing immediately on a stale signature was rejected because it breaks grabs for search results that are still valid; retrying repeatedly with backoff was rejected because it multiplies account requests and can mask permanently dead items; rejecting stale results at search time was rejected because it would require NZB fetches during search.

### Decision 8: Provider-conditional credentials in the secrets file, strict cross-provider keys

Credentials remain in the secrets file keyed by indexer name. A Newznab indexer resolves `apiKey`; an EasyNews indexer resolves `username` and `password`. Cross-provider keys are rejected at startup — an EasyNews indexer carrying `apiKey`, or a Newznab indexer carrying `username`/`password`, is a configuration error consistent with the repository's strict-unknown-key policy. An enabled EasyNews indexer must resolve both credential fields, exactly as an enabled Newznab indexer must resolve a non-empty `apiKey`. The EasyNews settings object carries `pageSize` (default 1000), `maxPages` (default 3), `concurrency` (default 1), and `maxConsecutiveFailures` (default 3). An EasyNews indexer's `url` MUST be the EasyNews service base URL, `https://members.easynews.com`, so the provider contacts only that host. An EasyNews indexer MUST NOT set `apiPath`, `grabHosts`, or `maxUpstreamLimit`, because that provider uses none of them, and the configuration rejects them rather than ignoring them silently.

Rationale: the secrets file is the established, git-ignored home for per-indexer credentials, and keying by indexer name already permits different accounts per indexer. Making the schema provider-conditional keeps single-responsibility errors at startup, and refusing cross-provider keys catches copy-paste mistakes instead of silently ignoring a credential the operator thought was in use. It extends the same fail-fast philosophy as `.strict()` on all config and secrets objects in `src/config.ts`.

Alternatives considered: accepting a flat credential object with any of the three keys and using whatever the provider needs was rejected because it hides typos and silently ignores irrelevant secrets; adding a generic `credentials` map was rejected because it weakens schema typing and the actionable startup errors the strict schema produces.

### Decision 9: In-process semaphore per account inside the EasyNews provider

Concurrency is limited by an in-process semaphore inside the EasyNews provider, keyed by account (the resolved credentials), defaulting to one, and covering every EasyNews request including search pages, signature-refresh searches, and NZB retrieval. Requests beyond the limit wait for a slot rather than exceeding it; a request that cannot obtain a slot within the indexer timeout fails as that indexer's failure.

Rationale: the EasyNews account allowance is roughly two concurrent searches and exceeds that limit by delaying or emptying responses rather than returning an error. The limit must sit inside the provider so EasyNews contention can never slow Newznab indexers down — no global limiter is introduced. Keying by account rather than indexer name protects the shared allowance if an operator defines two EasyNews indexers on the same credentials, while still allowing separate accounts to run in parallel.

Alternatives considered: a global concurrency limiter across all upstreams was rejected because it would let EasyNews stalls consume slots other indexers need; keying by indexer name was rejected because two indexers with the same credentials would each get a full allowance; relying on the account allowance and handling delayed or empty responses after the fact was rejected because it produces false empties and wastes allowance on timed-out requests.

### Decision 10: Circuit breaker on consecutive authentication or allowance failures

After consecutive authentication failures (HTTP 401/403) or allowance failures (empty successful response body from the search endpoint) reach the `maxConsecutiveFailures` setting of the EasyNews settings object — default 3, accepted range 1 to 10 — the EasyNews provider stops querying EasyNews for that indexer for the lifetime of the process, not for every EasyNews indexer, so an indexer that shares an account with another indexer does not silence the other one. That state is recorded in logs and in metrics so it is visible on the dashboard and in alerting; it does not affect other indexers, and it clears only on process restart.

Rationale: repeated authentication or allowance failures indicate a credential or account-level problem that retrying cannot fix, and continued requests risk further account restrictions. Breaking the circuit for the process lifetime fits the stateless deployment model — no cross-replica coordination, no persisted state — while clear logs and a metric tell the operator exactly why the source stopped. Transient transport and parse failures do not trip the breaker, so a single network blip does not disable the source until restart.

Alternatives considered: a time-based half-open breaker was rejected because it introduces timers and repeated retries against an account that is already restricted, and because operators can restart the process after fixing credentials; failing the whole service on account failure was rejected because EasyNews is optional and must stay isolated to its indexer.

### Decision 11: The provider owns the host trust decision

Only the EasyNews service host (`members.easynews.com`) is contacted by the EasyNews provider. Before any search or NZB request, the provider validates the target host against that fixed host and rejects anything else before a request is made; credentials are sent only to that host. The Newznab provider keeps its existing `grabHosts` allowlist and `isTrustedUpstreamUrl` checks in `src/newznab.ts` and `src/grab.ts`.

Rationale: EasyNews endpoints are not configurable by the operator — the host is fixed by the protocol facts — so allowing an arbitrary host would create a credential exfiltration path with no legitimate use. Keeping the trust decision in the provider rather than reusing `grabHosts` avoids exposing a knob that operators could misuse, and makes the guarantee testable at the provider boundary.

Alternatives considered: making the EasyNews base URL configurable and feeding it through `grabHosts` was rejected because it gives no real benefit and expands the credential-leak surface; relying on URL construction alone to always produce the right host was rejected because a trust check at the request boundary is the defence that survives refactors.

### Decision 12: Season and episode queries and row matching, including absolute numbering

For a television search the provider constructs EasyNews queries in the supported forms — the `SxxEyy` form, the compact `1x02` form, and absolute episode numbering — using exactly one query field per request (`gps` for all fields or `fil` for file names, never both), and accepts a returned row only when the row's season and episode match the request, including absolute numbering when the row is numbered absolutely. Rows that advertise a different episode are dropped during mapping.

Rationale: EasyNews is a full-text file search, not a structured TV search, so the request must carry the season and episode patterns a posting might use, and the response must be filtered to the requested episode to avoid returning an entire series or a neighbouring episode. Constructing the query in the supported forms and matching locally keeps precision without server-side filtering that EasyNews does not offer.

Alternatives considered: relying on the client-supplied query text alone was rejected because different release naming conventions produce misses; accepting every row that matches the show name and trusting the client to filter was rejected because it floods results with wrong episodes and breaks the single-window quality guarantee.

### Decision 13: The bridge is a documented configuration-only option, not the primary path

The repository documents how to register an existing Newznab-compatible EasyNews bridge (specifically `Sanket9225/Easynews_as_indexer`) as an ordinary upstream Newznab indexer, with configuration only, as an optional trial path. The native provider remains the primary path. The documentation notes the bridge's limitations: one page of at most 250 candidates with no multi-page retrieval, no deduplication, strict title matching, hard-coded size and extension filters, and an unlicensed, unmaintained codebase; and it warns that the default `gunicorn --workers 4` gives each worker its own EasyNews client, spending the operator's account allowance beyond what they control.

Rationale: the bridge needs no code and lets an operator try the capability immediately, which has real value for validation before the native provider lands. It is not the primary path because it is the weakest of the three existing implementations and asks the operator to accept an unlicensed dependency whose default concurrency would violate the account allowance — a risk the aggregator cannot bound. By documenting it rather than integrating it, the repository keeps the account-safety guarantees in the native provider while still offering an escape hatch the operator owns.

Alternatives considered: `Varming73/easynews-plus-plus` and `consti75/easynews-ultra` were rejected as bridges because they speak the Stremio addon protocol — no capabilities document, no NZBs, playable stream URLs — and cannot be consumed as upstream Newznab indexers at all; their operational weight comes from Stremio's manifest, configuration UI, credential-in-path, HTTPS reverse proxy, and playability probing, not from EasyNews. Building the native provider without documenting the bridge was rejected because it removes the zero-code trial path.

### Decision 14: Bridge recipe and native provider ship in one OpenSpec change, bridge first

Both the bridge recipe and the native provider are delivered in the `add-easynews-provider` change, with the bridge recipe as the first task group, before the seam, configuration, and provider tasks land.

Rationale: the repository has no documentation-only changes, and the bridge recipe needs no behavioural delta of its own to justify a separate proposal. Ordering it first means the capability can be exercised end to end — including operator documentation and the ToS warning — before the larger native work is complete, and it gives the spec deltas something testable to point at early. It also avoids a second OpenSpec cycle for a documentation paragraph that is part of the same operator story.

Alternatives considered: a separate change for the bridge only was rejected because it would be a documentation-only change with no spec delta; deferring the bridge recipe until after the native provider was rejected because it defeats the purpose of an immediate trial path and leaves operators with no way to exercise EasyNews until the whole native implementation is merged and released.

### Decision 15: Explicit, bounded, reversible ToS and account risk

The EasyNews capability exists only when an operator configures an indexer with `provider: easynews` and their own credentials. Nothing is bundled, defaulted, or shared. Defaults are conservative (concurrency one, bounded page budget, circuit breaker on repeated failures), and the documentation states plainly that use likely falls outside the Easynews agreement, which permits newsreaders and the website rather than scraping or add-on use. Removing the EasyNews indexer from configuration restores the prior behaviour completely.

Rationale: the account restriction risk is real and belongs to the operator whose credentials are used, so the design's job is to make the risk explicit, keep usage inside conservative bounds, and ensure the decision is reversible without code changes or data migration. Opt-in with no defaults means no operator is exposed to EasyNews by upgrading.

Alternatives considered: enabling EasyNews by default or shipping a demo account was rejected as unacceptable; hiding the risk in a code comment was rejected because the operator making the account decision is reading configuration documentation; adding a mandatory acknowledgement flag in config was rejected because it adds schema complexity without changing the risk, and the strict startup error already forces an explicit credential.

### Decision 16: Per-process concurrency limit documented as a v1 limitation

The concurrency semaphore is in-process, so multiple replicas sharing one EasyNews account are unsupported in the first version. This is documented as a limitation, alongside the conservative defaults and the recommendation that each replica use its own account or accept delayed/empty responses.

Rationale: the service is stateless and no shared state, port, or broker is introduced; a distributed limiter would add an operational dependency disproportionate to an optional source that operators opt into. Documenting the limitation keeps the guarantee honest — the provider enforces at most the configured concurrency per process — and leaves a path to a distributed limit later without changing the client contract or the provider boundary.

Alternatives considered: a distributed limiter backed by a shared store was rejected for v1 because it introduces state the stateless deployment does not have and was explicitly out of scope; doing nothing and not documenting was rejected because an operator scaling replicas would silently oversubscribe the account.

### Decision 17: Provider-scoped upstream request construction

The Newznab upstream parameter whitelist and the rule that `extended=1` is always forwarded bind only providers that use Newznab query parameters. A provider with its own protocol receives the search kind and the applicable search terms in its own parameter set, and never receives the client API key or a Newznab-only parameter.

Rationale: the Newznab parameter set is meaningless to a service that does not speak Newznab, and forwarding `extended=1` to it would be noise at best and a leaked parameter at worst; forcing every provider through the Newznab whitelist would make the seam leaky and would put the client key on a wire that has no use for it.

Alternatives considered: making the provider translate Newznab parameters into its own protocol, rejected because it would push protocol-specific knowledge into a shared layer and make the provider's behaviour depend on parameters it cannot honour; dropping the client key only, rejected because the same argument applies to the rest of the Newznab-only parameters.

### Decision 18: Capabilities depth per provider

The advertised capabilities maximum reflects each provider's own achievable paging depth. A provider that manages its own paging contributes the depth it can actually reach instead of the product of an upstream limit and a page count.

Rationale: the advertised maximum is what clients use to size their result windows, so overstating it for a provider whose paging model is different would make clients request windows the aggregator cannot fill from that source.

Alternatives considered: keeping one formula for every provider, rejected because it would misreport the depth of a provider that does not use the Newznab limit-and-page model; publishing the minimum across providers, rejected because it would understate the depth of every other provider.

### Decision 19: Provider metric families reuse the existing label vocabulary

Metrics introduced for a provider use only the label names and values already documented, expose provider-specific state through the `indexer` label alone, and are pre-registered at startup for every configured indexer.

Rationale: the existing low-cardinality policy exists to stop metrics from becoming an accidental exfiltration channel for queries, titles, keys, or URLs; a new label name for provider state would need its own justification and would widen that surface for no benefit, because the configured indexer name already identifies the source.

Alternatives considered: a dedicated provider label, rejected because it would add a cardinality dimension that carries no information the indexer name does not already carry; exposing provider state only in logs, rejected because an operator needs to see it without log access.

### Decision 20: Resolve EasyNews row fields by name and by the service's field map

The EasyNews row reader prefers the named row keys and falls back to the positional index resolved through the top-level `fields` map in the search response, so a service-side column reordering does not break the integration. The response's advertised content type is not a reliable JSON signal — a search response arrives labelled `text/html; charset=utf-8` while its body is JSON — so the body is parsed as JSON regardless of the content type. The extension is taken from the extension field rather than from the id field.

Rationale: the service publishes 77 named keys alongside the numeric-string positional mirror, and its own `fields` map gives the authoritative name-to-index correspondence. Preferring names and resolving the fallback index from the response makes the mapping robust to column reordering while still tolerating a row that omits a named key, and treating the body as JSON regardless of the header avoids discarding a valid response because of a mislabelled content type.

Alternatives considered: hard-coding positional indices was rejected because a service-side column reordering would silently mis-map fields, since the positional index is not guaranteed to match the intended semantic field; trusting the content type to decide whether to parse JSON was rejected because the service advertises `text/html` for a JSON body; reading the extension from the id field was rejected because index `11` is the id while index `2` is the extension field.

## Risks / Trade-offs

- **EasyNews ToS and account restriction** — scraping-style use likely falls outside the Easynews agreement and can get the operator's account restricted → opt-in only with the operator's own credentials, nothing bundled or defaulted, conservative defaults, plain ToS warning in the documentation, and complete reversibility by removing the indexer from configuration.
- **Unofficial API drift** — the members' web endpoints and response row layout are undocumented and can change without notice → request construction and parsing are isolated inside the EasyNews provider, row fields are resolved by name with a positional fallback from the service's field map, each row is validated individually with drops counted, the source is optional and fails isolated, and only the provider's request builder would change if a stable contract appeared.
- **Signature expiry between search and grab** — a `sig` can age out or answer 404 by the time the client grabs → one targeted re-search with item re-matching and a single retry, then the standard Newznab error shape (HTTP 500, code 900) with no retry loop.
- **Account concurrency exhaustion** — more than about two concurrent searches yields delayed or empty responses, which can look like an empty indexer → in-process per-account semaphore defaulting to one covering all EasyNews requests including NZB retrieval, page budget cap, and empty-body allowance failures feeding the circuit breaker.
- **Multi-replica oversubscription** — an in-process limit cannot coordinate replicas sharing one account → documented as unsupported in v1, with a recommendation to give each replica its own account or accept the delay; a distributed limit is out of scope and not silently implied.
- **Head-of-line blocking from EasyNews pacing** — waiting for an EasyNews slot could delay other indexers → the semaphore lives inside the EasyNews provider and no global limiter exists, so other indexers proceed independently and a slot wait that exceeds the indexer timeout fails only that indexer.
- **Credential exposure** — EasyNews username and password must not leak to clients, signed tokens, logs, or other hosts → credentials live only in the secrets file, are sent only as HTTP Basic to the fixed EasyNews host validated by the provider, never enter the signed grab token, and error output follows the repository's no-secret-in-output rule.
- **Trusting status codes over bodies** — the storage layer can answer 206 with content for a file that is no longer alive, and an empty successful search body means allowance exhaustion, not an empty result set → validate response bodies (NZB XML shape with message-id segments; search JSON with its result container; empty-body allowance signal) rather than trusting status alone, while dead-file probing stays out of scope.
- **Bridge dependency risk** — the documented bridge is unlicensed, unmaintained, the weakest implementation, and its default `gunicorn --workers 4` spends the account allowance per worker → bridge is documentation only, explicitly marked as a trial path with configuration guidance to run a single worker, no code depends on it, and the native provider remains the primary path.
- **Row shape fragility** — rows carry both named keys and numeric-string positional keys and postings vary in shape → name-first lookup with positional fallback through the service's `fields` map, per-row validation, counted drops, and a minimal set of required fields (identifier, extension taken from the extension field, usable title, signature); whole-response failure is reserved for unusable responses.
- **Circuit breaker stopping a source until restart** — a transient sequence of auth or allowance failures can disable EasyNews for the process lifetime → only consecutive authentication or allowance failures trip it (not transport or parse errors), state is logged and exposed in metrics so the cause is diagnosable, and restarting after fixing credentials recovers it.
- **Bridge and native coexistence** — an operator could configure both an EasyNews bridge indexer and a native EasyNews indexer on the same account, doubling account usage outside the native semaphore → documentation recommends one EasyNews source per account and warns that bridge concurrency is outside the aggregator's control; the native semaphore only governs native requests.
- **[Client-facing caps depth]** — the advertised capabilities maximum can overstate the depth reachable from a provider whose paging model differs, causing clients to request windows the source cannot fill → the depth each provider can actually reach is contributed separately and the advertised maximum reflects the achievable total.
- **[Provider state observability]** — provider-specific state such as a source that stopped being queried is invisible to an operator who cannot read logs → that state is exposed as a metric carrying only the `indexer` label, and the provider's metric families are pre-registered for every configured indexer.
- **[Unused provider configuration]** — an indexer can be configured with keys its provider never reads, so an operator may believe a setting has an effect when it does not → the configuration rejects the keys a provider does not use instead of accepting and ignoring them.
- **[Upstream response shape drift]** — the EasyNews service is a private, unversioned API whose row columns and response headers can change without notice, and a search response even arrives labelled as HTML → row fields are resolved by name with a positional fallback taken from the service's own field map, the body is parsed as JSON regardless of the advertised content type, and a row that cannot be understood is dropped and counted rather than failing the whole search.

## Migration Plan

1. Land the bridge recipe and its documentation as the first task group: configuration-only registration of a Newznab-compatible EasyNews bridge, with the ToS notice, the single-worker guidance, and the limitations. No code or behaviour change; existing configs and tests remain untouched.
2. Extend configuration and secrets schemas with the `provider` key defaulting to `newznab`, provider-conditional credentials (`apiKey` for Newznab, `username`/`password` for EasyNews), and the EasyNews settings object, keeping every object `.strict()` so unknown and cross-provider keys are rejected at startup with actionable errors. Existing configurations validate unchanged because `provider` defaults to `newznab`.
3. Introduce the provider seam in `src/search.ts` above the per-indexer search interaction and move the existing URL construction, `parseUpstreamRssWithMeta`/`mapItemWithOutcome` flow, and outcome reporting behind the Newznab provider as a pure wrapper. Keep the Newznab tests and all eleven baseline specs unchanged and green.
4. Implement the EasyNews provider: request construction, row validation and mapping, multi-page windowing with a page budget, metrics accounting, and season/episode query construction and matching. Run `bun run check` after this group.
5. Extend grab handling so a signed token can carry a provider-owned download reference: the EasyNews provider fetches the NZB at grab time with its own credentials, performs one targeted refresh-and-retry on a stale signature, and streams the NZB bytes with the existing content type and error shape. Newznab grab tokens and `grabHosts` behaviour remain unchanged.
6. Add the in-process per-account semaphore covering every EasyNews request, the host trust check, and the circuit breaker with log and metric visibility. Update documentation for the EasyNews configuration, the ToS risk, the per-process concurrency limitation, and the multi-replica caveat.
7. Run `bun run check` (lint, typecheck, tests) and `openspec validate add-easynews-provider --strict`, then archive the change.

Rollout and rollback: the feature is opt-in and inactive for existing deployments; there is no data migration and no persisted state (the circuit breaker and semaphore are in-memory). Rollback is configuration-only — remove or disable the EasyNews indexer — or a revert of the change; the Newznab path is behaviourally identical before and after the seam.

## Open Questions

- Whether the EasyNews service ever exposes a stable versioned search contract. Only the provider's request builder and response parser would change; the seam, outcome contract, grab path, and specs stand either way.
- Whether future deployments need a distributed concurrency limit for multi-replica setups sharing one account. Currently documented as unsupported in v1; adding one would be a follow-up change and would not alter the provider boundary or the spec deltas here.
