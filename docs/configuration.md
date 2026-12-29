# Configuration reference

The aggregator reads two YAML files at startup:

- **Config** (`CONFIG_PATH`, non-secret settings) — see [`config.example.yaml`](../config.example.yaml).
- **Secrets** (`SECRETS_PATH`, client keys, grab secret, upstream API keys) — see [`secrets.example.yaml`](../secrets.example.yaml).

Real `config.yaml`/`secrets.yaml` files and the `/config/`, `/secrets/` directories are git-ignored and only `*.example.yaml` files are tracked, but never commit real secrets.

Both files are mandatory and validated once at startup. Editing a mounted file has no effect until the process is restarted.

## Environment variables

| Variable       | Default                                                                        | Description                                                         |
| -------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| `CONFIG_PATH`  | `./config.yaml` for local runs; the container image sets `/config/config.yaml` | Path to the config YAML file.                                       |
| `SECRETS_PATH` | `/secrets/secrets.yaml`                                                        | Path to the secrets YAML file.                                      |
| `PORT`         | `server.port` (8080)                                                           | Overrides `server.port`. Must be an integer from 1 to 65535.        |
| `LOG_LEVEL`    | `logging.level` (`info`)                                                       | Overrides `logging.level`. One of `debug`, `info`, `warn`, `error`. |

An empty `CONFIG_PATH`/`SECRETS_PATH`/`LOG_LEVEL` is treated as unset. An invalid `PORT`, `logging.level`, or `LOG_LEVEL` aborts startup.

## `logging`

| Field   | Type                                | Default | Meaning                                                                                                  |
| ------- | ----------------------------------- | ------- | -------------------------------------------------------------------------------------------------------- |
| `level` | `debug`, `info`, `warn`, or `error` | `info`  | Minimum severity written to stdout as structured JSON. Overridden by `LOG_LEVEL` when set and non-empty. |

## `server`

| Field           | Type                                                                | Default                     | Meaning                                                                                                                        |
| --------------- | ------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `port`          | integer 1–65535                                                     | `8080`                      | HTTP listen port. Overridden by `PORT`.                                                                                        |
| `publicBaseUrl` | optional absolute `http`/`https` URL, no credentials/query/fragment | unset                       | Public origin used to build enclosure (grab) URLs. Trailing slashes are stripped. Strongly recommended behind reverse proxies. |
| `name`          | non-empty string                                                    | `aiostreams-nzb-aggregator` | Server title in the `t=caps` document and RSS channel title.                                                                   |

### `publicBaseUrl` behind reverse proxies

When `publicBaseUrl` is set, every emitted enclosure URL starts with it, for example `https://nzb.example.com/api?t=get&guid=...&apikey=...`.

When unset, the aggregator derives the origin from the request's direct scheme and `Host` header. `X-Forwarded-Proto` and `X-Forwarded-Host` are **ignored** (there is no trusted-proxy configuration). Consequences:

- Behind a TLS-terminating reverse proxy that forwards plain HTTP, links will be `http://` and can fail with mixed-content errors in browsers/AIOStreams. **Set `publicBaseUrl` to the external HTTPS URL.**
- A malformed or missing `Host` header causes `/api` requests to fail with HTTP 400 and Newznab error code 200 rather than emitting attacker-controlled URLs.
- A startup warning is logged when `publicBaseUrl` is unset.

The proxy should still preserve the `Host` header.

## `aggregator`

| Field               | Type                                          | Default                          | Meaning                                                                                                                                                                                                                                                                 |
| ------------------- | --------------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `searchTimeoutMs`   | positive integer                              | `10000`                          | Default per-indexer search timeout in milliseconds. Stays armed until the upstream response body is fully read.                                                                                                                                                         |
| `maxResults`        | positive integer                              | `1000`                           | Maximum merged result window. Client `limit` is clamped so `offset + limit <= maxResults`; upstream requests use `limit = min(offset + limit, maxResults)` (further capped by per-indexer `maxUpstreamLimit`) and `offset = 0`. Advertised as `limits max` in `t=caps`. |
| `grabLinkTtlHours`  | positive number                               | `24`                             | Lifetime of signed grab links in hours. Tokens are rejected at or after expiry.                                                                                                                                                                                         |
| `upstreamUserAgent` | non-empty string                              | desktop Chrome User-Agent string | User-Agent sent to upstream indexers. The inbound client's User-Agent is never forwarded.                                                                                                                                                                               |
| `proxyUrl`          | optional absolute `http`/`https` URL, or `""` | unset                            | Global HTTP(S) proxy for upstream search and grab requests. Empty/absent means direct. URL credentials are supported and never logged.                                                                                                                                  |

### Proxy and User-Agent precedence

Applied per indexer:

- **Proxy**: indexer `proxyUrl` if the key is present (an empty string forces a direct connection for that indexer), otherwise `aggregator.proxyUrl`, otherwise direct.
- **User-Agent**: indexer `userAgent` if present, otherwise `aggregator.upstreamUserAgent`.
- The inbound request's User-Agent is never forwarded upstream.

