# Proposal

## Why

The log level can currently only be set through the `LOG_LEVEL` environment variable, even though every other non-secret runtime setting lives in `config.yaml`. Deployments that mount a config file should be able to set the log level alongside the other settings, while keeping `LOG_LEVEL` as an override for containers and quick debugging.

## What Changes

- Add a top-level `logging.level` config key accepting `debug`, `info`, `warn`, or `error` (default `info`) with strict validation.
- Resolve the runtime log level from `logging.level`, with a non-empty `LOG_LEVEL` environment variable overriding it; invalid values in either source fail startup without exposing secrets.
- Document the new key and precedence in `config.example.yaml`, `docs/configuration.md`, and `docs/deployment.md`.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `configuration-and-secrets`: add the `logging` configuration schema with a validated `level` field.
- `http-server-and-operations`: resolve log level filtering from `logging.level` with `LOG_LEVEL` as an override.

## Out of Scope

- Changing log output format, request log fields, or which events log at each level.
- Per-indexer or per-module log levels, or runtime log-level reloading.
- Removing `LOG_LEVEL` support or changing existing environment-variable handling for other settings.
