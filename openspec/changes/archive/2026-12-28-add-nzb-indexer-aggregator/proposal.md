# Proposal

## Why

AIOStreams users must configure every Newznab indexer individually in each profile, repeating URLs and API keys and losing cross-indexer deduplication and visibility. This change adds a stateless Newznab-compatible aggregator that AIOStreams can configure once as a custom indexer, while upstream credentials, HTTP proxying, User-Agent spoofing, and Prometheus metrics are centralized in the aggregator.

## What Changes

- Add a Bun/TypeScript HTTP service implementing Newznab `caps`, `movie`, `tvsearch`, `search`, and `get` requests under `GET /api`.
- Fan out searches in parallel to all enabled configured indexers with per-indexer timeouts, failure isolation, deduplication, deterministic ordering, and `limit`/`offset` handling over the merged result set.
- Proxy NZB downloads through the aggregator using stateless, HMAC-signed, expiring grab links embedded in search result enclosure URLs.
- Load non-secret configuration from `config.yaml` and credentials (`auth.apiKeys`, `grabSecret`, indexer API keys) from a separate secrets file, with fail-fast startup validation, optional HTTP proxy, and configurable/global and per-indexer User-Agent and proxy overrides.
- Expose Prometheus metrics at `/metrics`, liveness/readiness endpoints, structured JSON request logging with secret redaction, graceful shutdown, and stateless Docker/Kubernetes operation.
- Add example configuration files, operator documentation, and container/Dockerfile updates alongside the implementation.

## Capabilities

### New Capabilities

- `newznab-api-compatibility`: Newznab authentication, caps document, search request types and parameter forwarding, result item mapping, pagination, and XML error codes.
- `aggregator-search-fanout`: Parallel querying of enabled indexers, per-indexer timeout and failure isolation, per-indexer category handling, merging, deduplication, deterministic sorting, and merged pagination.
- `nzb-grab-proxy`: Stateless signed grab links with expiry, authenticated grab endpoint, upstream NZB fetching and streaming, error handling, and grab metrics hooks.
- `configuration-and-secrets`: Config and secrets file schemas and paths, validation and fail-fast behaviour, secrets non-disclosure, proxy and User-Agent configuration.
- `metrics`: Prometheus exposition endpoint and the aggregator metric names, types, and label cardinality rules.
- `http-server-and-operations`: Route table, public base URL resolution, health endpoints, JSON logging with redaction, graceful shutdown, statelessness, `PORT` override, and container runtime expectations.

### Modified Capabilities

None.

## Impact

- Adds new source modules and Bun unit/integration tests under `src/`.
- Adds runtime dependencies for YAML parsing, config schema validation, and XML parsing (see design.md).
- Adds example `config.yaml` and `secrets.yaml` files plus operator documentation outside `openspec/`.
- Updates the container image to run non-root with container-default config/secret paths and verify stateless deployment.
- Does not modify `openspec/specs/` directly; capability specs land there only through `openspec archive`.
- Out of scope: Torznab endpoints, caching or persistent storage, per-user quotas/rate limiting, web UI, admin API, and runtime configuration reload.
