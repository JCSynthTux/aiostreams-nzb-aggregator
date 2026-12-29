# Documentation

Start with the root [`README.md`](../README.md) for the overview and quick start.

| Document                                   | What it covers                                                                                                                                                                                                                               |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`configuration.md`](configuration.md)     | Every config and secrets field, environment variables and precedence, annotated three-indexer example, category handling, limits/upstream widening, `grabHosts`, fail-fast validation, restart requirement.                                  |
| [`aiostreams.md`](aiostreams.md)           | Adding the aggregator as a custom Newznab addon in AIOStreams (URL must include `/api`), what AIOStreams sends, `sourceIndexerName`, grab flow, proxy interaction and `publicBaseUrl` guidance.                                              |
| [`deployment.md`](deployment.md)           | Container image tags, Docker, Kubernetes manifests, probes, Prometheus scraping and NetworkPolicy, scaling with a shared `grabSecret`, Flux/GitOps notes, proxy egress.                                                                      |
| [`observability.md`](observability.md)     | Metrics reference (types, labels, meanings, error reasons), JSON log fields and redaction, log levels, example PromQL alerts.                                                                                                                |
| [`releasing.md`](releasing.md)             | Automatic semver releases on `master`, commit rules, bot commit/tag, image tags and pre-releases, changelog grouping/exclusions, drift check, re-running a release, commit message format.                                                   |
| [`troubleshooting.md`](troubleshooting.md) | Symptom → cause → fix tables from real incidents (404 on caps, `invalid_response`, rejected requests, HTML responses, host drops, AIOStreams proxy 503, empty results, expired grabs, wrong enclosure host, startup exit 1, IP slot limits). |
| [`api.md`](api.md)                         | HTTP routes, Newznab endpoints and parameters, response shapes, error codes/HTTP statuses, signed `guid` token format and TTL.                                                                                                               |

Also see [`../config.example.yaml`](../config.example.yaml), [`../secrets.example.yaml`](../secrets.example.yaml), and the normative specifications under [`../openspec/specs/`](../openspec/specs/).
