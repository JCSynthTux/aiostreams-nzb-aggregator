# AIOStreams integration

AIOStreams talks to the aggregator as a single **custom Newznab indexer/addon**. Configure it once, and every search fans out to all enabled upstream indexers.

## Add the aggregator in AIOStreams

1. In AIOStreams, add a custom Newznab indexer/addon.
2. **URL**: the aggregator's reachable address **including `/api`**, for example:
   - in-cluster to an in-cluster AIOStreams: `http://aiostreams-nzb-aggregator.default.svc.cluster.local:8080/api`
   - from outside the cluster (via ingress/reverse proxy): `https://nzb.example.com/api`

   The URL **must include `/api`**. The aggregator only serves the Newznab endpoint at `/api`; a URL without it makes AIOStreams request `/?t=caps` and receive HTTP 404.
3. **API key**: one of the client keys from `auth.apiKeys` in your `secrets.yaml`. These keys are both what AIOStreams sends and what the aggregator accepts; upstream indexer keys never leave the aggregator.
4. Save. AIOStreams will call the caps endpoint (`<URL>?t=caps&apikey=...`) to discover search modes.

In AIOStreams profiles, disable the individual upstream indexers that you have configured in the aggregator so results are only fetched through it.

## What AIOStreams sends

- `GET /api?t=caps&apikey=...` — capabilities. Generated locally; no upstream indexers are contacted. Advertises `movie`, `tvsearch`, and `search` modes, the `maxResults` limit (default limit 100), and the default movie/TV categories.
- `GET /api?t=movie|tvsearch|search&...&apikey=...` — searches. AIOStreams sends parameters such as `q`, `imdbid`, `tmdbid`, `tvdbid`, `season`, `ep`, `year`, `cat`, and `extended=1`, and may place `apikey` anywhere in the query string. No parameter-order assumptions are made.
- `GET /api?t=get&guid=<signed token>&apikey=...` — NZB download, taken directly from each result's `<enclosure url="...">`.

The `apikey` query parameter is authoritative when present; `X-Api-Key` is supported for other clients. The aggregator always sends `extended=1` upstream and never forwards AIOStreams' API key to upstream indexers.

## Results in AIOStreams

Every result carries a `newznab:attr` named `sourceIndexerName` set to the configured indexer name, so AIOStreams displays which upstream indexer supplied each result. Upstream attributes such as `hydraIndexerName` and `prowlarrindexer` are preserved. The aggregator always adds `sourceIndexerName` even if the upstream item already had one (the upstream value is replaced).

Enclosure URLs point back at the aggregator's `/api?t=get`, never directly at an upstream host. AIOStreams fetches the enclosure URL itself, so the NZB is streamed by the aggregator (`Content-Type: application/x-nzb`, `Content-Disposition: attachment`), which uses the resolved indexer's API key, proxy, and User-Agent.

## Language attributes and SEL filters

AIOStreams derives stream languages from the Newznab `language` (audio) and `subs` (subtitles) attributes. Many upstream indexers never emit them, leaving every stream `Unknown`. With `aggregator.languageInference.enabled: true` the aggregator infers languages from release titles (Sonarr/Radarr-style marker tables, no LLM) for items that have no upstream `language` attribute, so AIOStreams language filters can match marked releases:

- Attributes use AIOStreams-normalisable names, for example `English`, `German`, `French`, `Portuguese (Brazil)`, `Latino`, and comma-joined multi-language lists (`German,English`).
- Upstream `language`/`subs` attributes are never overridden.
- Unmarked titles — including most unmarked English scene releases — abstain and remain `Unknown`. Because of that, keep "unknown allowed" unless you only want marked releases.

SEL expression examples (`streams` is the stream list):

```text
// English or unknown (recommended when inference is enabled)
language(streams, 'English', 'Unknown')

// Require English audio (drops unmarked releases)
language(streams, 'English')

// Exclude German-audio releases
!language(streams, 'German')

// Require English subtitles
subtitle(streams, 'English')
```

Multiple arguments to `language()`/`subtitle()` are OR-ed. The same unknown handling applies to AIOStreams' built-in included/preferred language filters: `Unknown` is used when a stream has no language metadata, so include/allowed `Unknown` if unmarked releases should survive.

## Proxy interaction (important)

AIOStreams' own addon proxy (`ADDON_PROXY` / `ADDON_PROXY_CONFIG`) must **not** proxy requests to the aggregator host. This applies especially to NZB grabs (`nzb_grabs`), since the grab URL is the aggregator's own `/api?t=get` enclosure link. The aggregator already proxies upstream indexer traffic itself (`aggregator.proxyUrl` / per-indexer `proxyUrl`), so double-proxying the aggregator is unnecessary and commonly breaks grabs.