## `indexers[]`

Each entry is one upstream Newznab indexer. Names must be unique and non-empty.

| Field              | Type                                                       | Default                        | Meaning                                                                                                                               |
| ------------------ | ---------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `name`             | non-empty string, unique                                   | required                       | Identifier used in logs, metrics labels, `sourceIndexerName`, grab tokens, and the secrets join.                                      |
| `url`              | absolute `http`/`https` URL, no credentials/query/fragment | required                       | Upstream Newznab base URL. Only its origin is used; upstream enclosure URLs must share this origin or a host in `grabHosts`.          |
| `apiPath`          | path starting with `/`, no `?`, `#`, or whitespace         | `/api`                         | Path appended to `url` for upstream queries.                                                                                          |
| `enabled`          | boolean                                                    | `true`                         | If `false`, the indexer is never queried and does not need an API key.                                                                |
| `timeoutMs`        | optional positive integer                                  | `aggregator.searchTimeoutMs`   | Per-indexer upstream timeout.                                                                                                         |
| `userAgent`        | optional non-empty string                                  | `aggregator.upstreamUserAgent` | Per-indexer User-Agent override.                                                                                                      |
| `proxyUrl`         | optional absolute `http`/`https` URL, or `""`              | inherit global                 | Per-indexer proxy override; `""` forces direct.                                                                                       |
| `priority`         | integer                                                    | `100`                          | Lower wins. Selects the surviving item in deduplication and breaks exact-`pubDate` ties; does not reorder items with different dates. |
| `catMode`          | `passthrough` or `strip`                                   | `passthrough`                  | `strip` omits `cat` entirely and takes precedence over `catMap`.                                                                      |
| `catMap`           | mapping of non-empty string to non-empty string            | unset                          | Maps each effective `cat` code to an upstream code; unmapped codes pass through unchanged.                                            |
| `grabHosts`        | list of bare hostnames (no scheme/port/path)               | `[]`                           | Extra exact hostnames trusted for enclosure URLs, grab tokens, and grab redirects in addition to `url`'s origin. Lowercased on load.  |
| `maxUpstreamLimit` | optional positive integer                                  | `aggregator.maxResults`        | Caps the upstream `limit` sent to this indexer (useful when its caps advertise `limits max` below `aggregator.maxResults`).           |

## Secrets file

| Field            | Type                                | Meaning                                                                                                                                                                        |
| ---------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `auth.apiKeys[]` | non-empty list of non-empty strings | Client API keys accepted on `/api` via `apikey` query parameter or `X-Api-Key` header. These are the keys AIOStreams users configure.                                          |
| `grabSecret`     | string, at least 32 characters      | HMAC-SHA256 key for stateless grab tokens. Generate with `openssl rand -base64 48`. Must be identical across all replicas. Rotating it invalidates all outstanding grab links. |
| `indexers[]`     | list of `{ name, apiKey }`          | Upstream API keys joined to config `indexers` by `name`. Enabled indexers must have a non-empty key; unknown names are ignored.                                                |

Client key authentication: the `apikey` query parameter is authoritative when present (a wrong query key does not fall back to `X-Api-Key`). Keys are compared in constant time.

Secrets are never written to logs, error messages, metrics labels, HTTP responses, or health endpoints. Errors name settings or indexer names, never values. Proxy URLs (including credentials) are never logged.

## Fail-fast startup validation

The process exits non-zero **before binding any port** when any of the following occur:

- `CONFIG_PATH` or `SECRETS_PATH` is unreadable or contains invalid YAML.
- Either root document is not a mapping or fails schema validation (wrong types, out-of-range values, invalid URLs, invalid `publicBaseUrl`/proxy URLs, invalid `apiPath`, empty `catMap` keys/values).
- Duplicate or blank indexer `name` in config, or duplicate/blank indexer `name` in secrets.
- A configured enabled indexer has no matching non-empty `apiKey` in secrets.
- `auth.apiKeys` is empty or contains a blank key.
- `grabSecret` is missing, empty, or shorter than 32 characters (no ephemeral secret is generated).
- `PORT` is not an integer from 1 to 65535, or `logging.level`/`LOG_LEVEL` is not `debug|info|warn|error`.

## Default category behaviour

The default movie/TV category list is:

```
2000,2010,2020,2030,2040,2045,2050,2060,5000,5010,5020,5030,5040,5045,5050,5060,5070,5080,5090
```

For each search, the effective `cat` for an indexer is:

1. `catMode: strip` → no `cat` parameter is sent (the default list is not sent either).
2. Otherwise the client's `cat` when provided and non-blank, else the default list above.
3. If `catMap` is set, each comma-separated code is replaced when mapped and kept otherwise.

