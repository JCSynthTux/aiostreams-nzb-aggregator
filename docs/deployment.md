# Deployment

The aggregator is stateless: it writes nothing to disk, keeps no cache or database, and any replica sharing the same config and secrets can serve any request (including grab links issued by another replica).

## Docker

The image runs `bun run src/index.ts` as the non-root `bun` user (UID/GID 1000 in `oven/bun` images), exposes port 8080, and sets these container defaults (overridable via environment):

- `CONFIG_PATH=/config/config.yaml`
- `SECRETS_PATH=/secrets/secrets.yaml`
- `PORT=8080`

Build:

```sh
docker build -t aiostreams-nzb-aggregator .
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
  aiostreams-nzb-aggregator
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

Apply the example manifests (after replacing placeholders):

```sh
kubectl apply -f deploy/kubernetes/configmap.yaml
kubectl apply -f deploy/kubernetes/secret.yaml
kubectl apply -f deploy/kubernetes/deployment.yaml
kubectl apply -f deploy/kubernetes/service.yaml
kubectl apply -f deploy/kubernetes/networkpolicy.yaml
```

Manifest details:

- Security context: `runAsNonRoot: true`, `runAsUser: 1000`, `runAsGroup: 1000`, `fsGroup: 1000` (matching the `bun` user in `oven/bun` images), `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`, capabilities dropped (`ALL`).
- ConfigMap and Secret are mounted read-only at `/config` (`config.yaml`) and `/secrets` (`secrets.yaml`).
- `PORT=8080` is set explicitly; the container port is named `http`.
- Probes use `GET /healthz` and `GET /readyz` on port 8080. Neither requires authentication.
- `terminationGracePeriodSeconds` allows the graceful shutdown drain (the process waits up to 10 seconds for in-flight requests; `/readyz` returns 503 while draining).

### Health probes

- `GET /healthz` — liveness. Returns HTTP 200 while the process is alive.
- `GET /readyz` — readiness. Returns HTTP 200 only after config and secrets loaded and the server is accepting requests; returns HTTP 503 while draining during shutdown.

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

Because metrics share port 8080 with the Newznab API, a Kubernetes `NetworkPolicy` cannot filter by URL path. The example `networkpolicy.yaml` restricts ingress on port 8080 to the ingress controller and monitoring namespaces so other pods cannot reach `/metrics` (or the API). If you need path-level restriction for `/metrics`, put a reverse proxy in front of the Service or scrape over a separate network path. Metrics are per-process; scrape all replicas.

### Scaling replicas

Run as many replicas as needed behind the Service. Requirements:

- All replicas must mount the **same config and secrets**, in particular the **same `grabSecret`**. Grab tokens are stateless HMAC-signed; a replica with a different secret rejects links issued by others with Newznab error code 900.
- No sticky sessions, shared storage, or database are required.
- Metrics are per-process and reset on restart; aggregate across replicas in Prometheus.

### Proxy considerations

If upstream indexers see traffic from your cluster, all replicas should use the same egress IP (for example, a single NAT gateway or egress proxy configured via `aggregator.proxyUrl` or per-indexer `proxyUrl`). Indexer allow-lists, rate limits, and accounting are tied to the source IP, so replica-count changes or multiple egress paths can cause unexpected behavior. When using an authenticated proxy, keep credentials in the config (or a mounted secret) and never in logs — the aggregator redacts proxy URLs. You can restrict egress at the network layer to only the proxy and upstream indexer hosts.

## Security notes

- Serve the aggregator over TLS (directly or via a reverse proxy) and set `publicBaseUrl` to the external URL; client API keys are embedded in enclosure URLs.
- Keep `secrets.yaml` out of version control and restrict its permissions.
- Restrict `/metrics` at the network layer.
- Run read-only, non-root, with no privilege escalation (as in the example manifests).
- Rotating `grabSecret` invalidates all outstanding grab links; rotating a client key requires updating AIOStreams.
