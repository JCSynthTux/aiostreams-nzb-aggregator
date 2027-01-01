# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

This file is generated automatically from Conventional Commits by the release workflow. Do not edit it by hand.

## [0.14.2] - 2027-01-01

### Fixed

- **easynews:** use the pipe operator for episode query alternation ([f3770fe](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/f3770fe7296ef1c109786efed3d9b1d9e59bb688))

## [0.14.1] - 2027-01-01

### Fixed

- **easynews:** title EasyNews results with the posting filename ([d2a8dee](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/d2a8dee0de1d30986f4ce6d2a13955fb63800995))

## [0.14.0] - 2027-01-01

### Added

- **config:** make the quota store timeout configurable ([4e32127](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/4e32127ed85366b4b12db68014a0846f2f09c1e8))

## [0.13.0] - 2027-01-01

### Added

- **easynews:** complete EasyNews grab path, request pacing and provider metrics ([3a9c22a](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/3a9c22a5cb4e2b7a7b62c59b8c4df6e15d4b2514))
- **easynews:** add provider seam and EasyNews upstream provider ([407e810](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/407e810be1f34d00dccb2171ce320f963c306eff))
- **config:** add provider-conditional indexer and secret configuration ([d6e05bb](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/d6e05bb29334160bd885c07ab91a219e88dd49d1))

### Other

<details>
<summary>Other changes</summary>

- **easynews:** document EasyNews bridge integration ([a9814db](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/a9814dbef206b84c5ccf4f930693276a9df3d238))

</details>

## [0.12.1] - 2027-01-01

### Fixed

- **config:** reject unknown keys at startup with actionable errors ([aea9e2a](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/aea9e2a08e3ec1a3866ad3d18f139b58c03d1621))

## [0.12.0] - 2026-12-31

### Added

- **search:** recognise non-adjacent dual-language markers and add opt-in title normalisation ([60cadc9](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/60cadc90f17be3751bb10bd8516ef03ee1b9210c))

## [0.11.1] - 2026-12-31

### Fixed

- **observability:** polish dashboard units, tables and quota panels after visual review ([b397de0](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/b397de01614bbc1c476ba8d3935d3e8c796e8770))

## [0.11.0] - 2026-12-31

### Added

- **observability:** restructure Grafana dashboard into sections and add concurrency bar chart ([baff65d](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/baff65ddad6bc9ee1493996373c5532002a4d4b1))

## [0.10.1] - 2026-12-31

### Fixed

- **observability:** guard latency quantiles against NaN and show peak upstream concurrency ([87b3f2c](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/87b3f2cd1bf341bca91606a30021ed9fd84dd94a))
- **metrics:** refine default histogram buckets and metric semantics ([16915b6](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/16915b648fe6a3e02ff2fa6dd64ba935a332daef))

## [0.10.0] - 2026-12-31

### Added

- **quotas:** support unlimited indexers and units ([634890f](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/634890f5f8518b9afca81bc9c241e465087df4b7))

## [0.9.0] - 2026-12-31

### Added

- **quotas:** track per-indexer API and NZB quotas in Redis with auto-disable ([6938e71](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/6938e71e49a9f975cb6830b057ea6e7c6c7bfe1f))

### Other

<details>
<summary>Other changes</summary>

- **diagrams:** add archify diagrams for architecture and quota flow ([907ec99](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/907ec99c7d26e14f1bc8f354a43af9eb2cd2977b))

</details>

## [0.8.0] - 2026-12-31

### Added

- **search:** depth-aware upstream paging with honest totals ([a7e40bd](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/a7e40bd58e3f19f87d2037951c0cbfdd6e074a56))

## [0.7.1] - 2026-12-31

### Fixed

- **observability:** carry latency forward across idle periods in dashboard ([47c6204](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/47c620497e8923a6f368e67bef4e0a0bc1809572))
- **caps:** correct Newznab category table and extend default categories ([0aaca25](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/0aaca256eea285f3f746c970696fbcf60debc635))
- **metrics:** pre-register histogram and counter series at zero ([1c0300f](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/1c0300f039583b1213ceefe7b073b8bca6e4aa98))

## [0.7.0] - 2026-12-30

### Added

- **search:** infer release audio and subtitle languages from titles (opt-in) ([b727900](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/b727900e7927365754de345b0cd3a771ac80d291))

## [0.6.1] - 2026-12-30

### Fixed

- **search:** emit per-item link and make cross-indexer dedup opt-in ([dbb0d07](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/dbb0d0722892ebe1362035eb157cbb9c044064ab))

## [0.6.0] - 2026-12-30

### Added

- **logging:** log search identity and per-indexer outcomes in request logs ([51f4f68](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/51f4f68d7e77125682f13e6f4238af3ab85ae6d0))

## [0.5.0] - 2026-12-30

### Added

- **observability:** add Grafana dashboard for aggregator metrics ([9cf3a1a](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/9cf3a1a53891061c3e0ff8e0b775979a6afe89ae))

## [0.4.3] - 2026-12-29

### Other

<details>
<summary>Other changes</summary>

- expand operator documentation for v0.4.2 ([7a6747a](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/7a6747a818c5502ddfa39fc5870b450b0caaab62))

</details>

## [0.4.2] - 2026-12-29

### Fixed

- **search:** harden upstream diagnostics, trusted grab hosts, and limit caps ([d940181](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/d9401818ff6cfdde97d81338d56b91fef3887798))

## [0.4.1] - 2026-12-29

### Fixed

- **search:** forward search type t to upstream indexers ([ba927d4](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/ba927d4cca7622a051d5977da26365b31522de10))

## [0.4.0] - 2026-12-29

### Added

- **config:** add logging.level config key with LOG_LEVEL override ([cdeeff3](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/cdeeff38f3ea60a34b76f58d6d7bc763e55bd56c))

## [0.3.0] - 2026-12-29

### Added

- **release:** generate changelog from conventional commits ([3c30e47](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/3c30e478c2c7bcbf0e8b825790c65e23f4c80db7))

## [0.2.0] - 2026-12-29

### Added

- initial Newznab indexer aggregator for AIOStreams ([5d6708f](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/5d6708f0b55b631f693163ff6aeac6308f692920))

### Other

<details>
<summary>Other changes</summary>

- **release:** add automatic semantic versioning on master ([471d95e](https://github.com/JCSynthTux/aiostreams-nzb-aggregator/commit/471d95ea7e375b7af2ba909333a43410b4cbd46f))

</details>