This ensures clients that omit `cat` (AIOStreams' default query style) still receive the categories advertised by `t=caps`.

## Search forwarding and merging

- Supported parameters forwarded upstream: `q`, `imdbid`, `tmdbid`, `tvdbid`, `season`, `ep`, `year`, `cat`. `extended=1` is always sent. `limit` is widened as described above and `offset=0` is always sent. The caller's `apikey` and all other parameters are never forwarded; the indexer's own key is injected.
- Every enabled indexer is queried in parallel. A timeout, network error, non-2xx response, or malformed XML from one indexer is isolated: that indexer is omitted and the rest still return HTTP 200. If all fail, the response is HTTP 200 with zero items.
- Default pagination: `limit=100`, `offset=0`. `limit` is clamped to `maxResults`. Malformed/negative/non-integer pagination returns HTTP 400, Newznab code 200.
- `t=caps` is generated locally without contacting upstream indexers.

### Deduplication rule

After merging, items are grouped as duplicates when any of these hold:

- **Title + size**: both items have the same non-empty normalized title (Unicode lowercase, runs of non-alphanumeric characters collapsed to a single space, trimmed) AND either both sizes are present and within ±1%, or at least one size is missing. Two items with the same title but materially different sizes (e.g. 1.0 GB vs 4.4 GB) are both kept.
- **GUID**: upstream GUIDs match.
- **URL**: normalized upstream URLs match (credentials, fragment, and `apikey` removed; query parameters sorted).

For each duplicate group the survivor is chosen by lowest `priority`, then indexer `name`, then deterministic input order.

### Ordering and pagination

Results are sorted by `pubDate` descending; items with missing or unparseable dates come last. Exact-`pubDate` ties are broken by indexer `priority` ascending, then indexer `name` ascending, then GUID ascending. `offset` and `limit` are applied after merge/dedup/sort. The `<newznab:response total>` value is the merged deduplicated count before slicing (a lower bound that may vary across pages).

### Enclosure validation

An upstream enclosure URL is accepted only if it resolves to an absolute `http`/`https` URL whose origin equals the configured `indexer.url` origin and the resulting signed aggregator grab URL is at most 2048 characters. Otherwise the item is dropped and counted in `aggregator_indexer_errors_total{indexer, reason="invalid_response"}`. Enclosure `type` is normalized to contain `nzb` (default `application/x-nzb`).

## Metrics

`GET /metrics` is unauthenticated and returns Prometheus text exposition format 0.0.4. Metrics are process-local and reset on restart; scrape every replica and aggregate in Prometheus. Labels are low-cardinality: only configured indexer names plus fixed enums.

| Metric                                        | Type      | Labels                                                                              | Meaning                                                                                                                                                                                     |
| --------------------------------------------- | --------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `aggregator_searches_total`                   | counter   | none                                                                                | Accepted client searches (`movie`, `tvsearch`, `search`).                                                                                                                                   |
| `aggregator_search_duration_seconds`          | histogram | none                                                                                | Total client search duration in seconds.                                                                                                                                                    |
| `aggregator_search_results_total`             | counter   | `indexer`                                                                           | Parsed upstream items returned per indexer, before deduplication.                                                                                                                           |
| `aggregator_indexer_requests_total`           | counter   | `indexer`, `status` (`success` \| `error` \| `timeout`)                             | Every upstream request (search and grab) by outcome.                                                                                                                                        |
| `aggregator_indexer_request_duration_seconds` | histogram | `indexer`                                                                           | Upstream request duration in seconds.                                                                                                                                                       |
| `aggregator_indexer_errors_total`             | counter   | `indexer`, `reason` (`timeout` \| `network` \| `http_status` \| `invalid_response`) | Failed upstream requests and dropped mapping items.                                                                                                                                         |
| `aggregator_active_upstream_requests`         | gauge     | `indexer`                                                                           | In-flight upstream requests.                                                                                                                                                                |
| `aggregator_grabs_total`                      | counter   | `indexer`                                                                           | Successful NZB downloads per indexer. **Use this to see which indexer is used most for pulling NZBs** (e.g. `sum by (indexer) (aggregator_grabs_total)`). Failed grabs do not increment it. |
| `aggregator_grab_duration_seconds`            | histogram | `indexer`                                                                           | Grab upstream fetch-to-stream duration in seconds.                                                                                                                                          |

`/metrics` is not authenticated. If your network is untrusted, restrict access to `/metrics` at the network layer (see [`deployment.md`](deployment.md)).

## Logging

One JSON object per line on stdout with `ts`, `level`, `msg`, plus `method`, `path`, `status`, `duration_ms` for requests. `path` retains only the URL path and allowlisted query parameters `t`, `limit`, and `offset`; all other query parameters (including `apikey`, `guid`, and `q`) and all headers are dropped. Upstream failures log indexer name and reason without full upstream URLs or credentials.

The minimum emitted severity is `logging.level` (default `info`), overridden by a non-empty `LOG_LEVEL` environment variable. Lower-severity log lines are suppressed.
