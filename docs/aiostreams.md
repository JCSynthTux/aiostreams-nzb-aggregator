# AIOStreams integration

AIOStreams talks to the aggregator as a single **custom Newznab indexer**. Configure it once, and every search fans out to all enabled upstream indexers.

## Add the aggregator in AIOStreams

1. In AIOStreams, add a custom Newznab indexer/addon.
2. **Base URL**: the aggregator's external URL, i.e. your `server.publicBaseUrl` (for example `https://nzb.example.com`). Include a scheme and no trailing slash. If `publicBaseUrl` is unset, use the address AIOStreams can reach directly (see troubleshooting below).
3. **API key**: one of the client keys from `auth.apiKeys` in your `secrets.yaml`. These keys are both what AIOStreams sends and what the aggregator accepts; upstream indexer keys never leave the aggregator.
4. Save. AIOStreams will call the aggregator's caps endpoint to discover search modes.

In AIOStreams profiles, disable the individual upstream indexers that you have configured in the aggregator so results are only fetched through it.

## What AIOStreams sends

- `GET /api?t=caps&apikey=...` — capabilities. Generated locally; no upstream indexers are contacted. Advertises `movie`, `tvsearch`, and `search` modes, the `maxResults` limit, and movie/TV categories.
- `GET /api?t=movie|tvsearch|search&...&apikey=...` — searches. AIOStreams sends parameters such as `q`, `imdbid`, `tmdbid`, `tvdbid`, `season`, `ep`, `year`, `cat`, and `extended=1`, and may place `apikey` anywhere in the query string. No parameter-order assumptions are made.
- `GET /api?t=get&guid=<signed token>&apikey=...` — NZB download, taken directly from each result's `<enclosure url="...">`.

The `apikey` query parameter is authoritative when present; `X-Api-Key` is supported for other clients. The aggregator always sends `extended=1` upstream and never forwards AIOStreams' API key to upstream indexers.

## Results in AIOStreams

Every result carries a `newznab:attr` named `sourceIndexerName` set to the configured indexer name, so AIOStreams displays which upstream indexer supplied each result. Upstream attributes such as `hydraIndexerName` and `prowlarrindexer` are preserved. The aggregator also always adds `sourceIndexerName` even if the upstream item already had one.

Enclosure URLs point back at the aggregator's `/api?t=get`, never directly at an upstream host. AIOStreams follows the enclosure URL, so the NZB is streamed by the aggregator (with `Content-Type: application/x-nzb`), which uses the resolved indexer's API key, proxy, and User-Agent.

## Troubleshooting

| Symptom                                                                           | Likely cause                                                                                                                                                                    | Fix                                                                                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP 401, Newznab XML error code 100 (`Incorrect user credentials`)               | API key in AIOStreams does not match any `auth.apiKeys` entry, or the key is wrong in the query string (query `apikey` is authoritative and does not fall back to `X-Api-Key`). | Add the exact key to `secrets.yaml` and restart; re-enter the same key in the AIOStreams addon.                                                                                                                                                                                    |
| Empty results but caps works                                                      | All upstream indexers failed or returned no items, or an enabled indexer is misconfigured.                                                                                      | Check `/metrics` (`aggregator_indexer_errors_total`, `aggregator_indexer_requests_total`) and logs (`LOG_LEVEL=debug` for more detail). Confirm upstream keys are joined by matching `name` and upstream URLs are reachable. Partial indexer failures never fail the whole search. |
| Enclosure links are `http://` or point to an internal host / mixed-content errors | `server.publicBaseUrl` is unset (or wrong) behind a reverse proxy. `X-Forwarded-Proto`/`X-Forwarded-Host` are ignored.                                                          | Set `server.publicBaseUrl` to the external URL including scheme, then restart. Ensure the proxy forwards the request to the aggregator.                                                                                                                                            |
| Grab fails with error code 900 / "Invalid or expired grab token"                  | Grab link expired (`grabLinkTtlHours`), `grabSecret` changed or differs across replicas, or the result came from an older deployment with a different secret.                   | Run searches again to obtain fresh links. Use the same `grabSecret` across all replicas. Rotating the secret intentionally invalidates outstanding links.                                                                                                                          |
| Grab fails with HTTP 500, code 900                                                | Upstream NZB fetch failed (timeout, non-2xx, network, or disallowed redirect).                                                                                                  | Check indexer error metrics and logs; verify the upstream indexer is healthy and allows downloads.                                                                                                                                                                                 |
| Search times out or omits one indexer                                             | That indexer exceeded its timeout.                                                                                                                                              | Increase `timeoutMs`/`searchTimeoutMs`; other indexers' results still return.                                                                                                                                                                                                      |
