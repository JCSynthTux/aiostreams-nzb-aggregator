# Observability

The aggregator exposes unauthenticated Prometheus metrics at `/metrics` and writes structured JSON log lines to stdout.

## Metrics reference

`GET /metrics` returns Prometheus text exposition format 0.0.4 (`text/plain; version=0.0.4; charset=utf-8`), HTTP 200, no authentication. Metrics are process-local and reset on restart; scrape every replica and aggregate in Prometheus. Label values are low-cardinality: only configured indexer names plus fixed enums — never API keys, queries, titles, GUIDs, client IPs, User-Agents, or upstream URLs.

Every metric family is pre-registered at zero on a fresh process. For each configured indexer (enabled **or** disabled), all label combinations are exposed at 0 before any traffic: every histogram's `_bucket{le=…}` lines plus `_sum` and `_count`, the request counters for all three statuses, the error counters for all five reasons, results/grabs counters, and the active gauge. When quotas are configured, every enabled `(indexer, unit)` quota series plus the quota-store series are pre-registered too; an unlimited-only configuration without Redis omits the `_used` series and quota-store series and seeds `limit=+Inf`, `exhausted=0`, and `resets_at` from configuration. Grafana time-series and `rate()` queries therefore draw zero lines instead of gaps, and a disabled or not-yet-queried indexer still appears with zero series. Values update in place after the first observation.

| Metric                                                     | Type      | Labels              | Meaning                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------- | --------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `aggregator_searches_total`                                | counter   | none                | Accepted client searches (`t=movie`, `t=tvsearch`, `t=search`). Exposed at 0 on a fresh process.                                                                                                                                                                                                                                                                                                               |
| `aggregator_search_duration_seconds`                       | histogram | none                | Total client search duration (all indexers, merge/dedup/sort/paginate), seconds. Buckets, sum, and count exposed at 0 on a fresh process.                                                                                                                                                                                                                                                                      |
| `aggregator_search_results_total`                          | counter   | `indexer`           | Parsed upstream items returned per indexer, counted before deduplication and mapping drops (each upstream page counts). Pre-registered at 0 per configured indexer.                                                                                                                                                                                                                                            |
| `aggregator_indexer_requests_total`                        | counter   | `indexer`, `status` | Upstream HTTP fetches per outcome; `status` is one of `success`, `error`, `timeout`. Covers searches and grabs (each redirect hop and each upstream page is a fetch). A caller disconnect counts as `error` without an `errors_total` entry. Pre-registered at 0 for every status per configured indexer.                                                                                                      |
| `aggregator_indexer_request_duration_seconds`              | histogram | `indexer`           | Upstream request duration in seconds (headers + body read), per upstream page. Pre-registered at 0 for every configured indexer.                                                                                                                                                                                                                                                                               |
| `aggregator_indexer_errors_total`                          | counter   | `indexer`, `reason` | Upstream and mapping failures; `reason` is one of `timeout`, `network`, `http_status`, `invalid_response`, `quota_exhausted`. See below. Pre-registered at 0 for every reason per configured indexer.                                                                                                                                                                                                          |
| `aggregator_active_upstream_requests`                      | gauge     | `indexer`           | Instantaneous in-flight upstream requests per indexer: incremented before the upstream fetch and decremented when the response body completes, errors, or is cancelled. Because requests finish in under a second and scrapes are 15–30 s apart it is usually 0 at scrape time; query `max_over_time(aggregator_active_upstream_requests[5m])` to see peaks. Pre-registered at 0 per configured indexer.       |
| `aggregator_grabs_total`                                   | counter   | `indexer`           | Successful NZB grabs per indexer (upstream returned a successful response body). **Use this to see which indexer supplies the most NZBs**, e.g. `sum by (indexer) (aggregator_grabs_total)`. Failed grabs do not increment it. Pre-registered at 0 per configured indexer.                                                                                                                                     |
| `aggregator_grab_duration_seconds`                         | histogram | `indexer`           | Time in seconds from the verified grab request (after token validation, before quota reservation) until the upstream response prefix is classified and NZB streaming starts, including quota reservation, redirects, upstream fetch, and response-prefix classification. It stops at stream start and excludes streaming the rest of the body to the client. Pre-registered at 0 for every configured indexer. |
| `aggregator_indexer_quota_limit{indexer,unit}`             | gauge     | `indexer`, `unit`   | Per-window quota limit for `unit` `api` or `nzb`: a finite number, or `+Inf` for an explicitly configured unlimited unit. Read from config/mirror; pre-registered per configured enabled quota unit. A missing series means quotas are not configured for that unit.                                                                                                                                           |
| `aggregator_indexer_quota_used{indexer,unit}`              | gauge     | `indexer`, `unit`   | Quota units consumed in the current window (counted for unlimited units too when a quota store exists), from the in-memory mirror refreshed every 30 s. Absent for unlimited-only configs without a quota store.                                                                                                                                                                                               |
| `aggregator_indexer_quota_exhausted{indexer,unit}`         | gauge     | `indexer`, `unit`   | 1 when a finite quota reached `used >= limit` or an in-band upstream limit error marked the window exhausted (indexer skipped/denied until reset), otherwise 0. Unlimited units stay 0 unless the upstream reported a limit in-band.                                                                                                                                                                           |
| `aggregator_indexer_quota_resets_at_seconds{indexer,unit}` | gauge     | `indexer`, `unit`   | Unix timestamp of the current window's next reset (for unlimited units: `quotaDefaults.<unit>` `resetTime`/`timezone` when set, else `00:00` UTC).                                                                                                                                                                                                                                                             |
| `aggregator_quota_store_up`                                | gauge     | none                | Present only when a quota store exists (redisUrl configured with quotas): 1 when Redis is reachable, 0 when failing open (`reserve`/`mark`/`refresh` errors or timeouts).                                                                                                                                                                                                                                      |
| `aggregator_quota_store_errors_total`                      | counter   | `op`                | Present only when a quota store exists: failed quota store operations with `op` in `reserve`, `mark`, `refresh`.                                                                                                                                                                                                                                                                                               |

