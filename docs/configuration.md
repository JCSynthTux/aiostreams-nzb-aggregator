# Configuration reference

The aggregator reads two YAML files at startup:

- **Config** (`CONFIG_PATH`, non-secret settings) — see [`config.example.yaml`](../config.example.yaml).
- **Secrets** (`SECRETS_PATH`, client keys, grab secret, upstream API keys, optional `redisUrl`) — see [`secrets.example.yaml`](../secrets.example.yaml).

Both files are mandatory and loaded once at startup; **there is no hot reload** — edit the files and restart the process/container. Every replica must mount identical contents.

Real `config.yaml`/`secrets.yaml` files and the `/config/`, `/secrets/` directories are git-ignored; only `*.example.yaml` files are tracked. Never commit real secrets.

Unknown keys are rejected at startup with an error naming the JSON path, the unexpected key, and the accepted keys for that object, so a typo or misplaced setting can no longer silently disable a feature (for example, quota keys must be under `indexers[].quotas`). Keys prefixed `x-` or `_` are ignored recursively at any level and can be used for YAML anchors/comments or editor extensions; no other extra keys are accepted. Secrets errors name key names only and never echo values.

## Environment variables

| Variable       | Default                                                             | Description                                                                                                                                     |
| -------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `CONFIG_PATH`  | `./config.yaml` (local); container image sets `/config/config.yaml` | Path to the config YAML file.                                                                                                                   |
| `SECRETS_PATH` | `/secrets/secrets.yaml`                                             | Path to the secrets YAML file.                                                                                                                  |
| `PORT`         | `server.port` (`8080`)                                              | Overrides `server.port`. Must be an integer from 1 to 65535. An empty or non-numeric value aborts startup.                                      |
| `LOG_LEVEL`    | `logging.level` (`info`)                                            | Overrides `logging.level`. One of `debug`, `info`, `warn`, `error`. An empty value is treated as unset; any other invalid value aborts startup. |

Precedence: `PORT` overrides `server.port`; non-empty `LOG_LEVEL` overrides `logging.level`. Empty `CONFIG_PATH`/`SECRETS_PATH` fall back to their defaults. No other environment variables are read (Bun itself may honour runtime variables such as `NO_PROXY` for outbound fetch behaviour).

## `logging`

| Field       | Type                                | Default | Meaning                                                                                                                                                                         |
| ----------- | ----------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `level`     | `debug`, `info`, `warn`, or `error` | `info`  | Minimum severity written to stdout as structured JSON lines. Overridden by a non-empty `LOG_LEVEL`.                                                                             |
| `logTitles` | boolean                             | `false` | When `true`, `/api` search request logs include the raw URL-decoded `q` title query. When `false`, only `qHash` (first 12 hex chars of SHA-256 of the decoded title) is logged. |

## `server`

| Field           | Type                                                                | Default                     | Meaning                                                                                                                                    |
| --------------- | ------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `port`          | integer 1–65535                                                     | `8080`                      | HTTP listen port (all interfaces). Overridden by `PORT`.                                                                                   |
| `publicBaseUrl` | optional absolute `http`/`https` URL, no credentials/query/fragment | unset                       | Base URL used to build enclosure (grab) URLs. Trailing slashes are stripped. Strongly recommended behind reverse proxies or any TLS setup. |
| `name`          | non-empty string                                                    | `aiostreams-nzb-aggregator` | Server title in the `t=caps` document and RSS channel title.                                                                               |

### `publicBaseUrl` behind reverse proxies

When `publicBaseUrl` is set, every emitted enclosure URL starts with it, for example `https://nzb.example.com/api?t=get&guid=...&apikey=...`.

When unset, the aggregator derives the origin from the request's direct scheme and `Host` header. `X-Forwarded-Proto` and `X-Forwarded-Host` are **ignored** (there is no trusted-proxy configuration). Consequences:

- Behind a TLS-terminating reverse proxy that forwards plain HTTP, links will be `http://` and can fail with mixed-content errors in browsers/AIOStreams. **Set `publicBaseUrl` to the external HTTPS URL.**
- A malformed or missing `Host` header causes `/api` requests to fail with HTTP 400 and Newznab error code 200 rather than emitting attacker-controlled URLs.
- A startup warning is logged when `publicBaseUrl` is unset.

The proxy should still preserve the `Host` header.

## `aggregator`

| Field                             | Type                                          | Default                          | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------- | --------------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `searchTimeoutMs`                 | positive integer                              | `10000`                          | Default per-indexer search timeout in milliseconds. Stays armed until the upstream response body is fully read.                                                                                                                                                                                                                                                                                                               |
| `maxResults`                      | positive integer                              | `1000`                           | Maximum merged result window. Client `limit` is clamped so `offset + limit <= maxResults`. Upstream page 1 uses `limit = min(offset + limit, maxResults, indexer.maxUpstreamLimit)` at `offset=0`; extra pages use the same limit at `offset += limit`. `t=caps` advertises `limits max = min(maxResults, Σ enabled maxUpstreamLimit × maxUpstreamPages)`.                                                                    |
| `maxUpstreamPages`                | integer 1–3                                   | `2`                              | Maximum sequential upstream pages fetched per indexer for one search. Page 2+ is only requested when page 1 is full, upstream still reports more rows (`total > offset + limit` or no `total`), the merged unique count so far is below the requested window (`offset + limit`), and the paging budget allows it. `1` disables extra paging.                                                                                  |
| `pagingBudgetMs`                  | positive integer                              | `2500`                           | Time budget in milliseconds for all upstream paging beyond page 1 across one search, measured from the start of the search. Paging stops when exhausted; already-fetched items are kept and the indexer outcome is marked `partial: true`.                                                                                                                                                                                    |
| `quotaStoreTimeoutMs`             | positive integer                              | `500`                            | Per-operation timeout in milliseconds the quota store applies to Redis (connection attempt and each command). Not a secret; the effective timeout appears in the quota store's own timeout warning message, and the value is never exposed in a client-facing response, a metric label, or an error message. See [Quota store timeout](#quota-store-timeout).                                                                 |
| `grabLinkTtlHours`                | positive number (fractions allowed)           | `24`                             | Lifetime of signed grab links in hours. Tokens are rejected at or after expiry.                                                                                                                                                                                                                                                                                                                                               |
| `upstreamUserAgent`               | non-empty string                              | desktop Chrome User-Agent string | User-Agent sent to upstream indexers. The inbound client's User-Agent is never forwarded.                                                                                                                                                                                                                                                                                                                                     |
| `proxyUrl`                        | optional absolute `http`/`https` URL, or `""` | unset                            | Global HTTP(S) proxy for upstream search and grab requests. Empty/absent means direct. URL credentials are supported and never logged.                                                                                                                                                                                                                                                                                        |
| `dedupAcrossIndexers`             | boolean                                       | `false`                          | Default `false` deduplicates only within each indexer and keeps one result per release per indexer (matching native AIOStreams indexers; AIOStreams dedups across addons itself). Set `true` to collapse identical releases across indexers, keeping the lowest-`priority` indexer's item. Missing sizes never count as a duplicate title match.                                                                              |
| `languageInference.enabled`       | boolean                                       | `false`                          | Opt-in title-based audio/subtitle language inference. When `true`, search items without an upstream `language` attribute get inferred Newznab `language`/`subs` attributes plus provenance attrs. Never overrides upstream attributes.                                                                                                                                                                                        |
| `languageInference.minConfidence` | `high` or `medium`                            | `high`                           | Minimum confidence required to emit inferred attributes. `high` requires an anchor (movie year or TV `SxxExx`/`1x19`); `medium` also emits whole-title scans when no anchor exists.                                                                                                                                                                                                                                           |
| `titleNormalisation.enabled`      | boolean                                       | `false`                          | Opt-in conservative title normalisation. When `true`, release-title tokens after the movie-year/TV-episode anchor that AIOStreams provably cannot parse are rewritten into forms its parser accepts (e.g. `EAC3D` → `EAC3 5.1`, `AAC2.0` → `AAC 2.0`), with `aggregatorTitleNormalised`/`aggregatorTitleRewrites` provenance attrs. Disabled keeps titles byte-identical; language inference always reads the original title. |
| `quotaDefaults`                   | optional `{ api?, nzb? }` partial quota map   | unset                            | Default `limit`, `reset`, `resetTime`, and `timezone` fields merged under each indexer's finite `quotas.<unit>`; indexer values win per field. Only units present under an indexer's `quotas` are enabled. For `unlimited` units, `resetTime`/`timezone` from the matching unit default still define the metric window when present (else `00:00` UTC).                                                                       |

