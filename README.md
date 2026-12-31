# aiostreams-nzb-aggregator

A stateless Newznab-compatible aggregator for [AIOStreams](https://github.com/Viren070/AIOStreams) written in TypeScript on Bun: point AIOStreams at one custom Newznab indexer, and the aggregator fans searches out in parallel to your configured upstream Newznab indexers, merges and deduplicates results, proxies NZB downloads through signed expiring links, and centralizes upstream API keys, HTTP proxying, User-Agent spoofing, and Prometheus metrics.

**Status: pre-release.** Not affiliated with AIOStreams or any indexer.

## Features

- Newznab-compatible `GET /api` supporting `t=caps`, `t=movie`, `t=tvsearch`, `t=search`, and `t=get`.
- Parallel fan-out to enabled upstream indexers with per-indexer timeouts and failure isolation (one failing indexer never fails the search).
- Deduplication (normalized title + size, GUID, and URL) and deterministic ordering by `pubDate`, with `limit`/`offset` pagination over the merged set.
- Depth-aware upstream paging: up to `maxUpstreamPages` (default 2) sequential pages per indexer within a shared `pagingBudgetMs` (default 2500 ms), quota-aware (page 1 already filling the window prevents extra pages), with honest `total` including unfetched upstream rows and `t=caps` advertising the achievable depth.
- Per-indexer category handling: default movie/TV categories when the client omits `cat`, `catMap` remapping, or `catMode: strip`.
- Optional per-indexer **daily API and NZB quotas** tracked in Redis: skip exhausted indexers automatically, return Newznab XML error 900 on denied grabs with the reset time, sync in-band upstream limit errors, fail open when Redis is down, and expose quota usage/reset metrics. Unlimited indexers/units are first-class: `api: unlimited` / `nzb: unlimited` (or `quotas: unlimited`) are never skipped, export `limit=+Inf` with counted usage when Redis is configured, and stay stateless without Redis when every quota is unlimited.
- Stateless HMAC-signed, expiring grab links for NZB downloads, with origin/redirect containment (`grabHosts`) so upstream keys never leak.
- Separate config and secrets YAML files with fail-fast startup validation and secret redaction in logs.
- Optional HTTP proxy, browser-like User-Agent, and upstream result cap per aggregator or per indexer; inbound client User-Agent is never forwarded.
- Prometheus metrics at `/metrics`, `/healthz` and `/readyz` probes, structured JSON logs, graceful shutdown.
- Non-root, read-only container image; stateless Docker and Kubernetes/Flux deployment.
- Automatic semantic-versioned releases and generated changelog from Conventional Commits.

## Architecture

The aggregator is a single HTTP process that is stateless by default. It holds no cache or database and writes nothing to disk; two YAML files (config and secrets) are read once at startup. Per-indexer quotas are the one optional stateful component: when configured, small daily counters live in Redis with bounded TTLs so usage survives restarts and is shared across replicas; without quotas no Redis connection is made. See the [architecture context diagram](docs/diagrams/architecture-context.svg) (interactive: [HTML](docs/diagrams/architecture-context.html)) for the full component view including Redis, Prometheus/Grafana, proxy, and indexers. Searches fan out concurrently to the enabled indexers, each called with its own API key, proxy, User-Agent, timeout, category mapping and result cap. Results are validated, attributed to their source indexer, merged, deduplicated, sorted and paginated. Every enclosure URL returned to the client points back at the aggregator's own `/api?t=get` with a signed, expiring `guid` token; on grab, the aggregator re-validates the token and target, then streams the NZB from the source indexer.

```text
                         search path
AIOStreams ──GET /api?t=movie&q=...&apikey=<client key>──▶ aggregator
                                                            ├─▶ indexer A  ...&apikey=<A key>
                                                            ├─▶ indexer B  ...&apikey=<B key>
                                                            └─▶ indexer C  ...&apikey=<C key>
           ◀── RSS items; enclosure =
               <publicBaseUrl>/api?t=get&guid=<signed token>&apikey=<client key>

                         grab path
AIOStreams ──GET enclosure URL (t=get)──────────────────▶ aggregator
                                                            │ verify HMAC, expiry, indexer, trusted origin
                                                            ▼
                                                          indexer that supplied the item
           ◀── application/x-nzb stream (NZB bytes)
```

Optional quota reservation flow: [`docs/diagrams/quota-reservation-sequence.svg`](docs/diagrams/quota-reservation-sequence.svg) and quota lifecycle: [`docs/diagrams/quota-lifecycle.svg`](docs/diagrams/quota-lifecycle.svg).

## Quick start

### Local with Bun

Requires [Bun](https://bun.sh/) 1.1+.

```sh
bun install
cp config.example.yaml config.yaml
cp secrets.example.yaml secrets.yaml
# edit config.yaml (set server.publicBaseUrl, indexer hosts) and secrets.yaml
# (real client API keys, grabSecret, upstream indexer API keys)
CONFIG_PATH=./config.yaml SECRETS_PATH=./secrets.yaml bun run start
```

The service listens on `PORT` (default 8080). Check it with:

```sh
curl -s http://localhost:8080/healthz
curl -s "http://localhost:8080/api?t=caps&apikey=<a-client-key>"
```

### Docker

```sh
docker build -t aiostreams-nzb-aggregator .
docker run --rm -p 8080:8080 --read-only \
  -v "$PWD/config.yaml:/config/config.yaml:ro" \
  -v "$PWD/secrets.yaml:/secrets/secrets.yaml:ro" \
  aiostreams-nzb-aggregator
```

Published images are on GHCR: `ghcr.io/jcsynthtux/aiostreams-nzb-aggregator:<X.Y.Z>`, plus floating `latest` and major tags (see [`docs/deployment.md`](docs/deployment.md)).

The image runs as the non-root `bun` user (UID 1000), defaults to `CONFIG_PATH=/config/config.yaml`, `SECRETS_PATH=/secrets/secrets.yaml`, and `PORT=8080`, and writes nothing to disk.

### Kubernetes and Flux

Example manifests live under [`deploy/kubernetes/`](deploy/kubernetes/) (Deployment, Service, ConfigMap, Secret, NetworkPolicy). In a GitOps setup, the Deployment is typically managed by Flux: bump the image tag in Git and let the controller reconcile it; see [`docs/deployment.md`](docs/deployment.md#flux-and-gitops).

## Configuration

Two files, both required at startup and validated fail-fast: config (non-secret) and secrets. Only `*.example.yaml` is tracked in Git; real `config.yaml` and `secrets.yaml` are git-ignored — never commit real secrets.

```yaml
# config.yaml (non-secret)
server:
  publicBaseUrl: https://nzb.example.com # external URL used in enclosure links
aggregator:
  maxResults: 1000
  maxUpstreamPages: 2
  pagingBudgetMs: 2500
  grabLinkTtlHours: 24
  # optional quota defaults merged under each indexer's quotas
  # quotaDefaults:
  #   api: { limit: 1000, reset: daily, resetTime: "00:00", timezone: "UTC" }
indexers:
  - name: miatrix
    url: https://nzb.example.net
    priority: 10
    maxUpstreamLimit: 100
    # optional daily quotas (finite limits require redisUrl in secrets.yaml;
    # unlimited units never skip and count usage only when redisUrl is set)
    # quotas:
    #   api: { limit: 1000, reset: daily, resetTime: "00:00", timezone: "UTC" }
    #   nzb: unlimited
```

```yaml
# secrets.yaml (never commit)
auth:
  apiKeys:
    - "<client-key-given-to-AIOStreams>"
grabSecret: "<openssl rand -base64 48>"
# optional; required when any enabled indexer configures finite quotas
# (unlimited-only configs stay stateless without it and count usage when set)
# redisUrl: "redis://redis.aiostreams-nzb-aggregator.svc.cluster.local:6379/0"
indexers:
  - name: miatrix
    apiKey: "<upstream-indexer-api-key>"
```

Full reference: [`docs/configuration.md`](docs/configuration.md).

## AIOStreams setup

Add the aggregator as a **custom Newznab indexer/addon** in AIOStreams:

- **URL**: `http://<host>:<port>/api` — the URL **must include `/api`** (for example `http://aiostreams-nzb-aggregator.default.svc.cluster.local:8080/api`).
- **API key**: one of the client keys from `auth.apiKeys` in your `secrets.yaml`.

If AIOStreams uses its own addon proxy (`ADDON_PROXY` / `ADDON_PROXY_CONFIG`), exclude the aggregator host from proxying — the aggregator already proxies upstream traffic itself. Details and the common `*.svc` vs `*.svc.cluster.local` pitfall: [`docs/aiostreams.md`](docs/aiostreams.md).

## Metrics summary

`GET /metrics` is unauthenticated Prometheus text format (0.0.4). Metrics are process-local and reset on restart. Every family and every label combination for configured indexers (enabled or disabled) is pre-registered at 0 on a fresh process, including all histogram buckets, so dashboards show zero lines instead of gaps before first traffic.

| Metric                                        | Type      | Labels              | Meaning                                                                                     |
| --------------------------------------------- | --------- | ------------------- | ------------------------------------------------------------------------------------------- |
| `aggregator_searches_total`                   | counter   | —                   | Accepted client searches.                                                                   |
| `aggregator_search_duration_seconds`          | histogram | —                   | Total client search duration.                                                               |
| `aggregator_search_results_total`             | counter   | `indexer`           | Parsed upstream items per indexer before dedup.                                             |
| `aggregator_indexer_requests_total`           | counter   | `indexer`, `status` | Upstream requests (`success\|error\|timeout`).                                              |
| `aggregator_indexer_request_duration_seconds` | histogram | `indexer`           | Upstream request duration.                                                                  |
| `aggregator_indexer_errors_total`             | counter   | `indexer`, `reason` | Errors (`timeout\|network\|http_status\|invalid_response\|quota_exhausted`).                |
| `aggregator_indexer_quota_limit`              | gauge     | `indexer`, `unit`   | Configured quota limit per window (`+Inf` when unlimited).                                  |
| `aggregator_indexer_quota_used`               | gauge     | `indexer`, `unit`   | Quota units consumed in the current window (counted for unlimited too when a store exists). |
| `aggregator_indexer_quota_exhausted`          | gauge     | `indexer`, `unit`   | 1 when the quota is exhausted, else 0.                                                      |
| `aggregator_indexer_quota_resets_at_seconds`  | gauge     | `indexer`, `unit`   | Unix timestamp of the next reset.                                                           |
| `aggregator_quota_store_up`                   | gauge     | —                   | Redis quota store reachable (1) or failing open (0).                                        |
| `aggregator_quota_store_errors_total`         | counter   | `op`                | Quota store failures (`reserve\|mark\|refresh`).                                            |
| `aggregator_active_upstream_requests`         | gauge     | `indexer`           | In-flight upstream requests.                                                                |
| `aggregator_grabs_total`                      | counter   | `indexer`           | Successful NZB grabs — which indexer supplies the most NZBs.                                |
| `aggregator_grab_duration_seconds`            | histogram | `indexer`           | Grab duration.                                                                              |

Full metric and label semantics: [`docs/observability.md`](docs/observability.md). A bundled Grafana dashboard with provisioning examples is included — see [Grafana dashboard](docs/observability.md#grafana-dashboard).

## Observability

Logs are one JSON object per line on stdout. Set `logging.level` in config or override with `LOG_LEVEL=debug|info|warn|error` (env wins):

```sh
LOG_LEVEL=debug bun run start
```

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
  "total": 87,
  "indexers": { "althub": { "status": "success", "items": 40 } }
}
```

Request paths keep only `t`, `limit`, and `offset`; `apikey`, `guid`, `q` and headers are never logged in `path`. `/api` request lines add search identity (`tvdbid`/`imdbid`/`tmdbid`, `season`, `ep`, `year`, `cat`), `items`, `total`, per-indexer `indexers` outcomes, grab `indexer`, and `qHash` (SHA-256 prefix of the decoded title; raw `q` only when `logging.logTitles: true`). See [`docs/observability.md`](docs/observability.md) for log fields and PromQL alerts.

## Releasing

Releases are automatic on every push to `master`: Conventional Commits determine the next semver version (`feat` minor, `fix` patch, breaking major or minor while pre-1.0, anything else patch), the bot commits `chore(release): vX.Y.Z`, pushes the tag, and publishes the container image and GitHub Release. Never tag releases manually and never edit `CHANGELOG.md`. See [`docs/releasing.md`](docs/releasing.md).

## Troubleshooting

| Symptom                                          | Likely cause                                            | Details                                                                         |
| ------------------------------------------------ | ------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 404 on `/?t=caps`                                | AIOStreams URL missing `/api`                           | [troubleshooting](docs/troubleshooting.md#404-on-tcaps)                         |
| `invalid_response` / `upstream rejected request` | Bad upstream key, quota, or HTML error page             | [troubleshooting](docs/troubleshooting.md#upstream-rejected-request)            |
| `droppedItems` warnings, empty results           | Indexer serves NZBs from another host                   | [troubleshooting](docs/troubleshooting.md#items-dropped-host-rejected)          |
| AIOStreams `Proxy response (503)`                | AIOStreams' own proxy not excluding the aggregator host | [troubleshooting](docs/troubleshooting.md#aiostreams-proxy-503)                 |
| Grab link expired (code 900)                     | Older than `grabLinkTtlHours` or `grabSecret` changed   | [troubleshooting](docs/troubleshooting.md#grab-token-expired)                   |
| Exit 1 at startup                                | Fail-fast config/secrets validation                     | [troubleshooting](docs/troubleshooting.md#startup-exit-1)                       |
| Fewer results than the indexer shows             | Paging depth cap (`maxUpstreamPages`) or time budget    | [troubleshooting](docs/troubleshooting.md#fewer-results-than-the-indexer-shows) |

More: [`docs/troubleshooting.md`](docs/troubleshooting.md).

## Security notes

- Never commit real secrets. Real `config.yaml`/`secrets.yaml` files and the `/config/`, `/secrets/` directories are git-ignored; only `*.example.yaml` files are tracked.
- Serve the aggregator over TLS and set `server.publicBaseUrl`; enclosure URLs embed the caller's client API key, so treat search responses and links as credentials.
- Grab tokens are HMAC-signed, **not encrypted**: anyone can base64url-decode the payload (indexer name, upstream NZB URL without `apikey`/credentials, expiry), but cannot forge or alter it. The upstream API key is never inside the token and is injected only by the aggregator at fetch time.
- Origin pinning: upstream enclosure URLs and redirects are only followed on the indexer's configured origin (or exact `grabHosts`). Hosts in `grabHosts` receive the indexer's API key on fetch.
- `/metrics`, `/healthz`, and `/readyz` are unauthenticated. Restrict `/metrics` at the network layer if needed.
- Rotating `grabSecret` invalidates all outstanding grab links; use the same secret across all replicas.
- Run the container non-root with a read-only root filesystem and read-only config/secrets mounts.

## Documentation

- [`docs/README.md`](docs/README.md) — documentation index.
- [`docs/configuration.md`](docs/configuration.md) — every config and secrets field, environment variables, precedence, fail-fast validation, categories, limits, `grabHosts`, quotas and Redis.
- [`docs/aiostreams.md`](docs/aiostreams.md) — AIOStreams addon setup, proxy interaction, `publicBaseUrl` guidance.
- [`docs/deployment.md`](docs/deployment.md) — Docker, Kubernetes, Flux/GitOps, probes, Prometheus, scaling, proxy egress.
- [`docs/releasing.md`](docs/releasing.md) — automatic versioning, changelog rules, image tags, re-running a release.
- [`docs/observability.md`](docs/observability.md) — metrics reference, log fields, PromQL alerts.
- [`docs/troubleshooting.md`](docs/troubleshooting.md) — symptom, cause, fix tables from real incidents, including quota exceeded and fail-open.
- [`docs/README.md`](docs/README.md) — documentation index plus links to the Archify architecture, quota-reservation, and quota-lifecycle diagrams in [`docs/diagrams/`](docs/diagrams/).
- [`docs/api.md`](docs/api.md) — Newznab endpoints, parameters, error codes, grab token format.
- [`config.example.yaml`](config.example.yaml) and [`secrets.example.yaml`](secrets.example.yaml) — fully commented examples.
- [`openspec/`](openspec/) — specifications and change proposals.

## Development

This is an AI-managed repository. Behaviour changes go through OpenSpec: write a proposal and specs under `openspec/changes/<name>/`, then implement and archive. See [`openspec/AGENTS.md`](openspec/AGENTS.md).

Validation: `bun run check` (lint, typecheck, tests).

## License

MIT — see [`LICENSE`](LICENSE).

This project is not affiliated with AIOStreams or any indexer.