**Unlimited convention (`+Inf`):** an explicitly unlimited unit (`quotas: unlimited`, `api: unlimited`, or `nzb: unlimited`) exports `aggregator_indexer_quota_limit{indexer,unit} +Inf` and is never skipped or denied by local enforcement. When a quota store exists, usage is still counted with the same Redis INCR path so `aggregator_indexer_quota_used` shows real usage; when the only quota config is unlimited and no `redisUrl` is set, the runtime stays stateless and exports `limit=+Inf` with no `_used` series (and no quota-store series). `+Inf` is also valid PromQL: `used / limit` is 0, and ratios should filter with `aggregator_indexer_quota_limit < Inf` (the bundled dashboard does). An omitted `quotas` or `quotas: {}` produces no quota series at all, distinguishing "not configured" from "configured unlimited".

All histograms use the default buckets `0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5, 7.5, 10, 30` seconds (plus `+Inf`). The extra boundaries between 0.5 and 10 seconds keep `histogram_quantile` interpolation smooth for the sub-second to low-second latencies typical of requests, grabs, and searches; this bucket list changed from the previous `0.1, 0.25, 0.5, 1, 2.5, 5` ladder (a pre-1.0 breaking change for any external dashboards or recording rules that assumed the old bounds). `aggregator_grab_duration_seconds` ends when the NZB stream starts, not when the whole body has been delivered.

Because all buckets of a never-observed histogram are 0 (or rate to 0 in a quiet window), `histogram_quantile` returns `NaN` rather than no data. The bundled dashboard's latency panels use 30-minute `rate()` windows for search and upstream latency, a 1-hour window for the sparse grab latency panel, and guard every query with `>= 0`: PromQL comparisons are false for `NaN`, so empty windows are filtered out and Grafana sees a gap that `custom.spanNulls: true` bridges with the last known quantile. Without the guard a `NaN` breaks the line even with `spanNulls` (see [Grafana dashboard](#grafana-dashboard)).

### `aggregator_indexer_errors_total{reason}` semantics

