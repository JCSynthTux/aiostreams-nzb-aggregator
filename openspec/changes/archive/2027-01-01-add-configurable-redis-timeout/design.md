# Design

## Context

The quota store already accepts a per-operation timeout: `createRedisQuotaStore(redisUrl, options)` in `src/quota-store.ts` reads `options.timeoutMs` and falls back to 500 when the option is omitted. Production bypasses that fallback by passing the value explicitly: `src/server.ts` constructs the store with `createRedisQuotaStore(config.redisUrl, { logger, timeoutMs: 500, ... })`, and that literal is the only place the hard-coded value reaches production.

The value is not scoped to one call. It sets the Redis client's `connectionTimeout` and also wraps the connect attempt (`ensureConnected` around `client.connect()`) and every command send (`EVAL` for reservations and exhaustion marking, `MGET` for status reads) in a per-operation race. Each operation gets its own timer, so the timeout is per operation rather than per reservation. Reservations run on the search hot path, once per upstream page per indexer before each upstream fetch, so while Redis is unresponsive the configured value is paid repeatedly within a single search. The client is `Bun.RedisClient`; no Redis package is involved.

The surrounding `aggregator.*` configuration convention in `src/config.ts` uses lower-camel duration keys with an `Ms` suffix, typed as positive integers with defaults and no upper bound — `searchTimeoutMs` defaults to 10000 and `pagingBudgetMs` to 2500. `redisUrl` is the one Redis-related value that lives in the secrets file, because it is a credential-bearing URL that must never be logged.

## Goals / Non-Goals

### Goals

- Make the quota store's per-operation timeout an operator-tunable setting, `aggregator.quotaStoreTimeoutMs`, defaulting to 500.
- Thread the configured value into the quota store at startup in place of the hard-coded literal.
- Keep existing configurations, fail-open behaviour, metrics, and the store's public interface unchanged.

### Non-Goals

- Separate timeouts for the connection attempt and individual commands.
- A Redis client-side socket or idle timeout distinct from the application timeout.
- Retrying failed quota store operations instead of failing open.
- Changing the fail-open semantics, quota metrics, reservation behaviour, or `QuotaStore` interface.
- Moving the timeout into the secrets file or adding a command-line flag.

## Decisions

### Decision 1: The timeout is a non-secret configuration value

`aggregator.quotaStoreTimeoutMs` is added to the non-secret configuration alongside the other duration settings, not to the secrets file. The value is a tuning knob with no confidentiality, while the secrets file is reserved for credential values that must never be logged; placing it there would break that convention and put an innocuous number behind the secret-loading path. A command-line flag was considered and rejected because every other runtime setting in this project is configuration-file driven.

### Decision 2: The setting is a positive integer with a default of 500 and no upper bound

The schema types the key as a positive integer defaulting to 500, matching `searchTimeoutMs` and `pagingBudgetMs`. The default preserves today's behaviour for every existing deployment that omits the key. A bounded range was considered and rejected because no evidence supports a specific ceiling, and an arbitrary one would reject a legitimate slow-path deployment. A float was rejected because the timeout is a whole-millisecond value and the surrounding settings are integers.

### Decision 3: One value continues to govern both the connection attempt and the commands

The configured timeout replaces the same single value the store already passes to the client's `connectionTimeout`, the connect race in `ensureConnected`, and each command race. Keeping one value preserves the fail-open latency profile operators have tuned around. Separate connection and command timeouts were considered and rejected because they would double the configuration surface for no proven benefit and make fail-open latency harder to reason about.

### Decision 4: The quota store's public interface does not change

The store already accepts `options.timeoutMs`, so only the configuration schema and the startup wiring in `src/server.ts` change. The store's own fallback to 500 when the option is omitted stays in place as the default for direct callers and tests. Moving the default solely into the configuration layer and removing the store fallback was considered and rejected because direct callers and the store's own tests rely on it.

### Decision 5: The timeout is not a secret and does not change any metric

Because the timeout is not sensitive, it is treated like other non-secret tuning values in logs: the effective timeout appears in the quota store's own timeout warning message, and the value is never exposed in a client-facing response, a metric label, or an error message. The quota metrics describe quota state, not store tuning, so no metric is added or altered. Exposing the effective timeout as a metric was considered and rejected because it is static configuration that is already visible in the configuration file.

## Risks / Trade-offs

- **[Per-operation cost compounds on the search path]** — the timeout applies to each operation, and a reservation is made per upstream page per indexer, so a larger value multiplies the latency a search pays while Redis is unresponsive → document the per-operation cost beside the setting and keep the default at 500 ms.
- **[Raising the timeout can slow fail-open]** — an operator who raises the timeout to chase a slow Redis may convert a fast fail-open into a slow one → fail-open semantics still hold and the store still recovers automatically; the documentation states the trade-off so operators choose deliberately.
