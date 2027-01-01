# Design

## Decisions

- **`.strict()` on each object schema** (`z.object({...}).strict()`), not `.catchall(z.never())`, because `.catchall(z.never())` interacts badly with optional keys and union branches. Every nested object gets its own `.strict()` since strictness is per object level. No schema in `src/config.ts` chains `.refine`/`.transform`/`.pipe` onto the object schemas after construction, so `.strict()` is applied directly to the object.
- **Validate the stripped raw document directly.** `loadConfigDocument`/`loadSecretsDocument` previously rebuilt normalized objects containing only known root keys, which would hide root-level unknown keys from a strict schema. Sections now use `.default(...)` on the schema (`ServerSchema.parse({})` etc.) and the raw document (minus extension keys) is parsed directly.
- **Accepted-key lookup via Zod introspection.** On an `unrecognized_keys` issue, the formatter resolves the object schema at `issue.path` by walking `ZodObject.shape`, `ZodArray.element`, `ZodOptional`/`ZodDefault`/`ZodNullable` unwrapping, and `ZodUnion.options`, then lists the object shape keys (union object branches merged). Each unexpected key becomes one detail: `<path>.<key>: unrecognized key; accepted keys: <keys>`.
- **Secret safety.** Only schema key names, JSON paths, and fixed messages are rendered. No issue input values, secret values, or proxy credentials are echoed.
- **Extension keys.** A recursive `stripExtensionKeys` copy drops any mapping key starting with `x-` or `_` before legacy detection and validation in both config and secrets. Arrays are traversed; primitives pass through. This is the only leniency and covers YAML anchor/comment/editor conventions.
- **Legacy shape detection before schema parse.** `rejectLegacyQuotaKeyShapes` runs on the cleaned document before Zod: indexer-level `api`/`nzb` mappings (or `"unlimited"`) and aggregator-level `api`/`nzb` produce targeted `ConfigError`s without secret values. `rejectUnsupportedQuotaLimitForms` continues to catch `limit: "unlimited"`/`null` with an `api: unlimited`/`nzb: unlimited`-pointing message.

## Trade-offs

- Existing configs with harmless unknown keys now fail startup; they must remove the key or prefix it `x-`/`_`.
- Introspection relies on public Zod 4 class APIs (`ZodObject`, `ZodArray`, `ZodUnion`, `ZodOptional`, `ZodDefault`, `ZodNullable`), keeping accepted-key lists derived from the schemas rather than duplicated.
- `catMap` remains a `z.record` and accepts arbitrary category-code keys; strictness applies to the objects that define configuration shape.