| `reason`           | Incremented when                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `timeout`          | An upstream search or grab request (or its body read) exceeded the indexer's `timeoutMs` / `aggregator.searchTimeoutMs` and was aborted.                                                                                                                                                                                                                                                                                                                                                 |
| `network`          | The upstream fetch failed at the network layer (DNS, connect, TLS, connection reset, stream error before/without timeout), or an unexpected non-upstream exception escaped during search handling.                                                                                                                                                                                                                                                                                       |
| `http_status`      | The upstream returned a non-2xx HTTP status (other than redirects, which are handled separately).                                                                                                                                                                                                                                                                                                                                                                                        |
| `invalid_response` | The upstream response was unusable or rejected: empty body, non-RSS/HTML body, malformed XML, missing/invalid RSS channel or item, non-quota Newznab `<error>` document, response body over 32 MiB, parser failure, rejected/unsafe redirect (non-HTTP(S), untrusted origin, missing `Location`, more than 3 redirects), or a mapping drop other than an untrusted enclosure host (missing/malformed enclosure, non-HTTP(S) enclosure scheme, signing failure, signed URL > 2048 chars). |
| `quota_exhausted`  | An upstream Newznab `<error>` with code 429 or a quota-limit description (request/api/daily/download/nzb/query/rate limit reached/exceeded, quota exceeded/exhausted), or a grab download-limit error. Marks the relevant quota unit exhausted for the current window. Upstream HTTP 429 remains `http_status` during the failed fetch while its outcome reason is `quota_exhausted`.                                                                                                    |

Not counted as errors: valid RSS with zero items (success, zero results), and items dropped only because their enclosure host is not the indexer origin or in `grabHosts` (logged as `droppedItems` warnings instead).

### EasyNews provider metrics

Two provider-scoped families are registered and pre-registered at 0 for every configured indexer (enabled or disabled):

| Metric                                   | Type    | Labels    | Meaning                                                                                                                                                                                                     |
| ---------------------------------------- | ------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `aggregator_easynews_rows_dropped_total` | counter | `indexer` | EasyNews rows dropped as unusable while reading or mapping a page for this indexer (excluding rows with a rejected download reference); watch it when an EasyNews indexer returns fewer rows than expected. |
| `aggregator_easynews_stopped`            | gauge   | `indexer` | 1 when the EasyNews provider has stopped querying EasyNews for this indexer after repeated authentication or allowance failures; 0 otherwise.                                                               |

