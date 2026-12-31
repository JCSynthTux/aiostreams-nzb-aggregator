# HTTP API

The aggregator exposes a small Newznab-compatible API plus operational endpoints. All routes accept only `GET`; other methods on known paths return HTTP 405 with `Allow: GET`, and unknown paths return HTTP 404 (plain text).

| Route          | Auth           | Purpose                                                                   |
| -------------- | -------------- | ------------------------------------------------------------------------- |
| `GET /api`     | client API key | Newznab dispatch on `t`: `caps`, `movie`, `tvsearch`, `search`, `get`.    |
| `GET /metrics` | none           | Prometheus text format 0.0.4 (`aggregator_*` metrics).                    |
| `GET /healthz` | none           | Liveness: `200 ok\n` while the process is alive (including during drain). |
| `GET /readyz`  | none           | Readiness: `200 ready\n`, or `503 not ready\n` during shutdown drain.     |

While draining after `SIGTERM`/`SIGINT`, every request except `GET /healthz` returns HTTP 503.

## Authentication

`/api` requires a client API key from `auth.apiKeys`, supplied as the `apikey` query parameter or the `X-Api-Key` header. When the `apikey` query parameter is present it is authoritative — a wrong query key does **not** fall back to `X-Api-Key`. Keys are compared in constant time. Failure returns HTTP 401 with Newznab XML `<error code="100" description="Incorrect user credentials"/>`.

## Endpoints

### `GET /api?t=caps`

Returns the Newznab capabilities document generated locally (no upstream indexers are contacted):