Two ways to avoid it (pick one):

- **Exclude the aggregator host** in AIOStreams' proxy config, for example:

  ```text
  [nzb_grabs]:true,*.svc.cluster.local:false
  ```

  Watch the DNS suffix carefully: a Kubernetes Service is only `*.svc.cluster.local` when addressed by its full FQDN — a bare `*.svc` pattern does **not** match a `name.namespace.svc.cluster.local` host. If you exclude `*.svc`, either use the short `name.namespace.svc` form that AIOStreams actually sees, or use the full `*.svc.cluster.local` pattern and configure the addon URL / `publicBaseUrl` with the `.svc.cluster.local` FQDN.
- **Disable proxying for `[nzb_grabs]`** (and for the aggregator's search host if it is also matched by the proxy rules).

Symptom of getting this wrong: AIOStreams logs `Proxy response (503) !== 200 when HTTP Tunneling` when it tries to fetch a grab (or search) through its proxy and the proxy cannot reach the aggregator host. See [`troubleshooting.md`](troubleshooting.md#aiostreams-proxy-503).

## `server.publicBaseUrl` guidance

The aggregator builds enclosure (grab) URLs from `server.publicBaseUrl` (or the request's own scheme and `Host` header if unset; `X-Forwarded-*` headers are ignored).

- **In-cluster AIOStreams, no external access needed**: set `publicBaseUrl` to an address AIOStreams pods can reach, e.g. `http://aiostreams-nzb-aggregator.default.svc.cluster.local:8080`. Use the full FQDN if you want to exclude it with `*.svc.cluster.local` in the AIOStreams proxy config.
- **External/TLS access (recommended for real use)**: set `publicBaseUrl` to the external HTTPS URL, e.g. `https://nzb.example.com`, and enter `https://nzb.example.com/api` in AIOStreams. Note that `publicBaseUrl` is the base URL, **without** `/api` — the aggregator appends `/api?t=get&guid=...&apikey=...`.
- Enclosure URLs embed the client API key, so serve them over TLS and treat them as credentials.
- If `publicBaseUrl` is unset, enclosure URLs use the direct request scheme and `Host` header as seen by the aggregator. Behind a TLS-terminating proxy this can emit `http://` links (mixed-content failures) or internal hostnames unreachable from AIOStreams.

## Troubleshooting

See the consolidated tables in [`troubleshooting.md`](troubleshooting.md). Common AIOStreams-side issues:

| Symptom                                                             | Likely cause                                                                                                                                                     | Fix                                                                                                                                                                                                          |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 404 / HTML 404 on caps (`/?t=caps`)                                 | Addon URL omits `/api`                                                                                                                                           | Use `http://<host>:<port>/api` (or `https://<host>/api`).                                                                                                                                                    |
| `Proxy response (503) !== 200 when HTTP Tunneling`                  | AIOStreams' own proxy is proxying the aggregator host                                                                                                            | Exclude the aggregator host from `ADDON_PROXY_CONFIG` (mind `*.svc` vs `*.svc.cluster.local`) or disable `[nzb_grabs]` proxying.                                                                             |
| HTTP 401, Newznab XML error code 100 (`Incorrect user credentials`) | API key in AIOStreams does not match any `auth.apiKeys` entry, or the query key is wrong (query `apikey` is authoritative and does not fall back to `X-Api-Key`) | Add the exact key to `secrets.yaml`, restart, re-enter the same key in AIOStreams.                                                                                                                           |
| Empty results but caps works                                        | All upstream indexers failed or returned no items                                                                                                                | Check `/metrics` (`aggregator_indexer_errors_total`, `aggregator_indexer_requests_total`) and logs (`LOG_LEVEL=debug`). Confirm upstream keys are joined by matching `name` and upstream URLs are reachable. |
| Enclosure links are `http://` or point to an internal host          | `server.publicBaseUrl` unset/wrong                                                                                                                               | Set `server.publicBaseUrl`, restart.                                                                                                                                                                         |
| Grab fails with error code 900 / "Invalid or expired grab token"    | Grab link expired, `grabSecret` changed or differs across replicas                                                                                               | Run searches again; use the same `grabSecret` on all replicas.                                                                                                                                               |
| Grab fails with HTTP 500, code 900                                  | Upstream NZB fetch failed (timeout, non-2xx, network, disallowed redirect)                                                                                       | Check indexer error metrics and logs.                                                                                                                                                                        |