- `aggregator_easynews_rows_dropped_total` counts EasyNews result rows that arrived but were rejected: missing or unparseable identifier, extension, subject, or signature; or a season/episode mismatch. Rows whose download reference is rejected are also dropped but do not increment this counter; they are logged as `upstream search items dropped` with `indexer`, `droppedItems`, and `firstEnclosureHost`. Look at its rate when an EasyNews indexer returns fewer results than the EasyNews UI shows, to distinguish a sparse upstream from rows being discarded. Each search that drops counted rows also logs `upstream search items dropped` with `indexer` and `dropped`.
- `aggregator_easynews_stopped` is 1 after `easynews.maxConsecutiveFailures` consecutive authentication (HTTP 401/403) or allowance (empty search response body) failures; it clears only on process restart. Alert on it to notice a stopped source before users report missing results, and see [`troubleshooting.md`](troubleshooting.md#easynews-provider-stopped).

## Grafana dashboard

A bundled Grafana 10/11 dashboard for these metrics lives at [`deploy/grafana/dashboards/aiostreams-nzb-aggregator.json`](../deploy/grafana/dashboards/aiostreams-nzb-aggregator.json). It uses a `DS_PROMETHEUS` datasource variable and `instance`/`indexer` filters, and every panel query references only metric families documented above. Panels are grouped under six non-collapsed section rows:

- **Overview** — stat panels for **Searches (24h)** (rounded `increase`), **NZB grabs (24h)** (rounded `increase`), **Upstream error ratio (5m)** (thresholds yellow at 2% and red at 10%), and **Peak in-flight (5m)**, followed by **Search rate (req/s)** and stacked **Upstream requests by indexer** timeseries.
- **Search** — **Search latency (p50 / p90 / p99)**, stacked-bar **Results per indexer (per 5m)** (integer `increase`), the **Results share by indexer (24h)** bar gauge (rounded integer `increase`), and a **Search duration histogram** heatmap over the default latency buckets.
- **Indexers** — stacked **Requests by indexer and status** with fixed semantic status colors (success green, error red, timeout yellow), stacked **Errors by indexer and reason**, **Upstream latency per indexer (p50 / p90)**, and **Peak upstream concurrency (5m)** — the horizontal bar chart described below.
- **NZB grabs** — **Grabs by indexer (24h)** top-10 bar gauge, **Grab rate per indexer**, and **Grab latency (p50 / p90 / p99)**.
- **Quotas** — **API quota used (%) — limited indexers** and **NZB quota used (%) — limited indexers** bar gauges on a `0–1` `percentunit` scale with thresholds at 70% and 90% (unlimited indexers are omitted; see **Quota limits**), **Quota exhausted** (`== 1`, value mapping `1` → `EXHAUSTED` red, `0` → `OK` green), **Quota store up** (value mapping `1` → `UP` green, `0` → `DOWN` red), **Quota limits** table (`+Inf` mapped to "unlimited" alongside used), and **Resets at** table (`dateTimeAsIso`).
- **Errors & health** — **Errors table (24h)** by indexer and reason (rounded integer `increase`, tall enough to show all indexer/reason rows without scrolling) and **Store errors** (`rate(aggregator_quota_store_errors_total[5m])` by `op`).

Timeseries use the `classic` palette by default, bottom legends (hidden on single-series panels), and `multi` tooltips sorted descending; stat panels use an area sparkline. Every panel sets `min: 0`; non-latency panels also set `fieldConfig.defaults.noValue: "0"` so empty results render as 0 instead of gaps.

Latency panels keep `unit: "s"` with 2 decimals and add a `suffix:s` unit override on every field so values render in fixed seconds instead of auto-scaling between `ms` and `s`, `custom.spanNulls: true` (Grafana's "Connect null values"), and a `>= 0` NaN guard on every `histogram_quantile` (`histogram_quantile(...) >= 0` filters out `NaN` so the sample becomes a gap that `spanNulls` bridges). Search and upstream latency use a 30-minute rate window (`rate(...[30m])`); grab latency uses 1 hour (`rate(...[1h])`) because grabs are sparse, so quiet periods carry the last known latency forward and a gap appears only after the window has no observations. The active-request displays never show the raw instantaneous gauge (which is almost always 0 at scrape because requests finish in under a second): the Overview stat **Peak in-flight (5m)** uses `sum(max_over_time(aggregator_active_upstream_requests{...}[5m]))`, and the **Peak upstream concurrency (5m)** bar chart in **Indexers** runs an instant table query with `sum by (indexer) (max_over_time(aggregator_active_upstream_requests{...}[5m]))` to plot the peak number of simultaneous in-flight requests per indexer within each 5-minute window. `max_over_time` runs on the raw gauge range vector (scrape samples) before aggregation so single-scrape peaks are not lost to subquery resolution; peaks are only visible when a scrape lands while a request is in flight, which bursts or slow upstreams make more likely. Rate panels (requests, errors, grabs) use 5 minutes and drop to zero when idle; the error-ratio panel guards its denominator with `clamp_min(..., 1e-9)` so idle periods read 0 rather than NaN. Count panels that show accumulated totals over a window (**Searches (24h)**, **NZB grabs (24h)**, **Results share by indexer (24h)**, **Grabs by indexer (24h)**, **Results per indexer (per 5m)**, and **Errors table (24h)**) wrap their `increase(...)` expressions in `round(...)` with `decimals: 0` so Prometheus extrapolation never displays fractional counts; per-second rate timeseries stay fractional. The **Peak upstream concurrency (5m)** bar chart keeps `decimals: 0` in field defaults, but a `Value` field override clears decimals so Grafana 11 does not collapse half-step axis ticks into duplicate integer labels.

**Import via UI:** In Grafana, open **Dashboards → New → Import**, upload the JSON file, and select your Prometheus datasource for `DS_PROMETHEUS`.

**Provision via files:** Mount `deploy/grafana/dashboards/` at `/var/lib/grafana/dashboards` and [`deploy/grafana/provisioning/dashboards/dashboards.yaml`](../deploy/grafana/provisioning/dashboards/dashboards.yaml) at `/etc/grafana/provisioning/dashboards/dashboards.yaml` (adjust the path in the provider file to match). An optional commented Prometheus datasource example is in [`deploy/grafana/provisioning/datasources/datasources.yaml`](../deploy/grafana/provisioning/datasources/datasources.yaml). See [`deploy/grafana/README.md`](../deploy/grafana/README.md) for a container mount example.

**Kubernetes / kube-prometheus-stack:** Apply [`deploy/grafana/dashboard-configmap.yaml`](../deploy/grafana/dashboard-configmap.yaml). It carries the `grafana_dashboard: "1"` label, so the kube-prometheus-stack Grafana sidecar loads the dashboard automatically. For Helm-managed Grafana, you can alternatively mount it via `grafana.dashboardProviders` and `grafana.dashboardsConfigMaps`; both Helm fragments are shown in [`deploy/grafana/README.md`](../deploy/grafana/README.md). The ConfigMap is generated from the dashboard JSON — edit the JSON, then run `bun run scripts/gen-dashboard-configmap.ts`; `scripts/grafana-dashboard.test.ts` fails if the two drift apart or if a panel references a metric not defined in `src/metrics.ts`.

> Screenshot placeholder: a Grafana screenshot of the dashboard can be added here once available; no image is bundled with the repository.

## Logging

Logs are one JSON object per line on stdout. Every line has `ts` (ISO-8601 UTC), `level`, `msg`, plus event-specific fields.

### Request log lines

Every HTTP request emits one `msg: "request"` line. Core fields (`method`, `path`, `status`, `duration_ms`) are unchanged; `/api` requests add search identity and outcome fields when applicable:

```json
{
  "ts": "2026-01-01T00:00:00.000Z",
  "level": "info",
  "msg": "request",
  "method": "GET",
  "path": "/api?t=tvsearch&limit=100&offset=0",
  "status": 200,
  "duration_ms": 412,
  "tvdbid": "75299",
  "season": "2",
  "ep": "9",
  "qHash": "5451e7723393",
  "items": 40,
  "total": 100,
  "indexers": {
    "althub": { "status": "success", "items": 40, "pages": 1, "upstreamTotal": 40 },
    "miatrix": {
      "status": "success",
      "items": 47,
      "pages": 2,
      "upstreamTotal": 60,
      "partial": true
    },
    "ninjacentral": { "status": "error", "reason": "timeout", "pages": 0 }
  },
  "languages": {
    "inferred": 12,
    "high": 9,
    "medium": 3,
    "abstained": 28
  },
  "titleRewrites": 3
}
```

- **Path redaction allow-list**: `path` keeps only `t`, `limit`, and `offset` query parameters. Every other parameter — including `apikey`, `guid`, `q`, `cat`, `imdbid` — is dropped from `path`. Headers (including `X-Api-Key`), upstream keys, and URLs with query strings are never logged.
- **Search identity fields** (search requests `t=movie|tvsearch|search`):
  - `tvdbid`, `imdbid`, `tmdbid`, `season`, `ep`, `year`, `cat` — copied verbatim from the query when present (ids and codes are not secrets).
  - `qHash` — always logged when `q` is present: first 12 lowercase hex characters of SHA-256 of the exact URL-decoded `q` value (case and spacing preserved).
  - `q` — raw URL-decoded title, logged **only** when `logging.logTitles: true` (default `false`).
  - `items` — number of items returned in the RSS response; `total` — `<newznab:response total>` value: merged unique count plus remaining upstream rows estimated from indexers that reported `upstreamTotal` (see [`configuration.md`](configuration.md#result-limits-and-upstream-widening)).
  - `indexers` — compact per-indexer outcome map for enabled indexers that were queried: `{ status: "success", items: N, pages: P, upstreamTotal?, partial? }` on success, or `{ status: "error", reason, pages: 0 }` where `reason` is `timeout`, `network`, `http_status`, or `invalid_response`. `pages` is the number of upstream pages fetched for that indexer in this search; `upstreamTotal` is the indexer's reported `<newznab:response total>` when present; `partial: true` means more upstream rows remained than were fetched (page cap, time budget, or a later-page error while earlier pages were kept).
  - `languages` — summary of title-based language inference across the returned items: `inferred` is the number of returned items that received inferred `language`/`subs` attributes, split into `high` and `medium` by confidence; `abstained` is every other returned item (inference disabled, upstream `language` present, no markers, ambiguity, or below `minConfidence`). `inferred + abstained = items`; no titles or language values are logged.
  - `titleRewrites` — number of returned items whose title was rewritten by opt-in title normalisation (`aggregatorTitleNormalised="true"`); `0` when disabled or nothing matched. No titles are logged.
- **Grab requests** (`t=get`): `indexer` is the resolved indexer name from the signed token. Streamed `bytes` is not logged: the request line is emitted when the response starts, before the NZB body is streamed to the client, so measuring it would require delaying the log line until the body completes.
- **Caps requests** (`t=caps`): no extra search fields.
- **Request log level**: `/api` requests log at `info`; `/healthz`, `/readyz`, and `/metrics` requests log at `debug` (so `info` logs stay quiet with health probes and scrapes).

#### Correlating a known title without logging titles

With the default `logging.logTitles: false`, compute the expected `qHash` from the exact title value the client sends (URL-decoded, case and spacing preserved):

```bash
echo -n "The Sopranos" | sha256sum | cut -c1-12
# 5451e7723393
```

`printf '%s' "The Sopranos" | sha256sum | cut -c1-12` is equivalent. Set `logging.logTitles: true` only if logs are appropriately protected; then the raw `q` field appears alongside `qHash`.

### Lifecycle and error lines

| `msg`                                                                            | Level | Notable fields                                                                                   |
| -------------------------------------------------------------------------------- | ----- | ------------------------------------------------------------------------------------------------ |
| `server listening`                                                               | info  | `port`, `hostname`                                                                               |
| `shutdown started`                                                               | info  | `drainTimeoutMs` (10000)                                                                         |
| `shutdown complete`                                                              | info  | —                                                                                                |
| `startup failed`                                                                 | error | `error` (message; never contains secret values)                                                  |
| `request failed` / `search request failed` / `grab request failed`               | error | `error` (error name)                                                                             |
| `request rejected: invalid or missing Host header`                               | warn  | —                                                                                                |
| `server.publicBaseUrl is unset; enclosure URLs will use the request Host header` | warn  | `field: "server.publicBaseUrl"`                                                                  |
| `grab token rejected`                                                            | warn  | `reason` (`malformed`, `signature`, `expired`, `invalid_payload`, `scheme`, `indexer`, `origin`) |

### Upstream warn events

Upstream indexer failures log without URLs, query strings, or credentials. A sanitized `detail` (max 120 chars; secrets redacted, URL query strings stripped, credential-like params and tokens redacted, control characters removed) carries a short diagnostic.

| `msg`                                                                                          | Fields                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `upstream rejected request`                                                                    | `indexer`, `reason: "invalid_response"`, `status`, `contentType`, `bodyBytes`, `elapsedMs`, `detail`, `upstreamCode`, `upstreamDescription`. Emitted when the upstream returns a Newznab `<error>` document with code 100, 101, 102, 403, 429, 500, or 501 (bad key, insufficient privileges, quota, server errors). |
| `upstream search response invalid`                                                             | Same fields (with `upstreamCode`/`upstreamDescription` when it was a Newznab `<error>` document) for any other `invalid_response` parse failure.                                                                                                                                                                     |
| `upstream search response too large`                                                           | `indexer`, `reason: "invalid_response"`, `status`, `contentType`, `bodyBytes`, `elapsedMs`, `detail`.                                                                                                                                                                                                                |
| `upstream search failed`                                                                       | `indexer`, `reason` (`timeout`, `network`, `http_status`, `invalid_response`), `status`, `contentType`, `bodyBytes`, `elapsedMs`, `detail`.                                                                                                                                                                          |
| `upstream search items dropped` (host)                                                         | `indexer`, `droppedItems`, `firstEnclosureHost` (first dropped hostname or null). No `reason`, no error metric. Fix with `grabHosts`.                                                                                                                                                                                |
| `upstream search items dropped` (other)                                                        | `indexer`, `reason: "invalid_response"`, `dropped`.                                                                                                                                                                                                                                                                  |
| `upstream query build failed`                                                                  | `indexer`, `reason: "invalid_response"`.                                                                                                                                                                                                                                                                             |
| `upstream request failed` / `upstream response body failed` / `upstream response body aborted` | `indexer`, `reason` (plus `status`, `contentType`, `elapsedMs` on HTTP failures).                                                                                                                                                                                                                                    |
| `grab failed`                                                                                  | `indexer`, `reason`, `status`, `contentType`, `bodyBytes`, `elapsedMs`, `detail`.                                                                                                                                                                                                                                    |
| `upstream quota exhausted`                                                                     | `indexer`, `reason: "quota_exhausted"`, `upstreamCode`, `upstreamDescription`, `quota: {unit, used, limit}` (when configured; `limit` is `"unlimited"` for an unlimited unit), `configured: "unlimited"` when the unit is unlimited, plus response diagnostic fields.                                                |
| `upstream reported quota limit for unlimited unit`                                             | `indexer`, `unit`, `configured: "unlimited"`, `hint`; emitted when an in-band limit signal hits an unlimited unit (the window is still honoured until reset).                                                                                                                                                        |
| `indexer quota exceeded`                                                                       | `indexer`, `unit`, `used`, `limit` (number or `"unlimited"`), `resetsAt` (grab denied locally; no upstream call).                                                                                                                                                                                                    |
| `indexer quota exhausted` / `indexer quota available`                                          | `indexer`, `unit`, `used`, `limit` (number or `"unlimited"`), `resetsAt`, plus `configured: "unlimited"` for unlimited units; transition logs emitted once when a unit exhausts or resets to available.                                                                                                              |
| `quota store unavailable; failing open` / `quota store recovered`                              | `op` (`reserve`, `mark`, `refresh`) and sanitized `detail` on the down transition; one per outage transition plus one on recovery. Redis URLs are never logged.                                                                                                                                                      |

### Log levels

Configured by `logging.level` (default `info`) and overridden by a non-empty `LOG_LEVEL`.

| Level   | Shows                                                                                                                                                 |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `debug` | Everything, including `/healthz`, `/readyz`, `/metrics` request log lines (the only debug-level events currently emitted).                            |
| `info`  | Startup, shutdown, `/api` request log lines, and warnings/errors.                                                                                     |
| `warn`  | Warnings and errors only: upstream failures, dropped items, rejected/failed grabs, unset `publicBaseUrl`, server errors. No per-request `/api` lines. |
| `error` | Errors only: `startup failed`, `request failed`/`search request failed`/`grab request failed`, shutdown/server stop errors.                           |

## Example PromQL alerts

All series are per-process; wrap in `sum`/`sum by` so replicas aggregate cleanly. All metric families and label combinations for configured indexers are pre-registered at 0 on a fresh process, so zero traffic produces zero lines rather than missing series; still use `or vector(0)` for label combinations of indexers removed from configuration.

**High per-indexer error ratio**

```promql
sum by (indexer) (rate(aggregator_indexer_errors_total[5m]))
/
clamp_min(sum by (indexer) (rate(aggregator_indexer_requests_total[5m])), 0.0001)
> 0.2
```

**Indexer timing out (`timeout` rejected request share)**

```promql
sum by (indexer) (rate(aggregator_indexer_errors_total{reason="timeout"}[5m])) > 0
and
sum by (indexer) (rate(aggregator_indexer_requests_total[5m])) > 0
```

**Searches succeeding with zero upstream results** (e.g. broken keys, HTML error pages, host rejects)

```promql
sum(increase(aggregator_searches_total[15m])) > 0
and on()
(sum(increase(aggregator_search_results_total[15m])) or vector(0)) == 0
```

**High search latency (p95 > 5s)**

```promql
histogram_quantile(
  0.95,
  sum by (le) (rate(aggregator_search_duration_seconds_bucket[5m]))
) > 5
```

**Per-indexer request latency (p95 > 8s)**

```promql
histogram_quantile(
  0.95,
  sum by (le, indexer) (rate(aggregator_indexer_request_duration_seconds_bucket[5m]))
) > 8
```

**Stuck in-flight upstream requests**

```promql
aggregator_active_upstream_requests > 20
```

The active gauge is instantaneous, so bare samples usually read 0 at scrape time. To alert on or graph concurrency peaks over a window, wrap the raw gauge in `max_over_time`:

```promql
sum(max_over_time(aggregator_active_upstream_requests[5m])) > 20
```

**Host-rejected drops** have no metric; alert from logs with a log pipeline query such as `msg="upstream search items dropped" AND droppedItems:*` (fields `indexer`, `droppedItems`, `firstEnclosureHost`) and fix with `grabHosts` (see [`troubleshooting.md`](troubleshooting.md#items-dropped-host-rejected)).

**Grab share by indexer** (not an alert; capacity/cost insight):

```promql
sum by (indexer) (increase(aggregator_grabs_total[24h]))
```

**Quota store down (failing open, requests uncounted)**

```promql
aggregator_quota_store_up == 0
```

**Indexer quota nearly exhausted (>90%, finite limits only)**

```promql
(100 * aggregator_indexer_quota_used / clamp_min(aggregator_indexer_quota_limit, 1) > 90) and (aggregator_indexer_quota_limit < Inf)
```

**Indexer quota exhausted**

```promql
aggregator_indexer_quota_exhausted == 1
```

**Quota store errors increasing**

```promql
sum by (op) (rate(aggregator_quota_store_errors_total[5m])) > 0
```

**EasyNews provider stopped (no further queries for that indexer)**

```promql
aggregator_easynews_stopped == 1
```

`aggregator_indexer_errors_total` does not distinguish search from grab failures, and `aggregator_grabs_total` counts only successes; use `grab failed` warn log lines to investigate failing grabs per indexer.
