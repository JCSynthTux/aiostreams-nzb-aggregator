# Tasks

## 1. Configuration

- [x] 1.1 Add the `logging.level` schema (default `info`, strict enum) and resolve `logLevel` with `LOG_LEVEL` overriding config in `src/config.ts`.
- [x] 1.2 Add tests in `src/config.test.ts` covering defaults, config value, env override, empty env treated as unset, invalid config value, non-string value, and invalid env value.
- [x] 1.3 Add the commented `logging` block to `config.example.yaml` and update `src/config.example.test.ts`.

## 2. Documentation

- [x] 2.1 Document `logging.level` and `LOG_LEVEL` precedence in `docs/configuration.md` and `docs/deployment.md`.

## 3. Validation and archive

- [x] 3.1 Run `bun run lint`, `bun run typecheck`, `bun test`, and `bunx openspec validate configurable-log-level --strict`.
- [x] 3.2 Smoke-test the entrypoint with `logging.level: warn` and confirm no info request lines.
- [x] 3.3 Archive with `bunx openspec archive configurable-log-level -y` and verify `bunx openspec validate --all --strict`.
