# Design

## Context

`src/easynews.ts` builds an episode-scoped television query by enumerating the season-and-episode forms and joining them with the word `OR`, inside a parenthesised group. The EasyNews search endpoint has no `OR` operator: it treats the word as literal text. Live probes against the service for the query text `Cyberpunk Edgerunners` return 1821 results for the plain title, 754 for a single exact episode token, 1191 for both the parenthesised and unparenthesised pipe-alternation forms, and 1 for either `OR` form. The target German `S02E02` posting appears in the first 100 rows of the pipe-form query and is absent from the `OR` form.

The service's alternation operator is the pipe character. The provider issues one upstream request per search page and never one request per episode form; its per-account concurrency limit defaults to one, against an account that allows roughly two concurrent searches. Every returned row is filtered against the requested season and episode locally.

On the aggregator's own responses for the same title, a plain search returns 604 EasyNews items, while the same search with `season=2&ep=2` returns 0 EasyNews items even though the Newznab indexers return results in both cases.

## Goals / Non-Goals

### Goals

- Build the episode-scoped EasyNews query with an alternation operator the service actually interprets, so an episode-scoped search returns candidate rows instead of collapsing.
- Keep the query's grouping, form order, request count, and local episode filter unchanged.

### Non-Goals

- Changing how a returned row is matched against the requested episode.
- Changing the number of pages fetched, the page size, or the concurrency limit.
- Changing language inference, title mapping, or the grab path, none of which participate in the query's collapse.
- Supporting any additional EasyNews query operator.

## Decisions

### Decision 1: The alternation operator is the pipe character

The enumerated season-and-episode forms are joined with the pipe character instead of the word `OR`. This is the operator the service interprets: the measured pipe form returns 1191 results and surfaces the target release, while the `OR` form returns 1 unrelated row. It is also what the reference implementations use, one of them carrying a source comment noting that the alternation group is broken by phrasing. Three alternatives were considered. The word `OR` was rejected because the service treats it as literal text and collapses the result set to a single unrelated row. Separate upstream requests per episode form were rejected because they would multiply the request count per search against an account that allows about two concurrent searches, with the provider's default per-account limit already at one. A single exact episode token with no alternation was rejected because the specification requires the compact and absolute episode forms to be accounted for.

### Decision 2: The existing grouping and form order are kept

The parenthesised group and the order of the enumerated forms stay as they are. The measured parenthesised and unparenthesised pipe forms behave identically (1191 results each), so keeping the grouping is the smaller change; removing it would be an unnecessary behavioural edit. Dropping the parentheses was considered and rejected as unnecessary churn.

### Decision 3: One upstream request per search page, as today

The alternation fits inside a single query string, so no additional request is needed. The single-request-per-page behaviour and the account's concurrency allowance are untouched, which is the direct reason the per-form request alternative was rejected in Decision 1.

### Decision 4: The per-row season-and-episode filter is unchanged

The alternation is looser than one exact episode token, so the existing local season-and-episode filter is what keeps non-matching rows out of the results. Changing that filter would change what the results mean; it stays as it is.

### Decision 5: No change to the language inference, the title mapping, or the grab path

None of these participate in the query's collapse. The language inference, the title mapping, and the grab path are left alone.

## Risks / Trade-offs

- **Larger candidate sets** — the alternation returns more candidate rows than a single exact episode token, so a page can be filled with rows the local filter then rejects → the existing per-row season-and-episode filter already discards non-matching rows, and page size and page count are unchanged, so the cost is bounded by the same request budget as today.
- **Silent collapse on a future syntax change** — a future change to the service's query syntax could silently collapse the result set again, with no error to distinguish it from a genuine absence of results → unit tests assert the assembled query contains the pipe-joined forms and never the word `OR`, so a regression in construction fails CI, and live result counts remain the check for service-side changes.