### Proxy and User-Agent precedence

Applied per indexer at startup:

- **Proxy**: indexer `proxyUrl` if the key is present (an empty string `""` forces a direct connection for that indexer, even when `aggregator.proxyUrl` is set), otherwise `aggregator.proxyUrl`, otherwise direct.
- **User-Agent**: indexer `userAgent` if present, otherwise `aggregator.upstreamUserAgent`.
- **Timeout**: indexer `timeoutMs` if present, otherwise `aggregator.searchTimeoutMs`.
- **Upstream limit cap**: indexer `maxUpstreamLimit` if present, otherwise `aggregator.maxResults`.

The inbound request's User-Agent is never forwarded upstream.

### Quota store timeout

`aggregator.quotaStoreTimeoutMs` sets the per-operation timeout, in milliseconds, that the quota store applies to Redis. It is a positive integer defaulting to `500` with no upper bound; omitting the key keeps today's behaviour exactly. It is not a secret; the effective timeout appears in the quota store's own timeout warning message, and the value is never exposed in a client-facing response, a metric label, or an error message. A single value governs both the connection attempt and each command (`EVAL` for reservations and exhaustion marking, `MGET` for status reads), so the timeout is per operation rather than per request.

The cost is per operation, not per request: the aggregator reserves one quota unit per upstream page per indexer before each upstream fetch, so a search that fans out to several indexers can pay the configured timeout more than once while Redis is unresponsive. Fail-open behaviour is unchanged — the search still reaches the upstream indexers and succeeds — so raising `quotaStoreTimeoutMs` trades latency for a longer wait before failing open. See [Requests still going out after quota](troubleshooting.md#requests-still-going-out-after-quota) and [Redis for quota tracking](deployment.md#redis-for-quota-tracking).

## `indexers[]`

Each entry is one upstream indexer: Newznab by default, or EasyNews when `provider: easynews` is set (see [Native EasyNews provider](#native-easynews-provider)). Names must be unique and non-empty.

| Field              | Type                                                       | Default                        | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------ | ---------------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`             | non-empty string, unique                                   | required                       | Identifier used in logs, metrics labels, `sourceIndexerName`, grab tokens, and the secrets join.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `url`              | absolute `http`/`https` URL, no credentials/query/fragment | required                       | Upstream Newznab base URL. Only its origin (scheme, host, port) is used; upstream enclosure URLs must share this origin or a host in `grabHosts`.                                                                                                                                                                                                                                                                                                                                                                                        |
| `apiPath`          | path starting with `/`, no `?`, `#`, or whitespace         | `/api`                         | Path appended to `url` for upstream queries.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `enabled`          | boolean                                                    | `true`                         | If `false`, the indexer is never queried and does not need an API key.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `timeoutMs`        | optional positive integer                                  | `aggregator.searchTimeoutMs`   | Per-indexer upstream timeout (search and grab).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `userAgent`        | optional non-empty string                                  | `aggregator.upstreamUserAgent` | Per-indexer User-Agent override.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `proxyUrl`         | optional absolute `http`/`https` URL, or `""`              | inherit global                 | Per-indexer proxy override; `""` forces direct.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `priority`         | integer                                                    | `100`                          | Lower wins. Selects the surviving item in deduplication and breaks exact-`pubDate` ties; does not reorder items with different dates.                                                                                                                                                                                                                                                                                                                                                                                                    |
| `catMode`          | `passthrough` or `strip`                                   | `passthrough`                  | `strip` omits `cat` entirely and takes precedence over `catMap`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `catMap`           | mapping of non-empty string to non-empty string            | unset                          | Maps each effective `cat` code to an upstream code; unmapped codes pass through unchanged.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `grabHosts`        | list of bare hostnames (no scheme/port/path)               | `[]`                           | Extra exact hostnames trusted for enclosure URLs, grab tokens, and grab redirects in addition to `url`'s origin. Lowercased on load.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `maxUpstreamLimit` | optional positive integer                                  | `aggregator.maxResults`        | Caps the per-request upstream `limit` sent to this indexer (set to the indexer's advertised `limits max`, e.g. `100`). Extra pages request the same limit at the next offset.                                                                                                                                                                                                                                                                                                                                                            |
| `quotas`           | optional `{ api?, nzb? }` quota map, or `unlimited`        | unset                          | Daily quota configuration per unit: `api` counts upstream search page requests, `nzb` counts upstream grab fetches. Finite unit fields: `limit` (integer ≥ 1), `reset` (`daily`), `resetTime` (`HH:MM`), `timezone` (IANA, default `UTC`). Mark a unit unlimited with `api: unlimited` / `nzb: unlimited`, or both units with `quotas: unlimited`; `limit: "unlimited"` is rejected. Finite quotas require `redisUrl` in secrets; unlimited-only configs count usage only when `redisUrl` is set. See [Indexer quotas](#indexer-quotas). |

## Example `config.yaml`

Annotated example modelled on a three-indexer setup (Miatrix, AltHub, NinjaCentral) with placeholder hosts. Replace hosts with your indexers' real Newznab base URLs; do not include `/api` in `url` (it is `apiPath`).

```yaml
server:
  # HTTP listen port; overridden by the PORT env var.
  port: 8080
  # External URL clients use to reach the aggregator. Enclosure/grab links
  # are built from this value plus /api?t=get...
  publicBaseUrl: https://nzb.example.com
  # Title shown in t=caps and the RSS channel.
  name: aiostreams-nzb-aggregator

aggregator:
  # Default per-indexer timeout in milliseconds (covers headers + body read).
  searchTimeoutMs: 10000
  # Maximum merged result window; caps `limits max` at the achievable paging
  # depth min(maxResults, sum(enabled maxUpstreamLimit * maxUpstreamPages)).
  maxResults: 1000
  # Sequential upstream pages per indexer for one search (1-3). 1 disables
  # extra paging. Default: 2.
  maxUpstreamPages: 2
  # Time budget (ms, from search start) for paging beyond page 1.
  # Default: 2500.
  pagingBudgetMs: 2500
  # Signed grab link lifetime in hours.
  grabLinkTtlHours: 24
  # User-Agent sent upstream. Omit to use the built-in desktop Chrome UA.
  upstreamUserAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
  # Optional global proxy for all upstream searches and grabs.
  # proxyUrl: "http://proxyuser:proxypass@proxy.example.com:8080"
  # Keep one result per indexer for the same release (default false);
  # set true to collapse identical releases across indexers here.
  # dedupAcrossIndexers: false

logging:
  # debug | info | warn | error; overridden by LOG_LEVEL.
  level: info
  # Log raw `q` title queries in request logs (default false logs only qHash).
  # logTitles: false

indexers:
  - name: miatrix
    url: https://nzb.example.net # placeholder: Miatrix Newznab base URL
    apiPath: /api
    enabled: true
    timeoutMs: 10000
    priority: 10
    catMode: passthrough
    # Per-request limit cap (this indexer's advertised limits max). With
    # maxUpstreamPages: 2 and three such indexers, caps advertises 600.
    maxUpstreamLimit: 100

  - name: althub
    url: https://api.althub.example.com # placeholder: AltHub Newznab base URL
    apiPath: /api
    enabled: true
    timeoutMs: 15000
    # Optional per-indexer proxy/User-Agent overrides:
    # proxyUrl: ""                       # empty string forces a direct connection
    # userAgent: "Mozilla/5.0 (X11; Linux x86_64) ..."
    priority: 20
    catMode: passthrough
    catMap:
      "2000": "2040" # Movies -> Movies/HD for this indexer
      "5000": "5040" # TV -> TV/HD for this indexer
    maxUpstreamLimit: 100

  - name: ninjacentral
    url: https://api.ninjacentral.example # placeholder: NinjaCentral Newznab base URL
    apiPath: /api
    enabled: true
    priority: 30
    catMode: passthrough
    maxUpstreamLimit: 100
    # Add only if this indexer serves NZB files from a different host:
    # grabHosts:
    #   - downloads.ninjacentral.example
```

## Example `secrets.yaml`

```yaml
auth:
  # Client API keys accepted on /api via `apikey` query param or X-Api-Key.
  # Use one per client/deployment so they rotate independently; AIOStreams
  # users enter one of these as the addon API key.
  apiKeys:
    - "replace-with-client-key-for-aiostreams-0001"
    - "replace-with-client-key-for-aiostreams-0002"

# HMAC-SHA256 key for signed grab tokens. At least 32 characters; generate
# with: openssl rand -base64 48
# Use the SAME value on every replica. Rotating it invalidates all
# outstanding grab links.
grabSecret: "replace-with-openssl-rand-base64-48-output-at-least-32-chars"

# Upstream indexer API keys, joined to config.yaml indexers by exact `name`.
# Every enabled indexer needs a non-empty key; disabled ones may omit it.
# Unmatched entries are ignored.
indexers:
  - name: miatrix
    apiKey: "replace-with-miatrix-upstream-api-key"
  - name: althub
    apiKey: "replace-with-althub-upstream-api-key"
  - name: ninjacentral
    apiKey: "replace-with-ninjacentral-upstream-api-key"
```

### Secrets reference

| Field            | Type                                   | Meaning                                                                                                                                                                                                                                      |
| ---------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth.apiKeys[]` | non-empty list of non-empty strings    | Client API keys accepted on `/api` via `apikey` query parameter or `X-Api-Key` header. These are the keys AIOStreams users configure.                                                                                                        |
| `grabSecret`     | string, at least 32 characters         | HMAC-SHA256 key for stateless grab tokens. Generate with `openssl rand -base64 48`. Must be identical across all replicas. Rotating it invalidates all outstanding grab links.                                                               |
| `indexers[]`     | list of `{ name, apiKey }`             | Upstream API keys joined to config `indexers` by `name`. Enabled indexers must have a non-empty key; unknown names are ignored.                                                                                                              |
| `redisUrl`       | optional `redis://` or `rediss://` URL | Shared Redis URL for quota counters. Required when any enabled indexer configures a finite quota limit; optional for unlimited-only quota configs (counters are kept only when set) and unnecessary without quotas. Never logged or exposed. |

Client key authentication: the `apikey` query parameter is authoritative when present (a wrong query key does not fall back to `X-Api-Key`). Keys are compared in constant time. Rotating a client key requires restarting the aggregator and updating AIOStreams (existing enclosure links embed the old key and stop authenticating).

Secrets are never written to logs, error messages, metrics labels, HTTP responses, or health endpoints. Errors name settings or indexer names, never values. Proxy URLs (including credentials) are never logged.

## Indexer quotas

Optional per-indexer daily quotas for API search-page requests (`api`) and NZB grab downloads (`nzb`). Quota usage is tracked in Redis so it survives restarts and is shared by replicas. See [`docs/diagrams/quota-reservation-sequence.svg`](diagrams/quota-reservation-sequence.svg) for the reservation flow and [`docs/diagrams/quota-lifecycle.svg`](diagrams/quota-lifecycle.svg) for the available → exhausted → reset lifecycle.

```yaml
aggregator:
  quotaDefaults:
    api: { limit: 1000, reset: daily, resetTime: "00:00", timezone: "UTC" }
    nzb: { limit: 500, reset: daily, resetTime: "00:00", timezone: "UTC" }
indexers:
  - name: althub
    url: https://api.althub.co.za
    quotas:
      api: { limit: 1000, reset: daily, resetTime: "00:00", timezone: "Africa/Johannesburg" }
      # VIP indexer: API requests are capped, grabs are unlimited.
      nzb: unlimited
  - name: free-indexer
    url: https://nzb.example.org
    # Shortcut: both api and nzb are unlimited.
    quotas: unlimited
```

```yaml
# secrets.yaml (required when any enabled indexer has a finite limit)
redisUrl: redis://redis.aiostreams-nzb-aggregator.svc:6379/0
```

Rules:

- `quotas` is optional per indexer and each unit (`api`, `nzb`) is optional. Only units explicitly present under an indexer's `quotas` are enabled; an indexer without `quotas` (or with `quotas: {}`) is never rate-limited or counted by the aggregator even when `quotaDefaults` is set.
- **Unlimited forms:** mark a unit unlimited with `api: unlimited` or `nzb: unlimited`, or both units with the indexer-level shortcut `quotas: unlimited`. An explicit `unlimited` overrides any finite `limit` in `aggregator.quotaDefaults` for that unit. Use only these forms: `limit: "unlimited"` (or YAML `limit: null`) is rejected at startup with a `ConfigError` pointing at `api: unlimited`.
- **Unlimited semantics:** an unlimited unit is never denied or skipped by local quota enforcement. When a quota store exists (`redisUrl` configured), usage is still counted through the same key/INCR path (the Lua script receives the sentinel `9007199254740991`; metrics export `+Inf`), `aggregator_indexer_quota_exhausted` stays 0, and `aggregator_indexer_quota_resets_at_seconds` follows the unit's daily window (`aggregator.quotaDefaults.<unit>` `resetTime`/`timezone` when present, otherwise `00:00` UTC). If the upstream reports an in-band limit error for an unlimited unit anyway, the aggregator logs a warning with `configured: "unlimited"` suggesting a numeric limit, and honours the exhaustion for the current window (skipped/denied until reset).
- Each finite unit merges field by field: indexer value, then `aggregator.quotaDefaults.<unit>`, then the default `timezone: "UTC"`. `limit` (integer ≥ 1), `reset` (currently only `daily`), and `resetTime` (`HH:MM`, `00:00`–`23:59`) must resolve; `timezone` must be a valid IANA name and is used for the daily reset wall-clock time, including across DST transitions (23 h/25 h days and 30-minute DST zones).
- **Only finite caps require `redisUrl` in secrets:** any enabled indexer with at least one finite quota unit requires it, and startup fails with a `ConfigError` naming `redisUrl` otherwise. When every configured quota unit is unlimited and no `redisUrl` is supplied, startup succeeds and the runtime stays stateless: no quota store or Redis client is created, only `aggregator_indexer_quota_limit` (`+Inf`), `_exhausted` (0), and `_resets_at_seconds` are exported (no `_used` series and no `aggregator_quota_store_*` series). If `redisUrl` is supplied, unlimited-unit usage is counted. Disabled indexers may carry quotas without Redis. No quotas anywhere means no quota series at all and the fully stateless runtime.
- **Behaviour:** before dispatch, search reserves one `api` unit per upstream page (including paging pages) and grab reserves one `nzb` unit per grab. A denied page 1 makes that indexer `skipped` with `reason: "quota_api"` (no upstream call, no request metric); a denied page 2+ keeps earlier pages and marks the indexer `partial` with `reason: "quota_api"`. A denied grab returns **HTTP 200** with `Content-Type: application/xml` and Newznab `<error code="900" description="Indexer quota exceeded (nzb); resets at 2027-01-01T00:00:00+02:00"/>` (reset time in the quota's timezone). Exhausted indexers remain enabled for `t=caps` and are skipped only at request time.
- **In-band sync:** an upstream Newznab `<error>` with code `429` or a quota-limit description (request/api/daily/download/nzb/query/rate limit reached/exceeded, quota exceeded/exhausted) or an HTTP 429 marks the unit exhausted for the current window and classifies the outcome as `quota_exhausted` instead of `invalid_response`. Search targets `api`; grab targets `nzb` when the description mentions `nzb`/`download`, otherwise `api`. For an unlimited unit the warning carries `configured: "unlimited"` and the denial's `quota.limit` is logged as `"unlimited"`.
- **Automatic reset:** at `resetTime` in the configured timezone the window start changes, a new Redis counter key is used (previous keys expire via TTL), usage restarts at 0, and the indexer is automatically re-enabled with an `indexer quota available` info log. Config is never rewritten.
- **Fail-open:** if Redis is down, slow, or errors (the configured `aggregator.quotaStoreTimeoutMs` per-operation timeout, `500` ms by default), searches and grabs still proceed uncounted; `aggregator_quota_store_up` becomes 0, `aggregator_quota_store_errors_total{op}` increments, and one warning is logged per outage transition (with recovery logged once). See [`troubleshooting.md`](troubleshooting.md#indexer-quota-exceeded).
- **Shared-key headroom:** if other tools or deployments use the same upstream API key, local counters cannot see their usage. Set `limit` slightly below the real cap (for example 5–10% lower, or `950` for a `1000` cap) so the aggregator stops before the upstream hard limit is hit; in-band errors still mark the window exhausted.

## Category handling

The default movie/TV category list (also advertised by `t=caps`) is:

```
2000,2010,2020,2030,2040,2045,2050,2060,2070,2080,2090,5000,5010,5020,5030,5040,5045,5050,5060,5070,5080,5090
```

The advertised names follow the standard Newznab/NNTMUX tree:

- Movies: 2000 Movies, 2010 Foreign, 2020 Other, 2030 SD, 2040 HD, 2045 UHD, 2050 BluRay, 2060 3D, 2070 DVD, 2080 WEB-DL, 2090 x265.
- TV: 5000 TV, 5010 WEB-DL, 5020 Foreign, 5030 SD, 5040 HD, 5045 UHD, 5050 Other, 5060 Sport, 5070 Anime, 5080 Documentary, 5090 x265.

Some indexers swap individual ids (for example Miatrix swaps 2050/2060); the aggregator advertises and defaults to the standard meanings. AIOStreams ignores caps categories, but other clients route by them.

For each search and each indexer, the effective `cat` is resolved as follows:

1. `catMode: strip` → no `cat` parameter is sent at all (the default list is not sent either). `strip` wins over `catMap`.
2. Otherwise the client's `cat` is used when provided and non-blank; if the client omitted/blanked `cat`, the default list above is used.
3. If `catMap` is set, each comma-separated code is replaced when mapped and kept unchanged when not mapped.

This ensures clients that omit `cat` (AIOStreams' default query style) still get the categories advertised by `t=caps`.

## Result limits and upstream widening

- Client `offset` defaults to `0`; client `limit` defaults to `100`. Both must be non-negative integers, otherwise the request fails with HTTP 400 / Newznab code 200.
- Effective page: `limit = min(client limit, maxResults - offset)`. If `offset >= maxResults`, no upstream indexer is queried and an empty result set is returned (still HTTP 200).
- Because the aggregator merges results from several indexers and deduplicates them, it cannot ask upstreams for just one page. It asks each indexer for everything up to the end of the requested page: **`upstreamLimit = min(offset + limit, maxResults, indexer.maxUpstreamLimit)`**, with page 1 at **`offset=0`**. Example: `maxResults: 1000`, `limit=10`, `offset=20` → page 1 `limit=30, offset=0`; then the merged/deduplicated/sorted set is sliced to items `[20, 30)`.
- **Depth-aware paging:** after page 1, an indexer is asked for another page (`offset += limit`, same `limit`) only when all of these hold: page 1 (or the previous page) returned a full page of `limit` raw upstream items; upstream `<newznab:response total>` (when present) is greater than `offset + limit`; the merged unique count gathered so far is still less than the client's `offset + limit` window; pages fetched for that indexer are below `maxUpstreamPages`; and the shared `pagingBudgetMs` (measured from search start) has not expired. Pages are sequential per indexer; indexers are queried in parallel. Paging stops on a short page, `offset + limit >= total`, budget exhaustion, `maxUpstreamPages`, an error on a later page (already-fetched pages are kept), or once the merged window is already filled. When an indexer still had more upstream rows than were fetched, its outcome carries `partial: true`.
- Quota-aware: every upstream page is a separate API call and counts in `aggregator_indexer_requests_total`/duration metrics; page 1 results already filling the requested window prevent extra pages.
- Paging never extends past a per-indexer `timeoutMs`/`aggregator.searchTimeoutMs` or the shared `pagingBudgetMs` (each extra page's timeout is clamped to the remaining per-indexer and paging budget).
- `maxUpstreamLimit` caps the `limit` sent to one indexer. Many indexers advertise a caps `limits max` of 100; set `maxUpstreamLimit: 100` so the aggregator never asks for more than the indexer accepts. It defaults to `aggregator.maxResults`.
- `t=caps` advertises `limits max = min(aggregator.maxResults, Σ enabled maxUpstreamLimit × maxUpstreamPages)` — the achievable merged depth (for example three enabled indexers with `maxUpstreamLimit: 100` and `maxUpstreamPages: 2` advertise 600). Disabled indexers do not contribute. `<limits default>` remains 100.
- The response's `<newznab:response total>` is `mergedUniqueCount + remainingUpstream`, where `remainingUpstream = Σ max(0, upstreamTotal_i − fetched_i)` over indexers that reported `<newznab:response total>` (`fetched_i` counts raw parsed upstream rows across fetched pages, before mapping drops). When every indexer was fully fetched, `remainingUpstream` is 0 and `total` is the merged deduplicated count. When paging stopped early (pages cap, budget, later-page error), `total` is an honest upper-bound estimate of the unfetched remainder: cross-indexer duplicates in the unfetched rows are not deduplicated, so the true total may be lower. `total` can exceed `maxResults` because it describes upstream rows, not the local page slice.

## `grabHosts`

By default, an upstream enclosure URL is accepted only if its origin (scheme, host, port) equals the indexer's `url` origin. Some indexers return NZB download links on a different hostname (e.g. `downloads.example.net` while the API is `api.example.net`). Without `grabHosts` those items are silently dropped from search results and the log shows one aggregated warning per indexer per search:

```json
{
  "ts": "...",
  "level": "warn",
  "msg": "upstream search items dropped",
  "indexer": "althub",
  "droppedItems": 25,
  "firstEnclosureHost": "downloads.althub.example.com"
}
```

Fix: add the exact hostname to that indexer's `grabHosts` list. Entries are bare hostnames (no scheme, port, or path), matched case-insensitively against the enclosure hostname; they are trusted for enclosure URLs, grab token targets, and grab/search redirect targets. Hosts in `grabHosts` receive the indexer's API key when fetched. Host-rejected drops do **not** increment `aggregator_indexer_errors_total`; other mapping rejections (missing/malformed enclosure, non-HTTP scheme, oversized signed URL) do (`reason="invalid_response"`) and log `dropped` with `reason: "invalid_response"`.

## EasyNews via a Newznab bridge

Optional, transitional route for querying EasyNews. A third-party container exposes EasyNews as a Newznab-compatible indexer, so the aggregator can treat it as an ordinary upstream Newznab indexer; no aggregator code change or new configuration key is involved. A native EasyNews provider is being built in this repository to replace this route.

The bridge is a community project with no declared license, and it is the weakest of the available EasyNews integrations: it returns one page of at most 250 candidates, has no multi-page retrieval and no deduplication, matches titles strictly, and applies hard-coded size and extension filters. Treat it as a trial path.

### Running the bridge

Published image `ghcr.io/sanket9225/easynews_as_indexer` (tags `1.0.2`, `1.0`, `1`, `latest`; base image `python:3.11-slim`). The container listens on port `8081`.

| Environment variable | Required | Meaning                                                                                                                                                                                                         |
| -------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EASYNEWS_USER`      | yes      | EasyNews account username.                                                                                                                                                                                      |
| `EASYNEWS_PASS`      | yes      | EasyNews account password.                                                                                                                                                                                      |
| `NEWZNAB_APIKEY`     | yes      | API key the bridge requires on its `/api`; the upstream project defines a default, so set an explicit long random value instead of relying on it, and mirror the same value in the aggregator's `secrets.yaml`. |
| `PORT`               | no       | Listener port inside the container; defaults to `8081`.                                                                                                                                                         |

#### Worker count

The image's default command starts gunicorn with four workers, each holding its own EasyNews session. EasyNews allows only about two concurrent searches per account, so four workers exhaust the account allowance and can get the account throttled or restricted. Override the command to run a single worker (use one worker with `--threads 2` when exactly two concurrent searches are wanted):

```sh
docker run -d \
  --name easynews-bridge \
  -p 8081:8081 \
  -e EASYNEWS_USER="replace-with-easynews-username" \
  -e EASYNEWS_PASS="replace-with-easynews-password" \
  -e NEWZNAB_APIKEY="replace-with-long-random-api-key" \
  -e PORT=8081 \
  ghcr.io/sanket9225/easynews_as_indexer:1.0.2 \
  gunicorn --bind 0.0.0.0:8081 --workers 1 --threads 1 app:app
```

### Operational notes

- The bridge has no health endpoint. Check it with a capabilities request to its `/api` path and key, which returns static XML without contacting EasyNews:

  ```sh
  curl -fsS "http://localhost:8081/api?t=caps&apikey=replace-with-long-random-api-key"
  ```

- It writes no files and needs no volume.
- Credentials are validated lazily on the first request, not at startup, so a successfully started container does not mean the credentials work.
- It re-authenticates periodically.
- Its only outbound traffic is HTTPS to `members.easynews.com`.

### Registering the bridge with the aggregator

Add the bridge as an ordinary indexer. The exact entries are:

```yaml
# config.yaml
indexers:
  - name: easynews-bridge
    url: http://easynews-bridge:8081
    apiPath: /api
    enabled: true
    timeoutMs: 30000
    priority: 40
    catMode: strip
    maxUpstreamLimit: 100
```

```yaml
# secrets.yaml
indexers:
  - name: easynews-bridge
    apiKey: "replace-with-long-random-api-key"
```

- `url` is the bridge's origin as reachable from the aggregator: its container/network name when both share a Docker/Kubernetes network (`http://easynews-bridge:8081`), or the host's address otherwise. Do not include `/api` in `url`; `apiPath: /api` supplies the path.
- `apiKey` in `secrets.yaml` must equal the bridge's `NEWZNAB_APIKEY`. The secrets entry joins to the config entry by exact `name`.
- `catMode: strip` — the bridge ignores `cat` when filtering, so the category parameter is omitted from upstream queries rather than sent (see [Category handling](#category-handling)).
- `timeoutMs` — the bridge's own upstream timeout is longer than the aggregator's `searchTimeoutMs` default of `10000`, so give it an explicit value (the example uses `30000`).
- `maxUpstreamLimit: 100` — the bridge advertises a maximum of `100` per request.
- No `grabHosts` entry is needed: the bridge's download link points at its own origin, which the aggregator already trusts (see [`grabHosts`](#grabhosts)).

### Known limitations of this route

- The bridge emits no Newznab `<error>` document, so the aggregator can never detect an upstream quota exhaustion in-band. Enforce quotas locally with `indexers[].quotas` (see [Indexer quotas](#indexer-quotas)), or leave the route unlimited.
- The bridge does not filter by category, so a television result can appear in a movie search.
- The bridge can return a valid but empty result set when the upstream service answers with array-shaped data, because it then computes no size for any row and discards every row. See [`troubleshooting.md`](troubleshooting.md#easynews-bridge-returns-an-empty-result-set).

### Terms of service

EasyNews's own agreement permits use by newsreaders and on the website. Running an aggregator against it likely falls outside that agreement. The operator supplies their own credentials and accepts the resulting account-restriction risk.

## Native EasyNews provider

The native provider is built into the aggregator and selected per indexer with `provider: easynews`. It is the primary EasyNews route and replaces the [bridge](#easynews-via-a-newznab-bridge) above, which remains available only as a transitional, configuration-only trial path. Nothing contacts EasyNews unless an enabled indexer declares `provider: easynews` and resolves its own credentials.

### Configuring a native EasyNews indexer

An EasyNews indexer accepts only `name`, `url`, `provider`, `enabled`, `timeoutMs`, `userAgent`, `proxyUrl`, `priority`, `easynews`, and `quotas`. `url` must be exactly `https://members.easynews.com`; the provider contacts only that host. When `provider` is omitted it defaults to `newznab`.

The newznab-only keys `apiPath`, `catMode`, `catMap`, `grabHosts`, and `maxUpstreamLimit` are **rejected** on an EasyNews indexer, and an `easynews` settings object on a newznab indexer is rejected the same way; startup fails naming the unexpected key and the accepted keys for that provider.

`proxyUrl` behaves as for a newznab indexer (see [Proxy and User-Agent precedence](#proxy-and-user-agent-precedence)): an indexer `proxyUrl` overrides `aggregator.proxyUrl`, an omitted key inherits the global proxy, and `""` forces a direct connection for that indexer. EasyNews requests carry HTTP Basic authentication credentials, so a proxy may be wanted for egress control; proxy URLs and their credentials are never logged.

The `easynews` object is optional; all four settings are integers:

| Field                    | Type             | Default | Meaning                                                                                                    |
| ------------------------ | ---------------- | ------- | ---------------------------------------------------------------------------------------------------------- |
| `pageSize`               | `integer 1–1000` | `1000`  | Items requested per EasyNews search page.                                                                  |
| `maxPages`               | `integer 1–10`   | `3`     | Maximum EasyNews pages fetched per search.                                                                 |
| `concurrency`            | `integer 1–2`    | `1`     | Maximum concurrent EasyNews requests for one account, per process.                                         |
| `maxConsecutiveFailures` | `integer 1–10`   | `3`     | Consecutive EasyNews authentication or allowance failures that stop this indexer for the process lifetime. |

#### Credentials

EasyNews credentials live in `secrets.yaml` under `indexers[]` and are joined to config indexers by exact `name`. An EasyNews entry has the shape `{ name, username, password }`; a newznab entry has `{ name, apiKey }`. The two shapes cannot be mixed in one entry, and cross-provider keys are rejected: an EasyNews indexer whose entry carries `apiKey`, or a newznab indexer whose entry carries `username` or `password`, fails startup.

An **enabled** indexer must resolve its provider's credentials at startup or startup fails: both `username` and `password` for EasyNews, a non-empty `apiKey` for newznab. A **disabled** indexer may omit them and is never queried. Secrets are never logged, returned, or written to metrics.

#### Example

```yaml
# config.yaml
indexers:
  - name: easynews
    provider: easynews
    url: https://members.easynews.com
    enabled: true
    timeoutMs: 30000
    priority: 40
    easynews:
      pageSize: 1000
      maxPages: 3
      concurrency: 1
      maxConsecutiveFailures: 3
```

```yaml
# secrets.yaml
indexers:
  - name: easynews
    username: "replace-with-easynews-username"
    password: "replace-with-easynews-password"
```

### Behaviour

- The provider queries the EasyNews members' search endpoint (`/2.0/search/solr-search/advanced`) over HTTPS with HTTP Basic authentication and parses the JSON body regardless of the advertised content type.
- Search supports multi-page retrieval: the effective page count is the smaller of the provider's `easynews.maxPages` and the aggregator's shared `aggregator.maxUpstreamPages`. The depth it contributes to `t=caps` `limits max` is `easynews.pageSize` multiplied by that page count; paging stops when the requested result window is filled, the page budget is reached, the shared `pagingBudgetMs` expires, or the service reports no further results.
- For a television search the provider builds a season-and-episode-aware query (`SxxEyy`, compact `NxEE`, `E`/bare episode, and absolute forms combined in one expression) and accepts only rows matching the requested season and episode, including absolute episode numbering (matched only for a seasonless or season-one search).
- The season-and-episode query searches EasyNews for the release title together with the enumerated episode forms — the `SxxEyy` form, the compact `NxEE` form such as `1x05`, and the bare episode number — joined into one alternation with the pipe character, for example `Show (S01E05 | 1x05 | 05 | 5)`. The pipe is the operator the EasyNews search interprets as alternation; the word `OR` is literal text, and an operator the search cannot interpret silently collapses the result set, so a season-and-episode search would return nothing rather than fail — which is why the query form matters. Every returned row is then checked against the requested season and episode locally, so a row for a different episode never becomes a result.
- Each EasyNews row maps onto the aggregator's normal result item, so deduplication, ordering, title normalisation, and language inference apply unchanged. Unusable rows (missing or unparseable identifier, extension, subject, or signature, or a season/episode mismatch) are dropped and counted in `aggregator_easynews_rows_dropped_total`; rows whose download reference is rejected are also dropped but are not counted in that metric (they are logged as `upstream search items dropped` with `droppedItems`).
- An EasyNews result item is titled with the posting's file name and its extension — the release's actual file name, for example `Cyberpunk.Edgerunners.S02E02.German.DL.2160p.WEB-DL.HEVC-Group.mkv`. When a posting carries no file name of its own, the item is titled with its release subject instead. This matters because language inference reads only the item title: with `aggregator.languageInference.enabled` set, a title carrying markers such as `German` or `DL` now yields a `language` attribute, so a client profile that requires a language can match the result, whereas an item titled with an opaque posting identifier found no markers and emitted no language attribute at all.
- The aggregator reports the inferred language set for an EasyNews release as a comma-separated list (for example `German,English`) in one `language` attribute; the per-track audio languages come from the release's own metadata inside the NZB and appear once the stream starts.
- The title is the release name rather than a posting identifier, so it is usable for a client's own release parsing, and with `aggregator.dedupAcrossIndexers` enabled cross-indexer deduplication can match an EasyNews result against another indexer's result for the same release.
- The NZB is generated at **grab** time, not search time, because the upstream download signature expires. The signed grab token carries only a provider download reference (hash, filename, extension, signature), never EasyNews credentials. A stale signature (HTTP 404 or 410) is refreshed once by a targeted search and the NZB request is retried once; a second failure returns HTTP 500 with Newznab error code 900.
- The resulting NZB contains standard message-id segments, so the client retrieves the postings over its own Usenet connection and needs no EasyNews credentials.

### Operational limits

- **Concurrency is per account, per process.** `easynews.concurrency` (1–2, default 1) caps concurrent EasyNews requests per EasyNews account (keyed by the resolved `username`/`password`, so two indexers configured with the same credentials share one limiter) and covers search pages, signature-refresh searches, and NZB retrieval. The effective limit for a shared account is the **highest** `concurrency` configured among the indexers using that account, so the operator's highest setting is honoured and adding a second indexer on the same account does not make the first one more restrictive. There is no cross-replica limit: running multiple replicas against one EasyNews account is not supported, because each process enforces the limit independently.
- **Circuit breaker.** After `easynews.maxConsecutiveFailures` (1–10, default 3) consecutive authentication (HTTP 401/403) or allowance (empty search response body) failures, the provider stops querying EasyNews for that indexer for the lifetime of the process. The state is exposed as `aggregator_easynews_stopped{indexer}` (1 while stopped) and clears only on process restart; the breaker never resets within the process lifetime. Transient transport and parse failures do not trip it. A stopped indexer's search outcome reports `reason: "provider_stopped"`, not `quota_exhausted`, and stopping itself does not mark any quota exhausted — a stop means the credentials are the problem, while the quota window stays intact (grabs fail with `grab failed` and `reason: "provider_stopped"`).
- **Allowance exhaustion.** When EasyNews signals that the account's request allowance is exhausted (an empty search response body), the aggregator marks the indexer's `api` quota exhausted (when `quotas` is configured) and classifies the outcome as `quota_exhausted`; the next search skips that indexer with `reason: "quota_api"` until the quota window resets. This failure also counts toward `maxConsecutiveFailures`, so repeated allowance failures trip the circuit breaker; once it trips, the stopped state takes precedence and later searches report `provider_stopped`.
- **Unofficial upstream service.** The EasyNews members' endpoints are private and unversioned, so their response shape can change without notice. Rows that cannot be understood are dropped and counted, and a malformed response fails only that indexer.
- Per-indexer `quotas` still apply: each EasyNews search page counts as one `api` unit, and a grab (including a signature-refresh search) consumes quota as described under [Indexer quotas](#indexer-quotas). See [`observability.md`](observability.md#easynews-provider-metrics) for the EasyNews metric families and [`troubleshooting.md`](troubleshooting.md#easynews-provider-stopped) for the failure modes.

### Terms of service

EasyNews's own agreement permits use by newsreaders and on the website. Running an aggregator against it likely falls outside that agreement. The operator supplies their own credentials and accepts the resulting account-restriction risk. No EasyNews credential is bundled, defaulted, or shared between indexers.

## Fail-fast startup validation

The process logs `startup failed` and exits with code 1 **before binding any port** when any of the following occur:

- `CONFIG_PATH` or `SECRETS_PATH` is unreadable or contains invalid YAML.
- Either root document is not a mapping or fails schema validation (wrong types, out-of-range values, invalid URLs, invalid `publicBaseUrl`/proxy URLs, invalid `apiPath`, invalid `grabHosts` hostname, empty `catMap` keys/values).
- An unknown key appears at any level of `config.yaml` or `secrets.yaml` (typos, misplaced settings): the error names the path, the unexpected key, and the accepted keys for that object. Only keys prefixed `x-` or `_` are ignored (stripped recursively before validation).
- Legacy quota key shapes are rejected with a targeted hint: `indexers[].api` / `indexers[].nzb` must be nested under `quotas`, `aggregator.api` / `aggregator.nzb` belong under `aggregator.quotaDefaults`, and `limit: "unlimited"` / `limit: null` must use `api: unlimited` / `nzb: unlimited`.
- Duplicate or blank indexer `name` in config, or duplicate/blank indexer `name` in secrets (`indexers[].name`).
- A configured enabled indexer has no matching non-empty `apiKey` in secrets, or an enabled `provider: easynews` indexer has no matching non-empty `username` and `password`.
- An indexer sets a key its provider does not accept (`apiPath`, `catMode`, `catMap`, `grabHosts`, `maxUpstreamLimit`, or `easynews`), an EasyNews indexer's `url` is not exactly `https://members.easynews.com`, or a secrets entry uses the other provider's credential keys or mixes `apiKey` with `username`/`password`.
- `auth.apiKeys` is empty or contains a blank key.
- `grabSecret` is missing, empty, or shorter than 32 characters (no ephemeral secret is generated).
- `PORT` is not an integer from 1 to 65535, `logging.level`/`LOG_LEVEL` is not `debug|info|warn|error`, or `logging.logTitles` is not a boolean.
- `aggregator.languageInference.enabled` is not a boolean or `aggregator.languageInference.minConfidence` is not `high` or `medium`.
- `aggregator.titleNormalisation.enabled` is not a boolean.
- `aggregator.maxUpstreamPages` is not an integer from 1 to 3, or `aggregator.pagingBudgetMs`/`aggregator.quotaStoreTimeoutMs` is not a positive integer.
- Quota fields are invalid (`limit` not an integer ≥ 1 or written as `limit: "unlimited"`/`null`, unsupported `quotas`/unit form, `reset` not `daily`, `resetTime` not `HH:MM`, invalid `timezone`), a configured finite unit cannot resolve required fields from `quotas`/`quotaDefaults`, `redisUrl` is not a `redis://`/`rediss://` URL, or an enabled indexer configures a finite quota without `redisUrl` in secrets.

## Search forwarding, merging and enclosure validation

- Supported parameters forwarded upstream: `t`, `q`, `imdbid`, `tmdbid`, `tvdbid`, `season`, `ep`, `year`, `cat`. `extended=1` is always sent. `limit` is widened as described above; page 1 sends `offset=0` and each extra page sends the next `offset` with the same `limit`. The caller's `apikey` and all other parameters are never forwarded; the indexer's own key is injected as the `apikey` query parameter.
- Every enabled indexer is queried in parallel. A timeout, network error, non-2xx response, malformed XML, or Newznab error document from one indexer is isolated: that indexer is omitted and the rest still return HTTP 200. If all fail, the response is HTTP 200 with zero items.
- `t=caps` is generated locally without contacting upstream indexers.
- Upstream search response bodies are capped at 32 MiB (declared `Content-Length` or streamed bytes); larger responses are rejected as `invalid_response`.
- Redirects (search and grab) are followed manually, at most 3 hops, only to `http`/`https` URLs on the indexer origin or a `grabHosts` hostname.

### Deduplication rule

By default (`aggregator.dedupAcrossIndexers: false`) deduplication is limited to items from the **same indexer**, so the same release returned by two indexers stays two items — one stream per indexer, like native AIOStreams indexers. Set `aggregator.dedupAcrossIndexers: true` to also deduplicate across indexers.

Within the deduplication scope (one indexer by default, all indexers when enabled), items are grouped as duplicates when any of these hold:

- **Title + size**: both items have the same non-empty normalized title (Unicode lowercase, runs of non-alphanumeric characters collapsed to a single space, trimmed) AND **both** sizes are present and within ±1%. A missing size is never treated as a title duplicate; two items with the same title but materially different sizes (e.g. 1.0 GB vs 4.4 GB) are both kept.
- **GUID**: upstream GUIDs match.
- **URL**: normalized upstream URLs match (credentials, fragment, and `apikey` removed; query parameters sorted).

For each duplicate group the survivor is chosen by lowest `priority`, then indexer `name`, then deterministic input order.

Each result's `<link>` element equals its `<enclosure url>` (the signed aggregator grab URL). The grab URL carries the signed token in both `guid` and `id` query parameters so Newznab-aware clients such as AIOStreams derive a unique, stable NZB identity per item instead of collapsing all items under one URL hash.

### Ordering and pagination

Results are sorted by `pubDate` descending; items with missing or unparseable dates come last. Exact-`pubDate` ties are broken by indexer `priority` ascending, then indexer `name` ascending, then GUID ascending. `offset` and `limit` are applied after merge/dedup/sort.

### Enclosure validation

An upstream enclosure URL is accepted only if it is an absolute `http`/`https` URL whose origin equals the configured `indexer.url` origin or whose hostname is in `indexer.grabHosts`, and the resulting signed aggregator grab URL is at most 2048 characters. Otherwise the item is dropped (logged as described under [`grabHosts`](#grabhosts)). Enclosure `type` is normalized to contain `nzb` (default `application/x-nzb`).

## Language inference from release titles

`aggregator.languageInference.enabled` (default `false`) turns on the Sonarr/Radarr-style title parser designed for indexers that emit no `language`/`subs` attributes. It is deterministic, regex-based, and local: no LLM and no external calls. The marker tables were re-derived for this MIT-licensed project; Sonarr/Radarr are design references only.

When enabled and an upstream item has **no** `language` attribute, the aggregator scans the release title and appends:

- `newznab:attr name="language" value="..."` — comma-joined audio languages (e.g. `German,English`).
- `newznab:attr name="subs" value="..."` — comma-joined subtitle languages (e.g. `English`).
- provenance attributes for debugging: `aggregatorLanguageSource` (`regex`), `aggregatorLanguageConfidence` (`high` or `medium`), and `aggregatorLanguageMatched` (matched markers joined by `|`).

If the upstream item already has a `language` attribute, it is left untouched (no inferred `language`, `subs`, or provenance attributes). With inference disabled, output is unchanged.

### Rules (precedence per class)

1. **Subtitles first.** Language tokens immediately before `Sub`/`Subs`/`Subtitled`/`Subtitle(s)`/`Forced`/`Subforced`/`Hardsub`/`Fansub`/`Esub(s)`/`Legenda(d)` classify as subtitles (e.g. `Ger.Eng.Sub` gives subs `German,English`, no audio). `VOSTFR` and `SUBFRENCH` give subs `French`; `VOST` + language gives that subtitle language; `SUBFORCED` without a language emits nothing. `VF2`/`VFF`/`VFQ`/`VFI`/`TrueFrench` remain audio French.
2. **Explicit audio markers (P0).** `German.DL`/`Ger.DL` gives `German,English`; `Ger.Dub`/`German.Dubbed` gives German; `PLDUB`, `HUNDUB`, `RODUBBED`, `HEBDUB`, `BGAUDIO`, `JAPANESE.AUDIO`, `videomann`, `SwissGerman` map to Polish, Hungarian, Romanian, Hebrew, Bulgarian, Japanese, German, German; `Dublado`/`Brazilian`/`pt-BR` give `Portuguese (Brazil)`; `latino` gives `Latino`; `Castilian`/`Castellano` give Spanish.
3. **Bare language tokens (P1), only if no P0 audio matched.** Full names and 3+-letter codes are case-insensitive whole tokens; two-letter codes are case-sensitive (`DE`, `PL`, `CZ`, `SK`, `BG`, `LT`, `UA`, `JA`; movie adds `EN` and `ES`). `DTS.ES` is ignored (codec tag). Multi-language lists (`ENG-ITA-FRA`, `ENG.GER`) collect every listed language.
4. **Non-adjacent dual-language `DL`.** A whole-token `DL` anywhere after the anchor (never `WEB-DL`/`WEB.DL`/`DLRip` and not a `-DL` release-group suffix) adds `English` when exactly one concrete audio language matched and it is German, French, Italian, Spanish, or Polish. Example: `Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K` gives `German,English` with `aggregatorLanguageMatched` containing `DL(non-adjacent)`; `French.1080p.WEB-DL.DL` gives `French,English`. Explicit multi-language lists (`English.German`, `German.French`), titles that already include English, a bare `DL` with no language token, and `WEB-DL` alone are unchanged; `ML` never adds English.
5. **Generic dub.** A bare `DUB`/`DUBBED` (not a `-DUB` release-group suffix) yields `Dubbed` only when no concrete language matched.
6. **Abstain on ambiguity or silence.** `MULTI`, `ML`, `Dual.Audio`, `Original`/`ORIG`/`Orig`, `VO`, and unmarked titles (including most English scene releases) return no languages. English is **never** inferred from absence of markers. A bracketed language next to `Dual.Audio` (e.g. `[Hindi 5.1]`) still counts.

### Anchor rule and confidence

- Movie: tokens after the last `(19|20)\d\d` year token are scanned (title words before the year are ignored, so `The.Italian.Job.2003` is not Italian).
- TV: tokens after the `SxxExx` or `1x19` episode token are scanned (`S01E14.Germany` is not German; `Germany` never matches whole-token `German`).
- If the expected anchor is absent, the whole title is scanned at `medium` confidence. `minConfidence: high` refuses those matches; `minConfidence: medium` emits them.
- `t=search` picks the TV table when the title has an episode token, otherwise the movie table.

### Limits

Unmarked titles (including most English releases) abstain, and token collisions in titles without an anchor can produce false positives; this is why the feature is opt-in, defaults to `high` confidence, and **never overrides** upstream data. Keep "unknown allowed" in AIOStreams language filters so unmarked releases are not dropped; see [`aiostreams.md`](aiostreams.md#language-attributes-and-sel-filters).

## Title normalisation (opt-in)

AIOStreams reads only the Newznab `language` and `subs` attributes; every other property it displays or filters on (resolution, source/quality, codec, audio format, audio channels, visual tags) is parsed from the release **title** with whole-token regexes that require a delimiter before and after each token. Some scene spellings glue tokens together in ways AIOStreams cannot parse (for example `EAC3D`, where the trailing `D` breaks the audio-tag boundary and drops both audio format and channels).

`aggregator.titleNormalisation.enabled` (default `false`) rewrites only those provably unparseable whole tokens into forms AIOStreams accepts. The original title stays byte-identical when disabled; language inference always runs on the original title, then normalisation (when enabled) rewrites the emitted `<title>`.

| Input token                                                                                                                                  | Rewritten form                                                                                                         | Why                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EAC3D` / `AC3D`                                                                                                                             | `EAC3` / `AC3`, plus `5.1` when the title has no explicit channel token (`2.0`, `5.1`, `6.1`, `7.1`, `stereo`, `mono`) | AIOStreams' `DD+` (`e[ ._-]?ac[ ._-]?3`) and `DD` (`ac[ ._-]?3`) regexes require a delimiter after `3`; the trailing `D` drops the audio tag. Dual-language scene releases imply 5.1 when no channel is stated. Delimiter style is preserved: `EAC3D.DL` → `EAC3.5.1.DL`, `EAC3D DL` → `EAC3 5.1 DL`. |
| Attached channel: `AAC2.0`, `AAC5.1`, `AC32.0`, `EAC35.1`, `DTS5.1`, `DTS7.1`, `TrueHD5.1`, `FLAC2.0`, `Opus5.1`, `PCM2.0` (and `…ch` forms) | Codec and channel separated with the title's delimiter: `AAC2.0` → `AAC.2.0` (or `AAC 2.0`)                            | AIOStreams' audio-channel regexes do not allow the channel to attach to these codecs (only a `DD`/`Dolby Digital` prefix may attach), and `AAC5.1`/`DTS5.1`/`TrueHD5.1` also fail the audio-tag boundary. `DD5.1`, `DDP5.1`, and `DD+5.1` already parse and are left untouched.                       |

Already parseable spellings verified against AIOStreams are **not** rewritten: `DOVI`/`Dolby.Vision` → DV, `HDR10PLUS`/`HDR10-PLUS` → HDR10+, `HEVC10`, `H265`/`H.265`/`x265`, `AVC`/`H264`, `VC-1`, `XVID`, `AV1`, `WEBDL`/`WEB-DL`/`WEB.DL`, `WEBRIP`, `BLURAY`/`BLU-RAY`, `REMUX`, `BDRip`, `HDTV`, `DVDRip`, `CAM`, `TS`, `TC`, `SCR`, `4K`, `UHD`, `2160p`, `1080i`, `720p`, `DD5.1`, `DDP5.1`, `DD+5.1`, `DTS-HD.MA`.

Anchor and safety rules:

- Only tokens **after** the movie year (last `(19|20)\d\d`) or TV `SxxExx`/`1x19` anchor are rewritten; tokens before the anchor are untouched (when no anchor exists the whole title is scanned, same as language inference).
- The release-group suffix (`-GROUP` at the end) is never rewritten; delimiters, year, season/episode, language tokens, and all other text are preserved byte-for-byte.
- When a rewrite happens the item gains `newznab:attr` `aggregatorTitleNormalised="true"` and `aggregatorTitleRewrites` (rewrites joined by `;`, e.g. `EAC3D→EAC3;+5.1`). The original title is not emitted. Unchanged titles get no provenance attrs.
- Search request logs include `titleRewrites`: the number of returned items whose title was rewritten (`0` when disabled or nothing matched).
- The rewritten title feeds deduplication as usual, so equivalent spellings from different indexers normalise to the same title key.

## Logging

One JSON object per line on stdout with `ts`, `level`, `msg`, plus `method`, `path`, `status`, `duration_ms` for requests. `path` retains only the URL path and allowlisted query parameters `t`, `limit`, and `offset`; all other query parameters (including `apikey`, `guid`, and `q`) and all headers are dropped from `path`.

`/api` request log lines also carry structured search identity fields: `tvdbid`, `imdbid`, `tmdbid`, `season`, `ep`, `year`, and `cat` when present in the query; `qHash` (first 12 hex chars of SHA-256 of the URL-decoded `q`) whenever `q` is present; `items` (items returned) and `total` (merged unique + remaining upstream estimate) plus per-indexer `indexers` outcomes (including `pages`, `partial`, and `upstreamTotal`), a nested `languages` summary (`{ inferred, high, medium, abstained }`), and `titleRewrites` (count of returned items whose title was normalised) for searches; and `indexer` for grabs. Raw `q` is logged in a `q` field only when `logging.logTitles` is `true` (default `false`). Correlate a known title with `printf '%s' '<title>' | sha256sum | cut -c1-12` (or `echo -n`), using the exact URL-decoded value including case and spacing. `apikey`, `guid`, headers, and upstream keys are never logged. See [`observability.md`](observability.md#request-log-lines) for field meanings.

The minimum emitted severity is `logging.level` (default `info`), overridden by a non-empty `LOG_LEVEL` environment variable. Lower-severity log lines are suppressed. `logging.logTitles` (boolean, default `false`) controls raw title logging. Upstream failures log indexer name and reason without full upstream URLs or credentials. See [`observability.md`](observability.md) for fields, levels, and all metrics.
