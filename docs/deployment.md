# Deployment

The aggregator is stateless by default: it writes nothing to disk, keeps no cache or database, and any replica sharing the same config and secrets can serve any request (including grab links issued by another replica). If you configure per-indexer quotas, the only external state is quota counters in Redis; see [Redis for quota tracking](#redis-for-quota-tracking).

## Container image

Published images are built on every release (linux/amd64 and linux/arm64):

```text
ghcr.io/jcsynthtux/aiostreams-nzb-aggregator:<X.Y.Z>       # exact release
ghcr.io/jcsynthtux/aiostreams-nzb-aggregator:<X.Y.Z>-<sha> # exact release + short commit
ghcr.io/jcsynthtux/aiostreams-nzb-aggregator:<major>       # floating major (stable releases only)
ghcr.io/jcsynthtux/aiostreams-nzb-aggregator:latest        # newest stable release
```

Pre-release tags (`vX.Y.Z-rc.1`) publish only `<version>` and `<version>-<sha>`; `latest` and the major tag are not moved. See [`releasing.md`](releasing.md).

The image runs `bun run src/index.ts` as the non-root `bun` user (UID/GID 1000 in `oven/bun` images), exposes port 8080, and sets these container defaults (overridable via environment):

- `CONFIG_PATH=/config/config.yaml`
- `SECRETS_PATH=/secrets/secrets.yaml`
- `PORT=8080`

## Docker

Build locally:

```sh
docker build -t aiostreams-nzb-aggregator .
```

Or pull the published image:

```sh
docker pull ghcr.io/jcsynthtux/aiostreams-nzb-aggregator:latest
```

Run with read-only mounts and a read-only root filesystem:

```sh
docker run --rm \
  --name aiostreams-nzb-aggregator \
  -p 8080:8080 \
  --read-only \
  --user 1000:1000 \
  -e PORT=8080 \
  -e LOG_LEVEL=info \
  -v "$PWD/config.yaml:/config/config.yaml:ro" \
  -v "$PWD/secrets.yaml:/secrets/secrets.yaml:ro" \
  ghcr.io/jcsynthtux/aiostreams-nzb-aggregator:latest
```

Notes:

- Mount config and secrets `:ro`; the process only needs read access.
- `--read-only` works because the service writes no files. If your runtime requires a writable temp directory, mount a small `tmpfs` at `/tmp`; it is not needed by this service.
- The image runs as non-root by default; `--user 1000:1000` makes it explicit and matches the Kubernetes manifests.
- To override the port, change `-e PORT=...` and the published port together.
- `LOG_LEVEL` overrides `logging.level` from `config.yaml`; when unset or empty, the config value applies (default `info`). Remove `-e LOG_LEVEL=info` from the example command if you want the config file to control the log level.
- Config and secrets are read once at startup; restart the container after changing them.

## Kubernetes

Example manifests live in [`deploy/kubernetes/`](../deploy/kubernetes/):

| File                 | Purpose                                                                                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deployment.yaml`    | Single-container Deployment with non-root security context, read-only root filesystem, read-only `/config` and `/secrets` mounts, `PORT`, probes, and resource requests/limits. |
| `service.yaml`       | ClusterIP Service exposing port 8080.                                                                                                                                           |
| `configmap.yaml`     | Example non-secret `config.yaml` (edit hosts/names before applying).                                                                                                            |
| `secret.yaml`        | Example `secrets.yaml` using `stringData` placeholders. **Do not commit real secrets** — apply your own copy or manage it with a secret manager.                                |
| `networkpolicy.yaml` | Optional ingress restriction (see below).                                                                                                                                       |

Apply the example manifests (after replacing placeholders and the image reference):

```sh
kubectl apply -f deploy/kubernetes/configmap.yaml
kubectl apply -f deploy/kubernetes/secret.yaml
kubectl apply -f deploy/kubernetes/deployment.yaml
kubectl apply -f deploy/kubernetes/service.yaml
kubectl apply -f deploy/kubernetes/networkpolicy.yaml
```

Manifest details:

- Security context: `runAsNonRoot: true`, `runAsUser: 1000`, `runAsGroup: 1000`, `fsGroup: 1000` (matching the `bun` user in `oven/bun` images), `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`, capabilities dropped (`ALL`), `seccompProfile: RuntimeDefault`.
- `automountServiceAccountToken: false` — the pod never talks to the Kubernetes API.
- ConfigMap and Secret are mounted read-only at `/config` (`config.yaml`) and `/secrets` (`secrets.yaml`); the Secret volume uses `defaultMode: 0400`.
- `PORT=8080` is set explicitly; the container port is named `http`.
- Probes use `GET /healthz` and `GET /readyz` on port 8080. Neither requires authentication.
- `terminationGracePeriodSeconds: 15` allows the graceful shutdown drain: on `SIGTERM`/`SIGINT` the process marks itself unready (`/readyz` returns 503), stops accepting new connections, waits up to 10 seconds for in-flight requests (including streamed grabs) to finish, then exits 0.

### Health probes

- `GET /healthz` — liveness. Returns HTTP 200 while the process is alive (even while draining).
- `GET /readyz` — readiness. Returns HTTP 200 only after config and secrets loaded and the server is accepting requests; returns HTTP 503 while draining during shutdown.
- Requests during draining to any other path return 503.

Neither endpoint requires an API key or exposes secrets.

### Prometheus scraping

`GET /metrics` serves Prometheus text format 0.0.4 and is **unauthenticated**. Configure Prometheus to scrape `<pod>:8080/metrics`, for example with a `ServiceMonitor` or this scrape config:

```yaml
scrape_configs:
  - job_name: aiostreams-nzb-aggregator
    metrics_path: /metrics
    static_configs:
      - targets: ["aiostreams-nzb-aggregator.default.svc:8080"]
```

Because metrics share port 8080 with the Newznab API, a Kubernetes `NetworkPolicy` cannot filter by URL path. The example `networkpolicy.yaml` restricts ingress on port 8080 to the ingress controller (`ingress-nginx` namespace) and monitoring namespaces so other pods cannot reach `/metrics` (or the API). Adjust the namespace labels to your cluster. If you need path-level restriction for `/metrics`, put a reverse proxy in front of the Service or scrape over a separate network path. Metrics are per-process; scrape all replicas and aggregate in Prometheus (see [`observability.md`](observability.md)).

A bundled Grafana dashboard for these metrics lives in [`deploy/grafana/`](../deploy/grafana/) with provisioning examples and a `grafana_dashboard: "1"` ConfigMap for kube-prometheus-stack; see [Grafana dashboard](observability.md#grafana-dashboard).

### Scaling replicas

Run as many replicas as needed behind the Service. Requirements:

- All replicas must mount the **same config and secrets**, in particular the **same `grabSecret`**. Grab tokens are stateless HMAC-signed; a replica with a different secret rejects links issued by others with Newznab error code 900.
- No sticky sessions, shared storage, or database are required.
- Metrics are per-process and reset on restart; aggregate across replicas in Prometheus.

### Proxy egress

If upstream indexers see traffic from your cluster, all replicas should use the same exit IP (for example, a single NAT gateway or egress proxy configured via `aggregator.proxyUrl` or per-indexer `proxyUrl`). Indexer allow-lists, rate limits, and accounting are tied to the source IP, and searches **and** NZB grabs both go through the configured `proxyUrl` — so a shared exit IP must be used consistently for both paths and must not be rate-limited by other tenants (indexers can return `IP slot limit exceeded` when many users share one exit IP). When using an authenticated proxy, keep credentials in the config (or a mounted secret) and never in logs — the aggregator redacts proxy URLs. You can restrict egress at the network layer to only the proxy and upstream indexer hosts.

### Flux and GitOps

In a Flux-managed cluster the Deployment is typically owned by Git rather than by `kubectl apply`. Keep these in mind:

- **Bump the image tag in Git.** Change the image reference in the Kustomization/Helm values (prefer the immutable `<X.Y.Z>` tag or `<X.Y.Z>-<sha>` over `latest`), commit, and let Flux reconcile. The Deployment already sets `imagePullPolicy: IfNotPresent`; a fixed tag is best for reproducibility.
- **Optional image automation.** If you use Flux image automation, add an `ImageRepository` for `ghcr.io/jcsynthtux/aiostreams-nzb-aggregator`, an `ImagePolicy` selecting the tag semver (or a regex pinning the major), and an `ImageUpdateAutomation` that writes the new tag back to the manifest. Keep pre-release tags out of the policy unless intended.
- **ConfigMap from Git.** Keep the non-secret `config.yaml` in the GitOps repo (plain ConfigMap or Kustomize `configMapGenerator`) rather than in a live `kubectl` edit. Changing it requires a pod restart to take effect — the Deployment does not hot-reload; trigger a rollout (e.g. change a pod annotation/hash) if the ConfigMap changes without changing the pod template.
- **Secret from a secret manager.** Do not commit real `secrets.yaml`. Use SOPS-encrypted manifests, External Secrets Operator, or Sealed Secrets to materialize the `aiostreams-nzb-aggregator-secrets` Secret with a `secrets.yaml` key. Same recommendation applies to `grabSecret` and client keys; every replica stops working for outstanding grab links if the secret changes, so roll it out atomically.
- **Namespace/host consistency.** Ensure the `Service` name/namespace and `server.publicBaseUrl` match the address AIOStreams and its proxy exclusions use (see [`aiostreams.md`](aiostreams.md#proxy-interaction-important)).

## Redis for quota tracking

Quota tracking is optional; when no indexer configures `quotas`, the aggregator opens no Redis connection. To enable quotas:

- Add `redisUrl` to `secrets.yaml` (for example `redis://redis.aiostreams-nzb-aggregator.svc.cluster.local:6379/0`). Use a dedicated Redis DB index or instance shared by all aggregator replicas so counters are consistent across replicas; do not reuse a Redis used for unrelated data.
- **Durability:** enable AOF (`appendonly yes`, `appendfsync everysec`) if quota usage must survive a Redis restart; losing Redis data resets counters to zero, allowing requests up to the configured limit again.
- **Eviction:** use `maxmemory-policy noeviction` (or size Redis so quota keys never evict). Quota keys are small counters with TTL `(resetsAt − now) + 3600 s`, so memory is naturally bounded by configured indexers × units; eviction of quota keys would silently forget usage.
- **Network:** restrict Redis to the aggregator (NetworkPolicy, TLS via `rediss://` and auth in the URL where required). The URL is a secret and is never logged.
- **Fail-open:** when Redis is unreachable or slower than the quota store timeout, the aggregator logs one warning per outage and keeps serving searches/grabs uncounted (`aggregator_quota_store_up` = 0, `aggregator_quota_store_errors_total` increments). Recovery is automatic and logged once. Do not make readiness depend on Redis unless you prefer fail-closed behaviour; the aggregator intentionally stays ready.
- **Timeout:** the quota store timeout is configurable via `aggregator.quotaStoreTimeoutMs` (positive integer, default `500` ms; see [`configuration.md`](configuration.md#quota-store-timeout)). An operator seeing `redis ... timed out` warnings can raise it when Redis is genuinely slow, at the cost of a longer wait before a reservation fails open while Redis is unresponsive.
- Grant all replicas the same `redisUrl`; changing it requires a restart.

## Security notes

- Serve the aggregator over TLS (directly or via a reverse proxy) and set `publicBaseUrl` to the external URL; client API keys are embedded in enclosure URLs.
- Keep `secrets.yaml` out of version control and restrict its permissions.
- Restrict `/metrics` at the network layer.
- Run read-only, non-root, with no privilege escalation (as in the example manifests).
- Rotating `grabSecret` invalidates all outstanding grab links; rotating a client key requires updating AIOStreams.
- `redisUrl` may embed a password; treat it like any other secret in `secrets.yaml`.
