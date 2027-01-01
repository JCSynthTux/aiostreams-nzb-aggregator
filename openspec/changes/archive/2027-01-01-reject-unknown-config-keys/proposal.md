# Proposal

## Why

In production, `miatrix` and `ninjacentral` quota settings were written as legacy top-level keys on each indexer (`indexers[].api`, `indexers[].nzb`) instead of under `indexers[].quotas`. The Zod schemas were not strict, so Zod silently stripped those unknown keys: startup succeeded, no quota was registered for either indexer, no `aggregator_indexer_quota_*` metric series appeared, and the configured safety cap would never auto-disable the indexer. A typo or misplaced key silently disabled a safety feature.

## What Changes

- **Strict schemas:** every object in the config and secrets schemas is strict (`.strict()`), including the root documents, `server`, `aggregator`, `aggregator.quotaDefaults`, `aggregator.languageInference`, `aggregator.titleNormalisation`, `logging`, `indexers[]`, `quotas`, each quota unit, and secrets `auth` and `indexers[]` entries. Unknown keys fail startup with no lenient escape hatch.
- **Actionable unknown-key errors:** unknown keys report the JSON path, the unexpected key(s), and the accepted keys for that object. Secrets errors name only key names; values are never echoed.
- **Targeted migration hints:** legacy `indexers[].api` / `indexers[].nzb` shapes report `indexers[<name>]: 'api'/'nzb' must be nested under 'quotas' (...)`; `aggregator.api` / `aggregator.nzb` report `aggregator: quota defaults belong under 'quotaDefaults'`; `limit: "unlimited"` / `limit: null` are rejected with an `api: unlimited` hint.
- **Extension key leniency:** keys prefixed `x-` or `_` are stripped recursively before validation and documented as comments/extensions/anchors; this is the only tolerated extra key form.
- **Docs and tests:** configuration and troubleshooting docs document strict rejection, the `x-`/`_` rule, and the legacy quota migration; tests cover every schema level, legacy hints, extension keys, and secret non-echoing.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `configuration-and-secrets`: fail-fast startup validation now rejects unknown keys at every level with path, unexpected key(s), and accepted keys; legacy quota key shapes get targeted hints; `x-`/`_` prefixed keys are ignored; secret values are never echoed.

## Out of Scope

- Any opt-in or environment escape hatch to restore lenient unknown-key stripping.
- New configuration options, hot reload, or changing existing validation semantics for known fields.
- Rejecting unknown keys inside free-form maps such as `catMap` (category-code keys remain arbitrary non-empty strings).