- `<server title="<server.name>" strapline="<server.name>" ... version="1.0"/>`
- `<limits max="<achievable depth>" default="100"/>` where achievable depth is `min(aggregator.maxResults, Σ enabled maxUpstreamLimit × maxUpstreamPages)` (for example three enabled indexers with `maxUpstreamLimit: 100` and `maxUpstreamPages: 2` advertise `max="600"`; disabled indexers are excluded).
- search modes: `search` (`q,year,cat`), `movie-search` (`q,imdbid,tmdbid,year,cat`), `tv-search` (`q,imdbid,tvdbid,tmdbid,season,ep,year,cat`) available; `audio-search` and `book-search` unavailable.
- categories: standard Newznab movie and TV categories from the default 22-id list (see [`configuration.md`](configuration.md#category-handling)); for example `5010` is TV/WEB-DL, `5020` is TV/Foreign, and movie `2070`/`2080`/`2090` are DVD/WEB-DL/x265.

### `GET /api?t=movie|tvsearch|search`

Searches all enabled upstream indexers in parallel and returns a merged, deduplicated, sorted page.

| Parameter                                                 | Description                                                                                                                                                   |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t`                                                       | Required: `movie`, `tvsearch`, or `search`. Anything else → HTTP 400, code 200 (`Unsupported function`); missing/blank `t` → code 200 `Missing parameter: t`. |
| `q`, `imdbid`, `tmdbid`, `tvdbid`, `season`, `ep`, `year` | Forwarded upstream when non-empty; empty values are omitted.                                                                                                  |
| `cat`                                                     | Comma-separated Newznab category codes. If omitted/blank, the default movie/TV category list is used. Per-indexer `catMap`/`catMode: strip` apply.            |
| `limit`                                                   | Non-negative integer, default `100`; clamped so `offset + limit <= maxResults`.                                                                               |
| `offset`                                                  | Non-negative integer, default `0`. If `offset >= maxResults`, no upstream call is made and an empty page is returned.                                         |
| `extended`                                                | Accepted but ignored: the aggregator always sends `extended=1` upstream.                                                                                      |

Malformed, negative, or non-integer `limit`/`offset` returns HTTP 400 with code 200 (`Invalid limit parameter` / `Invalid offset parameter`). Client `apikey` and all unsupported parameters are never forwarded upstream; upstream page 1 uses `offset=0` and a widened `limit`, and up to `maxUpstreamPages` sequential pages may follow within `pagingBudgetMs` (see [`configuration.md`](configuration.md#result-limits-and-upstream-widening)).

Success returns HTTP 200, `Content-Type: application/xml; charset=utf-8`, RSS 2.0 with the Newznab namespace:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/">
  <channel>
    <title>aiostreams-nzb-aggregator</title>
    <link>https://nzb.example.com</link>
    <description>aiostreams-nzb-aggregator</description>
    <item>
      <title>Example.Release.2024</title>
      <guid isPermaLink="false">upstream-guid</guid>
      <comments>...</comments>
      <pubDate>...</pubDate>
      <size>1234567890</size>
      <enclosure url="https://nzb.example.com/api?t=get&amp;guid=SIGNED_TOKEN&amp;apikey=CLIENT_KEY" length="1234567890" type="application/x-nzb"/>
      <newznab:attr name="sourceIndexerName" value="miatrix"/>
      <!-- other upstream newznab:attr entries preserved -->
    </item>
    <newznab:response offset="0" total="1"/>
  </channel>
</rss>
```

Item details:

- `title`, `comments`, `pubDate`, `size` pass through when present.
- `guid` is the upstream GUID, or the cleaned upstream enclosure URL if no GUID was supplied; `isPermaLink="true"` only when it is an absolute `http`/`https` URL.
- `<enclosure>` `url` always points at the aggregator's `/api?t=get` with a signed `guid` and the caller's URI-encoded `apikey`, never at an upstream host; `type` always contains `nzb` (default `application/x-nzb`); `length` is the upstream enclosure length or `size`.
- Upstream `newznab:attr` entries are preserved (any upstream `sourceIndexerName` is replaced) and `sourceIndexerName` is always appended with the configured indexer name.
- `<newznab:response offset="..." total="..."/>` is a child of `<channel>`; `offset` is the requested offset and `total` is `mergedUniqueCount + remainingUpstream`, where `remainingUpstream` sums `max(0, upstreamTotal − fetchedRows)` over indexers that reported `<newznab:response total>`. Fully fetched results give the merged deduplicated count; when paging was cut short (pages cap, time budget, or a later-page error) `total` is an upper-bound estimate of the unfetched upstream remainder (cross-indexer duplicates in that remainder are not deduplicated). `total` can exceed `maxResults`.
- XML-illegal control characters are stripped; empty results yield valid RSS with zero items and `total="0"`. Indexer failures never change the HTTP 200 status — failed indexers are simply omitted.

### `GET /api?t=get&guid=<token>`

Authenticated NZB grab proxy. `apikey` is validated first (HTTP 401 code 100 if invalid/missing even for a valid token). Missing `guid` → HTTP 400 code 200 `Missing parameter: guid`. Invalid/expired/tampered token, token for a disabled/removed indexer, or token whose target is not http(s) on a trusted origin → HTTP 400 code 900 `Invalid or expired grab token` (no upstream request). Only the signed `guid` determines the upstream target; any other client-supplied parameters are ignored.

On success the aggregator fetches the upstream NZB using the resolved indexer's API key, proxy, and User-Agent (same-origin or `grabHosts` redirects up to 3 hops), then streams the bytes unchanged:

- HTTP 200
- `Content-Type: application/x-nzb`
- `Content-Disposition: attachment; filename="<sanitized>.nzb"` (filename from upstream `Content-Disposition`, else final URL path segment, else `download`; ASCII-sanitized, basename only, max ~200 chars, `.nzb` ensured).

Upstream failure (timeout, non-2xx, network error, disallowed/too many redirects, empty body, non-quota Newznab `<error>`) returns HTTP 500 with Newznab XML `<error code="900" description="Upstream grab failed"/>` and never exposes upstream bodies or partial data. After streaming starts, an upstream timeout/disconnect terminates the stream rather than producing a clean error body. If an indexer has a configured `nzb` quota and it is exhausted (locally or because the upstream returned a quota-limit Newznab error/HTTP 429), the grab makes no upstream call and returns **HTTP 200** with `Content-Type: application/xml; charset=utf-8` and `<error code="900" description="Indexer quota exceeded (nzb); resets at 2027-01-01T00:00:00+02:00"/>`, where the reset time is rendered in the quota's configured timezone. AIOStreams surfaces this description to the user. Search outcomes for quota-exhausted indexers are skipped/partial (see [`configuration.md`](configuration.md#indexer-quotas)) while the HTTP search response remains 200 RSS.

## Signed `guid` token format

The `guid` query parameter on enclosure URLs is opaque to clients. It is a stateless, self-contained token:

```text
base64url(JSON payload) "." base64url(HMAC-SHA256(grabSecret, base64url(JSON payload)))
```

- Base64url without padding.
- Payload JSON: `{"indexer":"<configured indexer name>","url":"<upstream NZB URL>","exp":<unix seconds>}`. The URL has userinfo, `apikey`, and fragment removed; other query parameters needed for the download are preserved. Upstream API keys are never inside the token.
- `exp = floor(search time in seconds + grabLinkTtlHours * 3600)`. A token is rejected when `exp <= now` seconds. Default TTL: 24 hours.
- The token is **signed, not encrypted**: anyone can base64url-decode the payload, but cannot alter it. Verification uses constant-time HMAC comparison (with length check) and rejects unknown or disabled indexers, non-`http`/`https` targets, and targets not on the indexer origin or `grabHosts`.
- Rotating `grabSecret` invalidates all outstanding tokens. All replicas must share the same `grabSecret`.
- The signed aggregator enclosure URL (including the token and `apikey`) is capped at 2048 characters; upstream items that would exceed it are dropped during mapping.

Rejection reasons are logged in `grab token rejected` (`malformed`, `signature`, `expired`, `invalid_payload`, `scheme`, `indexer`, `origin`).

## Error responses

All `/api` errors are Newznab XML: an XML declaration followed by a single `<error code="..." description="..."/>`, with `Content-Type: application/xml; charset=utf-8` — never HTML or JSON.

| HTTP status | Newznab code | Description / when                                                                                                                                                                                                                      |
| ----------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 401         | `100`        | `Incorrect user credentials` — missing/invalid client API key (all `/api` requests and `t=get`).                                                                                                                                        |
| 400         | `200`        | `Missing parameter: t`, `Unsupported function` (unknown `t`), `Invalid limit parameter`, `Invalid offset parameter`, `Missing parameter: guid`, `Invalid or missing Host header` (when `publicBaseUrl` is unset and `Host` is invalid). |
| 400         | `900`        | `Invalid or expired grab token` — malformed, tampered, expired, disabled/removed indexer, untrusted origin, or non-http(s) target.                                                                                                      |
| 500         | `900`        | `Upstream grab failed` — grab fetch failed; `Search failed` — unexpected internal error during search.                                                                                                                                  |
| 503         | —            | Plain-text `Service Unavailable` while draining (all paths except `GET /healthz`).                                                                                                                                                      |
| 404 / 405   | —            | Plain-text `Not Found` / `Method Not Allowed` (with `Allow: GET`) for unknown paths / non-GET methods.                                                                                                                                  |
