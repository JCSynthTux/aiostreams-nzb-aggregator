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
| [`api.md`](api.md)                         | HTTP routes, Newznab endpoints and parameters, response shapes, error codes/HTTP statuses (including grab quota error 900), signed `guid` token format and TTL.                                                                              |

## EasyNews provider

- [Native EasyNews provider](configuration.md#native-easynews-provider) — configuration, credentials, behaviour, operational limits, and terms of service.
- [EasyNews provider metrics](observability.md#easynews-provider-metrics) — dropped-row counter and stopped-state gauge.
- [EasyNews troubleshooting](troubleshooting.md#easynews-credentials-rejected) — credentials rejected, provider stopped, and configuration mismatch.

## Diagrams

Archify diagrams (standalone SVG for docs plus interactive HTML with the same name):

- [`diagrams/architecture-context.svg`](diagrams/architecture-context.svg) — system context: AIOStreams, aggregator, indexers, proxy, Redis, Prometheus/Grafana ([HTML](diagrams/architecture-context.html)).
- [`diagrams/quota-reservation-sequence.svg`](diagrams/quota-reservation-sequence.svg) — quota reservation, in-band exhaustion sync, reset rollover, and Redis fail-open path ([HTML](diagrams/quota-reservation-sequence.html)).
- [`diagrams/quota-lifecycle.svg`](diagrams/quota-lifecycle.svg) — quota state lifecycle available → exhausted → reset with DST-safe daily windows ([HTML](diagrams/quota-lifecycle.html)).

Also see [`../config.example.yaml`](../config.example.yaml), [`../secrets.example.yaml`](../secrets.example.yaml), and the normative specifications under [`../openspec/specs/`](../openspec/specs/).
