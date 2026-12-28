# aiostreams-nzb-aggregator

A stateless Newznab-compatible aggregator for [AIOStreams](https://github.com/Viren070/AIOStreams) written in TypeScript on Bun: point AIOStreams at one custom Newznab indexer, and the aggregator fans searches out in parallel to your configured upstream Newznab indexers, merges and deduplicates results, proxies NZB downloads through signed expiring links, and centralizes upstream API keys, HTTP proxying, User-Agent spoofing, and Prometheus metrics.

**Status: pre-release.**

## Features

- Newznab-compatible `GET /api` supporting `t=caps`, `t=movie`, `t=tvsearch`, `t=search`, and `t=get`.
- Parallel fan-out to enabled upstream indexers with per-indexer timeouts and failure isolation (one failing indexer never fails the search).
- Deduplication (normalized title + size, GUID, and URL) and deterministic ordering by `pubDate`, with `limit`/`offset` pagination over the merged set.
- Per-indexer category handling: default movie/TV categories when the client omits `cat`, `catMap` remapping, or `catMode: strip`.
- Stateless HMAC-signed grab links for NZB downloads, with origin/redirect containment so upstream keys never leak.
- Separate config and secrets YAML files with fail-fast startup validation and secret redaction in logs.
- Optional HTTP proxy and browser-like User-Agent per aggregator or per indexer; inbound client User-Agent is never forwarded.
- Prometheus metrics at `/metrics`, `/healthz` and `/readyz` probes, structured JSON logs, graceful shutdown.
- Non-root, read-only container image; stateless Docker and Kubernetes deployment.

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

The image runs as the non-root `bun` user, defaults to `CONFIG_PATH=/config/config.yaml`, `SECRETS_PATH=/secrets/secrets.yaml`, and `PORT=8080`, and writes nothing to disk. See [`docs/deployment.md`](docs/deployment.md) for Docker and Kubernetes details, including example manifests under [`deploy/kubernetes/`](deploy/kubernetes/).

## Documentation

- [`docs/configuration.md`](docs/configuration.md) — every config and secrets field, environment variables, precedence rules, fail-fast validation, dedup and category behaviour, and the full metrics list.
- [`docs/aiostreams.md`](docs/aiostreams.md) — adding the aggregator as a custom Newznab indexer in AIOStreams, what AIOStreams sends, result attribution, and troubleshooting.
- [`docs/deployment.md`](docs/deployment.md) — Docker, Kubernetes, probes, Prometheus scraping, scaling, and proxy considerations.
- [`config.example.yaml`](config.example.yaml) and [`secrets.example.yaml`](secrets.example.yaml) — fully commented examples.
- [`openspec/`](openspec/) — specifications and change proposals.

## Metrics summary

`GET /metrics` is unauthenticated Prometheus text format (0.0.4). Metrics are process-local and reset on restart.

- `aggregator_searches_total`, `aggregator_search_duration_seconds` — client searches and latency.
- `aggregator_search_results_total{indexer}` — parsed upstream results per indexer before dedup.
- `aggregator_indexer_requests_total{indexer,status}`, `aggregator_indexer_request_duration_seconds{indexer}` — upstream request count/latency (`status`: `success|error|timeout`).
- `aggregator_indexer_errors_total{indexer,reason}` — upstream and mapping failures (`reason`: `timeout|network|http_status|invalid_response`).
- `aggregator_active_upstream_requests{indexer}` — in-flight upstream requests.
- `aggregator_grabs_total{indexer}`, `aggregator_grab_duration_seconds{indexer}` — successful NZB downloads per indexer; `aggregator_grabs_total` shows which indexer is used most for pulling NZBs.

## Security notes

- Never commit real secrets. `secrets.example.yaml` contains placeholders only; real `config.yaml`/`secrets.yaml` files and the `/config/`, `/secrets/` directories are git-ignored, and only `*.example.yaml` files are tracked.
- Serve the aggregator over TLS and set `server.publicBaseUrl`; client API keys appear in enclosure URLs.
- `/metrics`, `/healthz`, and `/readyz` are unauthenticated. Restrict `/metrics` at the network layer if needed.
- Upstream API keys and proxy credentials never appear in logs, metrics, responses, or grab tokens.
- Rotating `grabSecret` invalidates all outstanding grab links; use the same secret across all replicas.
- Run the container non-root with a read-only root filesystem and read-only config/secrets mounts.

## Development

This is an AI-managed repository. Behaviour changes go through OpenSpec: write a proposal and specs under `openspec/changes/<name>/`, then implement and archive. See [`openspec/AGENTS.md`](openspec/AGENTS.md).

Validation: `bun run check` (lint, typecheck, tests).

## License

MIT — see [`LICENSE`](LICENSE).

This project is not affiliated with AIOStreams or any indexer.
