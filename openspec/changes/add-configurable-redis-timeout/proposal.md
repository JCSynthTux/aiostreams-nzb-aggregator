# Proposal

## Why

The quota store's per-operation timeout against Redis is hard-coded to 500 milliseconds in the startup wiring, so an operator cannot tune it. Operators whose Redis sits behind a slower path see `redis EVAL timed out after 500 ms` warnings and a quota store that flaps between up and down; every reservation then waits the full timeout before failing open, which adds latency to every search and grab. The timeout is an operational tuning knob with no confidentiality, and it belongs beside the other duration settings in the non-secret configuration rather than being fixed in code.

## What Changes

- **Configurable quota store timeout:** a new `aggregator.quotaStoreTimeoutMs` setting, a positive integer defaulting to 500, replaces the hard-coded value passed to the quota store at startup.
- **Unchanged fail-open semantics:** the timeout still bounds every quota store operation — the connection attempt and each command — and a timeout still fails the reservation open rather than failing the request.
- **Unchanged default:** an existing configuration that omits the new key behaves exactly as it does today, at 500 milliseconds.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `indexer-quotas`: the store-failure requirement names a fixed 500 millisecond timeout; it now names the configured timeout and its default.
- `configuration-and-secrets`: the quota and Redis configuration requirement gains the new timeout setting, its type, and its default.

## Impact

- **Configuration:** one new optional key, `aggregator.quotaStoreTimeoutMs`. It is not a secret; the effective timeout appears in the quota store's own timeout warning message, and the value is never exposed in a client-facing response, a metric label, or an error message. Configurations that omit it are unaffected.
- **Secrets:** unchanged.
- **Code:** the quota store already accepts a per-operation timeout; only the configuration schema and the startup wiring change.
- **Client API:** unchanged.
- **Operations:** the timeout applies per quota store operation, so it bounds a single reservation attempt and a connect attempt. Raising it raises the latency a search pays while Redis is unresponsive, and a reservation is made per upstream page per indexer.

## Out of Scope

- Separate timeouts for the connection attempt and for individual commands.
- A Redis client-side socket or idle timeout distinct from the application timeout.
- Retrying a failed quota store operation instead of failing it open.
- Changing the fail-open behaviour, the quota metrics, or the reservation semantics.
- A distributed or shared quota store.
