import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConfigError,
  DEFAULT_CATS,
  loadRuntimeConfig,
  PUBLIC_BASE_URL_UNSET_WARNING,
  type RuntimeConfig,
  redactPath,
  validateHost,
  warnIfPublicBaseUrlUnset,
} from "./config";
import { createLogger, logRequest, sanitizeUpstreamDetail, type WritableSink } from "./logger";
import { createRuntimeDeps } from "./server";

const CLIENT_KEY = "client-key-super-secret-1";
const GRAB_SECRET = "grab-secret-that-is-at-least-32-characters-long";
const UPSTREAM_KEY = "upstream-alpha-secret-key";
const PROXY_URL = "http://proxy-user:proxy-pass@proxy.example:8080";

interface FixtureOptions {
  config?: unknown;
  secrets?: unknown;
  configText?: string;
  secretsText?: string;
}

function withFixture<T>(options: FixtureOptions, run: (env: Record<string, string>) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "nzb-config-test-"));
  const configPath = join(dir, "config.yaml");
  const secretsPath = join(dir, "secrets.yaml");
  try {
    if (options.configText !== undefined) {
      writeFileSync(configPath, options.configText);
    } else {
      writeFileSync(configPath, Bun.YAML.stringify(options.config));
    }
    if (options.secretsText !== undefined) {
      writeFileSync(secretsPath, options.secretsText);
    } else if (options.secrets !== undefined) {
      writeFileSync(secretsPath, Bun.YAML.stringify(options.secrets));
    }
    return run({ CONFIG_PATH: configPath, SECRETS_PATH: secretsPath });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function baseConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    indexers: [{ name: "alpha", url: "https://alpha.example" }],
    ...overrides,
  };
}

function baseSecrets(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    auth: { apiKeys: [CLIENT_KEY] },
    grabSecret: GRAB_SECRET,
    indexers: [{ name: "alpha", apiKey: UPSTREAM_KEY }],
    ...overrides,
  };
}

function captureLogger(): {
  logger: { warn(msg: string, fields?: Record<string, unknown>): void };
  warnings: Array<{ msg: string; fields?: Record<string, unknown> }>;
} {
  const warnings: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
  return {
    logger: {
      warn(msg, fields) {
        warnings.push({ msg, fields });
      },
    },
    warnings,
  };
}

function expectConfigError(run: () => unknown, forbidden: string[] = []): ConfigError {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ConfigError);
  const configError = caught as ConfigError;
  for (const value of forbidden) {
    expect(configError.message).not.toContain(value);
  }
  return configError;
}

test("defaults are applied when optional settings are omitted", () => {
  const config = withFixture({ config: baseConfig(), secrets: baseSecrets() }, (env) =>
    loadRuntimeConfig(env),
  );
  expect(config.server.port).toBe(8080);
  expect(config.server.name).toBe("aiostreams-nzb-aggregator");
  expect(config.server.publicBaseUrl).toBeUndefined();
  expect(config.aggregator.searchTimeoutMs).toBe(10000);
  expect(config.aggregator.maxResults).toBe(1000);
  expect(config.aggregator.maxUpstreamPages).toBe(2);
  expect(config.aggregator.pagingBudgetMs).toBe(2500);
  expect(config.aggregator.quotaStoreTimeoutMs).toBe(500);
  expect(config.aggregator.grabLinkTtlHours).toBe(24);
  expect(config.aggregator.upstreamUserAgent).toMatch(/Mozilla\/5\.0/);
  expect(config.aggregator.proxyUrl).toBeUndefined();
  expect(config.aggregator.defaultCats).toBe(DEFAULT_CATS);
  expect(config.aggregator.dedupAcrossIndexers).toBe(false);
  expect(config.aggregator.languageInference).toEqual({ enabled: false, minConfidence: "high" });
  expect(config.auth.apiKeys).toEqual([CLIENT_KEY]);
  expect(config.grabSecret).toBe(GRAB_SECRET);
  expect(config.logLevel).toBe("info");
  expect(config.logTitles).toBe(false);
  expect(config.indexers).toHaveLength(1);
  const alpha = config.indexers[0];
  expect(alpha).toMatchObject({
    name: "alpha",
    url: "https://alpha.example",
    apiPath: "/api",
    enabled: true,
    timeoutMs: 10000,
    priority: 100,
    catMode: "passthrough",
    apiKey: UPSTREAM_KEY,
  });
  expect(alpha.userAgent).toBe(config.aggregator.upstreamUserAgent);
  expect(alpha.proxyUrl).toBeUndefined();
  expect(alpha.catMap).toBeUndefined();
  expect(alpha.grabHosts).toEqual([]);
  expect(alpha.maxUpstreamLimit).toBe(1000);
});

test("per-indexer grabHosts and maxUpstreamLimit are normalized and validated", () => {
  const config = withFixture(
    {
      config: baseConfig({
        aggregator: { maxResults: 500 },
        indexers: [
          {
            name: "alpha",
            url: "https://alpha.example",
            grabHosts: ["Downloads.Alpha.Example", "downloads.alpha.example", "cdn.alpha.example"],
            maxUpstreamLimit: 100,
          },
          { name: "beta", url: "https://beta.example" },
        ],
      }),
      secrets: baseSecrets({
        indexers: [
          { name: "alpha", apiKey: UPSTREAM_KEY },
          { name: "beta", apiKey: "upstream-beta-key" },
        ],
      }),
    },
    (env) => loadRuntimeConfig(env),
  );
  expect(config.indexers[0].grabHosts).toEqual(["downloads.alpha.example", "cdn.alpha.example"]);
  expect(config.indexers[0].maxUpstreamLimit).toBe(100);
  expect(config.indexers[1].grabHosts).toEqual([]);
  expect(config.indexers[1].maxUpstreamLimit).toBe(500);

  for (const badHost of ["https://cdn.example", "cdn.example:443", "cdn.example/path", "", "a b"]) {
    withFixture(
      {
        config: {
          indexers: [{ name: "alpha", url: "https://alpha.example", grabHosts: [badHost] }],
        },
        secrets: baseSecrets(),
      },
      (env) => {
        const error = expectConfigError(
          () => loadRuntimeConfig(env),
          [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
        );
        expect(error.message).toContain("grabHosts");
      },
    );
  }
  for (const badLimit of [0, -1, 1.5, "100"]) {
    withFixture(
      {
        config: {
          indexers: [{ name: "alpha", url: "https://alpha.example", maxUpstreamLimit: badLimit }],
        },
        secrets: baseSecrets(),
      },
      (env) => {
        const error = expectConfigError(
          () => loadRuntimeConfig(env),
          [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
        );
        expect(error.message).toContain("maxUpstreamLimit");
      },
    );
  }
});

test("environment variables override port, log level, and file paths", () => {
  const config = withFixture(
    {
      config: baseConfig({
        server: { port: 8080, publicBaseUrl: "https://nzb.example.com/" },
      }),
      secrets: baseSecrets(),
    },
    (env) => loadRuntimeConfig({ ...env, PORT: "9090", LOG_LEVEL: "debug" }),
  );
  expect(config.server.port).toBe(9090);
  expect(config.logLevel).toBe("debug");
  expect(config.server.publicBaseUrl).toBe("https://nzb.example.com");
});

test("invalid PORT values fail startup naming PORT without secrets", () => {
  for (const badPort of ["not-a-port", "0", "65536", "", "80.5", " 80"]) {
    withFixture({ config: baseConfig(), secrets: baseSecrets() }, (env) => {
      const error = expectConfigError(
        () => loadRuntimeConfig({ ...env, PORT: badPort }),
        [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
      );
      expect(error.message).toContain("PORT");
    });
  }
});

test("invalid LOG_LEVEL fails startup naming LOG_LEVEL", () => {
  withFixture(
    { config: baseConfig({ logging: { level: "warn" } }), secrets: baseSecrets() },
    (env) => {
      const error = expectConfigError(
        () => loadRuntimeConfig({ ...env, LOG_LEVEL: "verbose" }),
        [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
      );
      expect(error.message).toContain("LOG_LEVEL");
    },
  );
});

test("logging.level config sets log level and non-empty LOG_LEVEL overrides it", () => {
  const configLevel = withFixture(
    { config: baseConfig({ logging: { level: "debug" } }), secrets: baseSecrets() },
    (env) => loadRuntimeConfig(env),
  );
  expect(configLevel.logLevel).toBe("debug");

  const envOverride = withFixture(
    { config: baseConfig({ logging: { level: "debug" } }), secrets: baseSecrets() },
    (env) => loadRuntimeConfig({ ...env, LOG_LEVEL: "error" }),
  );
  expect(envOverride.logLevel).toBe("error");

  const emptyEnv = withFixture(
    { config: baseConfig({ logging: { level: "warn" } }), secrets: baseSecrets() },
    (env) => loadRuntimeConfig({ ...env, LOG_LEVEL: "" }),
  );
  expect(emptyEnv.logLevel).toBe("warn");
});

test("invalid logging.level fails startup naming the field and allowed values without secrets", () => {
  withFixture(
    { config: baseConfig({ logging: { level: "verbose" } }), secrets: baseSecrets() },
    (env) => {
      const error = expectConfigError(
        () => loadRuntimeConfig(env),
        [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
      );
      expect(error.message).toContain("logging.level");
      for (const allowed of ["debug", "info", "warn", "error"]) {
        expect(error.message).toContain(allowed);
      }
    },
  );
  withFixture({ config: baseConfig({ logging: { level: 3 } }), secrets: baseSecrets() }, (env) => {
    const error = expectConfigError(
      () => loadRuntimeConfig(env),
      [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
    );
    expect(error.message).toContain("logging.level");
  });
});

test("logging.logTitles defaults to false and accepts boolean true", () => {
  const defaultConfig = withFixture({ config: baseConfig(), secrets: baseSecrets() }, (env) =>
    loadRuntimeConfig(env),
  );
  expect(defaultConfig.logTitles).toBe(false);

  const enabledConfig = withFixture(
    { config: baseConfig({ logging: { level: "info", logTitles: true } }), secrets: baseSecrets() },
    (env) => loadRuntimeConfig(env),
  );
  expect(enabledConfig.logTitles).toBe(true);
});

test("invalid logging.logTitles fails startup naming the field without secrets", () => {
  for (const bad of ["yes", "false", 1, null]) {
    withFixture(
      { config: baseConfig({ logging: { logTitles: bad } }), secrets: baseSecrets() },
      (env) => {
        const error = expectConfigError(
          () => loadRuntimeConfig(env),
          [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
        );
        expect(error.message).toContain("logging.logTitles");
      },
    );
  }
});

test("aggregator.dedupAcrossIndexers defaults to false and accepts boolean true", () => {
  const defaultConfig = withFixture({ config: baseConfig(), secrets: baseSecrets() }, (env) =>
    loadRuntimeConfig(env),
  );
  expect(defaultConfig.aggregator.dedupAcrossIndexers).toBe(false);

  const enabledConfig = withFixture(
    { config: baseConfig({ aggregator: { dedupAcrossIndexers: true } }), secrets: baseSecrets() },
    (env) => loadRuntimeConfig(env),
  );
  expect(enabledConfig.aggregator.dedupAcrossIndexers).toBe(true);
});

test("invalid aggregator.dedupAcrossIndexers fails startup naming the field without secrets", () => {
  for (const bad of ["yes", "false", 1, null]) {
    withFixture(
      { config: baseConfig({ aggregator: { dedupAcrossIndexers: bad } }), secrets: baseSecrets() },
      (env) => {
        const error = expectConfigError(
          () => loadRuntimeConfig(env),
          [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
        );
        expect(error.message).toContain("aggregator.dedupAcrossIndexers");
      },
    );
  }
});

test("aggregator.languageInference defaults to disabled/high and accepts enabled/medium", () => {
  const defaultConfig = withFixture({ config: baseConfig(), secrets: baseSecrets() }, (env) =>
    loadRuntimeConfig(env),
  );
  expect(defaultConfig.aggregator.languageInference).toEqual({
    enabled: false,
    minConfidence: "high",
  });

  const partialConfig = withFixture(
    {
      config: baseConfig({ aggregator: { languageInference: { enabled: true } } }),
      secrets: baseSecrets(),
    },
    (env) => loadRuntimeConfig(env),
  );
  expect(partialConfig.aggregator.languageInference).toEqual({
    enabled: true,
    minConfidence: "high",
  });

  const mediumConfig = withFixture(
    {
      config: baseConfig({
        aggregator: { languageInference: { enabled: true, minConfidence: "medium" } },
      }),
      secrets: baseSecrets(),
    },
    (env) => loadRuntimeConfig(env),
  );
  expect(mediumConfig.aggregator.languageInference).toEqual({
    enabled: true,
    minConfidence: "medium",
  });
});

test("aggregator paging settings default and validate strictly", () => {
  const defaultConfig = withFixture({ config: baseConfig(), secrets: baseSecrets() }, (env) =>
    loadRuntimeConfig(env),
  );
  expect(defaultConfig.aggregator.maxUpstreamPages).toBe(2);
  expect(defaultConfig.aggregator.pagingBudgetMs).toBe(2500);

  const configured = withFixture(
    {
      config: baseConfig({ aggregator: { maxUpstreamPages: 3, pagingBudgetMs: 1200 } }),
      secrets: baseSecrets(),
    },
    (env) => loadRuntimeConfig(env),
  );
  expect(configured.aggregator.maxUpstreamPages).toBe(3);
  expect(configured.aggregator.pagingBudgetMs).toBe(1200);

  for (const badPages of [0, 4, -1, 1.5, "2"]) {
    withFixture(
      {
        config: baseConfig({ aggregator: { maxUpstreamPages: badPages } }),
        secrets: baseSecrets(),
      },
      (env) => {
        const error = expectConfigError(
          () => loadRuntimeConfig(env),
          [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
        );
        expect(error.message).toContain("maxUpstreamPages");
      },
    );
  }
  for (const badBudget of [0, -1, 1.5, "2500"]) {
    withFixture(
      { config: baseConfig({ aggregator: { pagingBudgetMs: badBudget } }), secrets: baseSecrets() },
      (env) => {
        const error = expectConfigError(
          () => loadRuntimeConfig(env),
          [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
        );
        expect(error.message).toContain("pagingBudgetMs");
      },
    );
  }
});

test("aggregator.quotaStoreTimeoutMs defaults to 500, accepts values, and rejects invalid values", () => {
  const defaultConfig = withFixture({ config: baseConfig(), secrets: baseSecrets() }, (env) =>
    loadRuntimeConfig(env),
  );
  expect(defaultConfig.aggregator.quotaStoreTimeoutMs).toBe(500);

  const configured = withFixture(
    {
      config: baseConfig({ aggregator: { quotaStoreTimeoutMs: 2000 } }),
      secrets: baseSecrets(),
    },
    (env) => loadRuntimeConfig(env),
  );
  expect(configured.aggregator.quotaStoreTimeoutMs).toBe(2000);

  for (const badTimeout of [0, -1, 1.5, "2000", null]) {
    withFixture(
      {
        config: baseConfig({ aggregator: { quotaStoreTimeoutMs: badTimeout } }),
        secrets: baseSecrets(),
      },
      (env) => {
        const error = expectConfigError(
          () => loadRuntimeConfig(env),
          [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
        );
        expect(error.message).toContain("aggregator.quotaStoreTimeoutMs");
      },
    );
  }
});

test("invalid aggregator.languageInference fails startup naming the field without secrets", () => {
  for (const bad of ["yes", "false", 1, null]) {
    withFixture(
      {
        config: baseConfig({ aggregator: { languageInference: { enabled: bad } } }),
        secrets: baseSecrets(),
      },
      (env) => {
        const error = expectConfigError(
          () => loadRuntimeConfig(env),
          [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
        );
        expect(error.message).toContain("aggregator.languageInference.enabled");
      },
    );
  }
  for (const bad of ["low", "HIGH", 1, null]) {
    withFixture(
      {
        config: baseConfig({ aggregator: { languageInference: { minConfidence: bad } } }),
        secrets: baseSecrets(),
      },
      (env) => {
        const error = expectConfigError(
          () => loadRuntimeConfig(env),
          [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
        );
        expect(error.message).toContain("aggregator.languageInference.minConfidence");
      },
    );
  }
  for (const bad of ["on", 1, []]) {
    withFixture(
      {
        config: baseConfig({ aggregator: { languageInference: bad } }),
        secrets: baseSecrets(),
      },
      (env) => {
        const error = expectConfigError(
          () => loadRuntimeConfig(env),
          [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
        );
        expect(error.message).toContain("aggregator.languageInference");
      },
    );
  }
});

test("aggregator.titleNormalisation defaults to disabled and accepts true", () => {
  const defaultConfig = withFixture({ config: baseConfig(), secrets: baseSecrets() }, (env) =>
    loadRuntimeConfig(env),
  );
  expect(defaultConfig.aggregator.titleNormalisation).toEqual({ enabled: false });

  const enabledConfig = withFixture(
    {
      config: baseConfig({ aggregator: { titleNormalisation: { enabled: true } } }),
      secrets: baseSecrets(),
    },
    (env) => loadRuntimeConfig(env),
  );
  expect(enabledConfig.aggregator.titleNormalisation).toEqual({ enabled: true });

  const emptyConfig = withFixture(
    {
      config: baseConfig({ aggregator: { titleNormalisation: {} } }),
      secrets: baseSecrets(),
    },
    (env) => loadRuntimeConfig(env),
  );
  expect(emptyConfig.aggregator.titleNormalisation).toEqual({ enabled: false });
});

test("invalid aggregator.titleNormalisation fails startup naming the field without secrets", () => {
  for (const bad of ["yes", "false", 1, null, []]) {
    withFixture(
      {
        config: baseConfig({ aggregator: { titleNormalisation: { enabled: bad } } }),
        secrets: baseSecrets(),
      },
      (env) => {
        const error = expectConfigError(
          () => loadRuntimeConfig(env),
          [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
        );
        expect(error.message).toContain("aggregator.titleNormalisation.enabled");
      },
    );
  }
  for (const bad of ["on", 1, true]) {
    withFixture(
      {
        config: baseConfig({ aggregator: { titleNormalisation: bad } }),
        secrets: baseSecrets(),
      },
      (env) => {
        const error = expectConfigError(
          () => loadRuntimeConfig(env),
          [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
        );
        expect(error.message).toContain("aggregator.titleNormalisation");
      },
    );
  }
});

test("resolved warn log level from config suppresses info request logs and keeps warnings", () => {
  let buffer = "";
  const sink: WritableSink = {
    write(chunk: string) {
      buffer += chunk;
      return true;
    },
  };
  withFixture(
    { config: baseConfig({ logging: { level: "warn" } }), secrets: baseSecrets() },
    (env) => {
      const config = loadRuntimeConfig(env);
      expect(config.logLevel).toBe("warn");
      const logger = createLogger(config.logLevel, sink);
      logRequest(logger, { method: "GET", path: "/api?t=caps", status: 200, durationMs: 1 });
      logger.warn("warning event", { detail: "x" });
    },
  );
  const lines = buffer
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(lines).toHaveLength(1);
  expect(lines[0].level).toBe("warn");
  expect(lines[0].msg).toBe("warning event");
});

test("publicBaseUrl unset logs startup warning and helper warns", () => {
  const capture = captureLogger();
  withFixture({ config: baseConfig(), secrets: baseSecrets() }, (env) => {
    const config = loadRuntimeConfig(env, capture.logger);
    expect(capture.warnings).toHaveLength(1);
    expect(capture.warnings[0].msg).toBe(PUBLIC_BASE_URL_UNSET_WARNING);
    expect(capture.warnings[0].msg).toContain("publicBaseUrl");
    expect(capture.warnings[0].msg).toContain("Host");
    capture.warnings.length = 0;
    warnIfPublicBaseUrlUnset(config, capture.logger);
    expect(capture.warnings).toHaveLength(1);
  });
  const captureSet = captureLogger();
  withFixture(
    {
      config: baseConfig({
        server: { publicBaseUrl: "https://nzb.example.com" },
      }),
      secrets: baseSecrets(),
    },
    (env) => {
      loadRuntimeConfig(env, captureSet.logger);
      expect(captureSet.warnings).toHaveLength(0);
    },
  );
});

test("per-indexer proxy precedence and User-Agent overrides resolve correctly", () => {
  const config = withFixture(
    {
      config: baseConfig({
        server: { publicBaseUrl: "https://nzb.example.com" },
        aggregator: {
          proxyUrl: PROXY_URL,
          upstreamUserAgent: "GlobalAgent/1.0",
          searchTimeoutMs: 500,
        },
        indexers: [
          {
            name: "alpha",
            url: "https://alpha.example/",
            proxyUrl: "http://alpha-proxy.example:3128",
            userAgent: "IndexerAgent/1.0",
            timeoutMs: 200,
            priority: 10,
            catMode: "strip",
            catMap: { "2000": "2040" },
          },
          { name: "beta", url: "https://beta.example" },
          { name: "gamma", url: "https://gamma.example", proxyUrl: "" },
          { name: "delta", url: "https://delta.example", enabled: false },
        ],
      }),
      secrets: baseSecrets({
        indexers: [
          { name: "alpha", apiKey: "alpha-key" },
          { name: "beta", apiKey: "beta-key" },
          { name: "gamma", apiKey: "gamma-key" },
        ],
      }),
    },
    (env) => loadRuntimeConfig(env),
  );

  const [alpha, beta, gamma, delta] = config.indexers;
  expect(alpha.url).toBe("https://alpha.example");
  expect(alpha.proxyUrl).toBe("http://alpha-proxy.example:3128");
  expect(alpha.userAgent).toBe("IndexerAgent/1.0");
  expect(alpha.timeoutMs).toBe(200);
  expect(alpha.priority).toBe(10);
  expect(alpha.catMode).toBe("strip");
  expect(alpha.catMap).toEqual({ "2000": "2040" });
  expect(beta.proxyUrl).toBe(PROXY_URL);
  expect(beta.userAgent).toBe("GlobalAgent/1.0");
  expect(beta.timeoutMs).toBe(500);
  expect(gamma.proxyUrl).toBeUndefined();
  expect(delta.enabled).toBe(false);
  expect(delta.apiKey).toBe("");
});

test("global empty proxy and absent proxy resolve to direct connections", () => {
  const config = withFixture(
    {
      config: baseConfig({
        aggregator: { proxyUrl: "" },
        indexers: [{ name: "alpha", url: "https://alpha.example" }],
      }),
      secrets: baseSecrets(),
    },
    (env) => loadRuntimeConfig(env),
  );
  expect(config.aggregator.proxyUrl).toBeUndefined();
  expect(config.indexers[0].proxyUrl).toBeUndefined();
});

test("disabled indexer may omit API key and unmatched secrets are ignored", () => {
  const config = withFixture(
    {
      config: {
        indexers: [{ name: "beta", url: "https://beta.example", enabled: false }],
      },
      secrets: baseSecrets({
        indexers: [
          { name: "beta", apiKey: "" },
          { name: "unmatched", apiKey: "unmatched-secret-key" },
        ],
      }),
    },
    (env) => loadRuntimeConfig(env),
  );
  expect(config.indexers).toHaveLength(1);
  expect(config.indexers[0].enabled).toBe(false);
  expect(config.indexers[0].apiKey).toBe("");
});

test("enabled indexer missing API key fails naming the indexer", () => {
  withFixture(
    {
      config: baseConfig(),
      secrets: baseSecrets({ indexers: [] }),
    },
    (env) => {
      const error = expectConfigError(
        () => loadRuntimeConfig(env),
        [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
      );
      expect(error.message).toContain("alpha");
      expect(error.message).toContain("API key");
    },
  );
});

test("missing secrets file fails naming the path without secret values", () => {
  withFixture(
    {
      config: baseConfig(),
      secrets: baseSecrets(),
    },
    (env) => {
      const missingPath = join(env.CONFIG_PATH, "does-not-exist-secrets.yaml");
      const error = expectConfigError(
        () => loadRuntimeConfig({ ...env, SECRETS_PATH: missingPath }),
        [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
      );
      expect(error.message).toContain(missingPath);
    },
  );
});

test("malformed YAML in config and secrets fails with parse error without values", () => {
  withFixture(
    {
      configText: "server:\n  port: [unterminated\n",
      secrets: baseSecrets(),
    },
    (env) => {
      const error = expectConfigError(
        () => loadRuntimeConfig(env),
        [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
      );
      expect(error.message.toLowerCase()).toContain("yaml");
    },
  );
  withFixture(
    {
      config: baseConfig(),
      secretsText: `auth:\n  apiKeys: [${CLIENT_KEY}\n`,
    },
    (env) => {
      const error = expectConfigError(() => loadRuntimeConfig(env), [CLIENT_KEY]);
      expect(error.message.toLowerCase()).toContain("yaml");
    },
  );
});

test("empty client API keys and blank keys abort startup", () => {
  withFixture({ config: baseConfig(), secrets: baseSecrets({ auth: { apiKeys: [] } }) }, (env) => {
    const error = expectConfigError(
      () => loadRuntimeConfig(env),
      [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
    );
    expect(error.message).toContain("apiKeys");
  });
  withFixture(
    { config: baseConfig(), secrets: baseSecrets({ auth: { apiKeys: [CLIENT_KEY, "   "] } }) },
    (env) => {
      const error = expectConfigError(
        () => loadRuntimeConfig(env),
        [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
      );
      expect(error.message).toContain("apiKeys");
    },
  );
});

test("missing or short grabSecret aborts startup without leaking secrets", () => {
  withFixture(
    {
      config: baseConfig(),
      secrets: {
        auth: { apiKeys: [CLIENT_KEY] },
        indexers: [{ name: "alpha", apiKey: UPSTREAM_KEY }],
      },
    },
    (env) => {
      const error = expectConfigError(() => loadRuntimeConfig(env), [CLIENT_KEY, UPSTREAM_KEY]);
      expect(error.message).toContain("grabSecret");
    },
  );
  const shortSecret = "too-short-secret";
  withFixture(
    {
      config: baseConfig(),
      secrets: baseSecrets({ grabSecret: shortSecret }),
    },
    (env) => {
      const error = expectConfigError(
        () => loadRuntimeConfig(env),
        [CLIENT_KEY, UPSTREAM_KEY, shortSecret],
      );
      expect(error.message).toContain("grabSecret");
    },
  );
});

test("invalid numeric configuration, URLs, catMode, and duplicate names are rejected", () => {
  const cases: Array<{ label: string; config: unknown; configText?: string }> = [
    { label: "port too large", config: baseConfig({ server: { port: 70000 } }) },
    { label: "port zero", config: baseConfig({ server: { port: 0 } }) },
    { label: "maxResults zero", config: baseConfig({ aggregator: { maxResults: 0 } }) },
    { label: "searchTimeoutMs zero", config: baseConfig({ aggregator: { searchTimeoutMs: 0 } }) },
    { label: "ttl zero", config: baseConfig({ aggregator: { grabLinkTtlHours: 0 } }) },
    {
      label: "ftp indexer url",
      config: baseConfig({ indexers: [{ name: "alpha", url: "ftp://alpha.example" }] }),
    },
    {
      label: "relative indexer url",
      config: baseConfig({ indexers: [{ name: "alpha", url: "/api" }] }),
    },
    {
      label: "invalid proxy",
      config: baseConfig({ aggregator: { proxyUrl: "socks9://proxy.example" } }),
    },
    {
      label: "invalid publicBaseUrl",
      config: baseConfig({ server: { publicBaseUrl: "ftp://nzb.example" } }),
    },
    {
      label: "publicBaseUrl with query",
      config: baseConfig({ server: { publicBaseUrl: "https://nzb.example/?x=1" } }),
    },
    {
      label: "invalid catMode",
      config: baseConfig({
        indexers: [{ name: "alpha", url: "https://alpha.example", catMode: "map" }],
      }),
    },
    {
      label: "apiPath without slash",
      config: baseConfig({
        indexers: [{ name: "alpha", url: "https://alpha.example", apiPath: "api" }],
      }),
    },
    {
      label: "blank indexer name",
      config: baseConfig({ indexers: [{ name: "  ", url: "https://alpha.example" }] }),
    },
    {
      label: "duplicate indexer names",
      config: baseConfig({
        indexers: [
          { name: "alpha", url: "https://alpha.example" },
          { name: "alpha", url: "https://beta.example" },
        ],
      }),
    },
    {
      label: "root not mapping",
      config: ["not", "a", "mapping"],
    },
  ];

  for (const testCase of cases) {
    withFixture(
      {
        config: testCase.config,
        configText: testCase.configText,
        secrets: baseSecrets({
          indexers: [
            { name: "alpha", apiKey: UPSTREAM_KEY },
            { name: "beta", apiKey: "beta-key" },
          ],
        }),
      },
      (env) => {
        const error = expectConfigError(
          () => loadRuntimeConfig(env),
          [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
        );
        expect(error.message.length).toBeGreaterThan(0);
        if (testCase.label === "duplicate indexer names") {
          expect(error.message).toContain("alpha");
        }
      },
    );
  }
});

test("configuration changes on disk require restart and do not mutate loaded config", () => {
  withFixture({ config: baseConfig(), secrets: baseSecrets() }, (env) => {
    const loaded = loadRuntimeConfig(env);
    expect(loaded.server.port).toBe(8080);
    expect(loaded.server.name).toBe("aiostreams-nzb-aggregator");

    writeFileSync(
      env.CONFIG_PATH,
      Bun.YAML.stringify(
        baseConfig({
          server: { port: 9090, name: "Changed Name" },
        }),
      ),
    );

    expect(loaded.server.port).toBe(8080);
    expect(loaded.server.name).toBe("aiostreams-nzb-aggregator");
    const reloaded = loadRuntimeConfig(env);
    expect(reloaded.server.port).toBe(9090);
    expect(reloaded.server.name).toBe("Changed Name");
  });
});

test("validation errors never echo proxy credentials or secret values", () => {
  withFixture(
    {
      config: baseConfig({
        aggregator: { proxyUrl: PROXY_URL },
      }),
      secrets: baseSecrets({ grabSecret: "short" }),
    },
    (env) => {
      const error = expectConfigError(
        () => loadRuntimeConfig(env),
        [CLIENT_KEY, UPSTREAM_KEY, PROXY_URL, "proxy-pass", "proxy-user"],
      );
      expect(error.message).toContain("grabSecret");
    },
  );
  withFixture(
    {
      config: baseConfig({
        aggregator: { proxyUrl: "http://user:secretproxy@host:999999" },
      }),
      secrets: baseSecrets(),
    },
    (env) => {
      const error = expectConfigError(
        () => loadRuntimeConfig(env),
        [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY, "secretproxy", "user:"],
      );
      expect(error.message).not.toContain("http://");
    },
  );
});

test("config exposes redactPath helper from logger", () => {
  expect(redactPath("/api?t=movie&apikey=secret&limit=10")).toBe("/api?t=movie&limit=10");
});

test("validateHost accepts hostname[:port] and IPv6 bracketed hosts and rejects malformed values", () => {
  expect(validateHost("nzb.local:8080")).toBe("nzb.local:8080");
  expect(validateHost("nzb.example.com")).toBe("nzb.example.com");
  expect(validateHost("localhost")).toBe("localhost");
  expect(validateHost("127.0.0.1:8080")).toBe("127.0.0.1:8080");
  expect(validateHost("[::1]:8080")).toBe("[::1]:8080");
  expect(validateHost("[2001:db8::1]")).toBe("[2001:db8::1]");

  const invalid = [
    undefined,
    null,
    "",
    "evil.example/path",
    "https://evil.example",
    "user@evil.example",
    "evil.example:99999",
    "evil.example:0",
    "evil.example:",
    "evil.example:80:80",
    " evil.example",
    "evil.example ",
    "evil.example\r\nX: y",
    "evil..example",
    "-evil.example",
    "evil-.example",
    "evil_example",
    "[::1",
    "::1",
    "evil.example/path:80",
  ];
  for (const host of invalid) {
    expect(validateHost(host)).toBeNull();
  }
});

test("RuntimeConfig type exposes expected shape", () => {
  const config = withFixture({ config: baseConfig(), secrets: baseSecrets() }, (env) =>
    loadRuntimeConfig(env),
  ) satisfies RuntimeConfig;
  expect(config.indexers[0].catMode).toBe("passthrough");
});

const REDIS_URL = "redis://user:redis-secret@redis.example:6379/0";

test("quotaDefaults merge under per-indexer quotas with indexer fields winning", () => {
  const config = withFixture(
    {
      config: baseConfig({
        aggregator: {
          quotaDefaults: {
            api: { limit: 1000, reset: "daily", resetTime: "00:00", timezone: "UTC" },
            nzb: { limit: 500, reset: "daily", resetTime: "00:00", timezone: "UTC" },
          },
        },
        indexers: [
          {
            name: "alpha",
            url: "https://alpha.example",
            quotas: {
              api: { resetTime: "04:30", timezone: "Africa/Johannesburg" },
              nzb: { limit: 200 },
            },
          },
          { name: "beta", url: "https://beta.example" },
        ],
      }),
      secrets: baseSecrets({
        redisUrl: REDIS_URL,
        indexers: [
          { name: "alpha", apiKey: UPSTREAM_KEY },
          { name: "beta", apiKey: "upstream-beta-key" },
        ],
      }),
    },
    (env) => loadRuntimeConfig(env),
  );

  expect(config.redisUrl).toBe(REDIS_URL);
  expect(config.indexers[0].quotas).toEqual({
    api: { limit: 1000, reset: "daily", resetTime: "04:30", timezone: "Africa/Johannesburg" },
    nzb: { limit: 200, reset: "daily", resetTime: "00:00", timezone: "UTC" },
  });
  expect(config.indexers[1].quotas).toBeUndefined();
});

test("quota unit timezone defaults to UTC when omitted", () => {
  const config = withFixture(
    {
      config: baseConfig({
        indexers: [
          {
            name: "alpha",
            url: "https://alpha.example",
            quotas: { api: { limit: 10, reset: "daily", resetTime: "01:15" } },
          },
        ],
      }),
      secrets: baseSecrets({ redisUrl: "rediss://redis.example:6380/1" }),
    },
    (env) => loadRuntimeConfig(env),
  );
  expect(config.indexers[0].quotas?.api).toEqual({
    limit: 10,
    reset: "daily",
    resetTime: "01:15",
    timezone: "UTC",
  });
});

test("disabled indexers with quotas do not require redisUrl", () => {
  const config = withFixture(
    {
      config: baseConfig({
        indexers: [
          {
            name: "alpha",
            url: "https://alpha.example",
            enabled: false,
            quotas: { api: { limit: 10, reset: "daily", resetTime: "00:00" } },
          },
        ],
      }),
      secrets: baseSecrets({ indexers: [] }),
    },
    (env) => loadRuntimeConfig(env),
  );
  expect(config.redisUrl).toBeUndefined();
  expect(config.indexers[0].quotas?.api?.limit).toBe(10);
});

test("enabled quotas require redisUrl in secrets without leaking secret values", () => {
  withFixture(
    {
      config: baseConfig({
        indexers: [
          {
            name: "alpha",
            url: "https://alpha.example",
            quotas: { api: { limit: 10, reset: "daily", resetTime: "00:00" } },
          },
        ],
      }),
      secrets: baseSecrets(),
    },
    (env) => {
      const error = expectConfigError(
        () => loadRuntimeConfig(env),
        [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY],
      );
      expect(error.message).toContain("redisUrl");
    },
  );
});

test("invalid quota values and incomplete units are rejected", () => {
  const cases: Array<{ quotas: unknown; quotaDefaults?: unknown; field: string }> = [
    { quotas: { api: { limit: 0, reset: "daily", resetTime: "00:00" } }, field: "limit" },
    { quotas: { api: { limit: -1, reset: "daily", resetTime: "00:00" } }, field: "limit" },
    { quotas: { api: { limit: 1.5, reset: "daily", resetTime: "00:00" } }, field: "limit" },
    { quotas: { api: { limit: 10, reset: "hourly", resetTime: "00:00" } }, field: "reset" },
    { quotas: { api: { limit: 10, reset: "daily", resetTime: "24:00" } }, field: "resetTime" },
    { quotas: { api: { limit: 10, reset: "daily", resetTime: "4:30" } }, field: "resetTime" },
    {
      quotas: { api: { limit: 10, reset: "daily", resetTime: "00:00", timezone: "Mars/Base" } },
      field: "timezone",
    },
    { quotas: { api: {} }, field: "limit" },
    {
      quotas: { nzb: { reset: "daily", resetTime: "00:00" } },
      quotaDefaults: { api: { limit: 5 }, nzb: { resetTime: "00:00" } },
      field: "limit",
    },
  ];
  for (const testCase of cases) {
    withFixture(
      {
        config: baseConfig({
          ...(testCase.quotaDefaults !== undefined
            ? { aggregator: { quotaDefaults: testCase.quotaDefaults } }
            : {}),
          indexers: [{ name: "alpha", url: "https://alpha.example", quotas: testCase.quotas }],
        }),
        secrets: baseSecrets({ redisUrl: REDIS_URL }),
      },
      (env) => {
        const error = expectConfigError(
          () => loadRuntimeConfig(env),
          [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY, REDIS_URL],
        );
        expect(error.message.toLowerCase()).toContain(testCase.field.toLowerCase());
      },
    );
  }
});

test("invalid redisUrl schemes are rejected without leaking the value", () => {
  for (const badUrl of ["http://redis.example:6379/0", "redis://", "not-a-url", ""]) {
    withFixture(
      {
        config: baseConfig(),
        secrets: baseSecrets({ redisUrl: badUrl }),
      },
      (env) => {
        const forbidden = [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY];
        if (badUrl.length > 0 && badUrl !== "redis://") {
          forbidden.push(badUrl);
        }
        const error = expectConfigError(() => loadRuntimeConfig(env), forbidden);
        expect(error.message).toContain("redisUrl");
      },
    );
  }
});

test("redisUrl and quota configuration stay out of warnings and sanitized details", () => {
  const { logger, warnings } = captureLogger();
  const config = withFixture(
    {
      config: baseConfig({
        indexers: [
          {
            name: "alpha",
            url: "https://alpha.example",
            quotas: { api: { limit: 10, reset: "daily", resetTime: "00:00" } },
          },
        ],
      }),
      secrets: baseSecrets({ redisUrl: REDIS_URL }),
    },
    (env) => loadRuntimeConfig(env, logger),
  );
  expect(config.redisUrl).toBe(REDIS_URL);
  expect(warnings.length).toBeGreaterThan(0);
  expect(JSON.stringify(warnings)).not.toContain(REDIS_URL);
  expect(JSON.stringify(warnings)).not.toContain("redis-secret");

  const sanitized = sanitizeUpstreamDetail(`failed to connect ${REDIS_URL}`, [REDIS_URL]);
  expect(sanitized).not.toContain(REDIS_URL);
  expect(sanitized).not.toContain("redis-secret");
  expect(sanitizeUpstreamDetail("failed redis://host:6379/0")).not.toContain("redis://");
});

test("configured quotaStoreTimeoutMs reaches the redis quota store at startup", async () => {
  const silent = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open() {},
      data() {},
      close() {},
      error() {},
    },
  });
  try {
    const redisUrl = `redis://127.0.0.1:${silent.port}/0`;
    const config = withFixture(
      {
        config: baseConfig({
          aggregator: { quotaStoreTimeoutMs: 50 },
          indexers: [
            {
              name: "alpha",
              url: "https://alpha.example",
              quotas: { api: { limit: 10, reset: "daily", resetTime: "00:00" } },
            },
          ],
        }),
        secrets: baseSecrets({ redisUrl }),
      },
      (env) => loadRuntimeConfig(env),
    );
    expect(config.aggregator.quotaStoreTimeoutMs).toBe(50);

    let logs = "";
    const logger = createLogger("warn", {
      write(chunk: string) {
        logs += chunk;
        return true;
      },
    });
    const deps = createRuntimeDeps(config, logger);
    try {
      const started = performance.now();
      const decision = await deps.quotas?.reserve("alpha", "api");
      const elapsed = performance.now() - started;
      expect(decision?.allowed).toBe(true);
      expect(decision?.storeUp).toBe(false);
      expect(elapsed).toBeLessThan(300);
      expect(elapsed).toBeGreaterThanOrEqual(20);
      expect(logs).toContain("timed out after 50 ms");
    } finally {
      await deps.quotas?.close();
    }
  } finally {
    silent.stop(true);
  }
});

test("no quotas anywhere leaves runtime config stateless with no redis URL", () => {
  const config = withFixture({ config: baseConfig(), secrets: baseSecrets() }, (env) =>
    loadRuntimeConfig(env),
  );
  expect(config.redisUrl).toBeUndefined();
  expect(config.indexers[0].quotas).toBeUndefined();
});

test("unlimited quota forms resolve without requiring redisUrl", () => {
  const unlimited = { limit: null, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };

  // Omitted quotas and an empty map stay stateless with no quota configuration.
  for (const quotas of [undefined, {}]) {
    const config = withFixture(
      {
        config: baseConfig({
          indexers: [
            {
              name: "alpha",
              url: "https://alpha.example",
              ...(quotas !== undefined ? { quotas } : {}),
            },
          ],
        }),
        secrets: baseSecrets(),
      },
      (env) => loadRuntimeConfig(env),
    );
    expect(config.redisUrl).toBeUndefined();
    expect(config.indexers[0].quotas).toBeUndefined();
  }

  // Indexer-level shortcut marks both units unlimited.
  const allUnlimited = withFixture(
    {
      config: baseConfig({
        indexers: [{ name: "alpha", url: "https://alpha.example", quotas: "unlimited" }],
      }),
      secrets: baseSecrets(),
    },
    (env) => loadRuntimeConfig(env),
  );
  expect(allUnlimited.redisUrl).toBeUndefined();
  expect(allUnlimited.indexers[0].quotas).toEqual({ api: unlimited, nzb: unlimited });

  // Per-unit string plus a finite sibling unit (VIP indexer: capped API, unlimited grabs).
  const mixed = withFixture(
    {
      config: baseConfig({
        indexers: [
          {
            name: "alpha",
            url: "https://alpha.example",
            quotas: {
              api: { limit: 1000, reset: "daily", resetTime: "04:30", timezone: "UTC" },
              nzb: "unlimited",
            },
          },
        ],
      }),
      secrets: baseSecrets({ redisUrl: REDIS_URL }),
    },
    (env) => loadRuntimeConfig(env),
  );
  expect(mixed.indexers[0].quotas).toEqual({
    api: { limit: 1000, reset: "daily", resetTime: "04:30", timezone: "UTC" },
    nzb: unlimited,
  });
});

test("unlimited units inherit quotaDefaults resetTime and timezone for the counter window", () => {
  const config = withFixture(
    {
      config: baseConfig({
        aggregator: {
          quotaDefaults: {
            api: { resetTime: "04:30", timezone: "Africa/Johannesburg" },
            nzb: { limit: 10, reset: "daily", resetTime: "02:00", timezone: "UTC" },
          },
        },
        indexers: [
          {
            name: "alpha",
            url: "https://alpha.example",
            quotas: { api: "unlimited", nzb: { limit: 10 } },
          },
        ],
      }),
      secrets: baseSecrets({ redisUrl: REDIS_URL }),
    },
    (env) => loadRuntimeConfig(env),
  );
  expect(config.indexers[0].quotas?.api).toEqual({
    limit: null,
    reset: "daily",
    resetTime: "04:30",
    timezone: "Africa/Johannesburg",
  });
  expect(config.indexers[0].quotas?.nzb).toEqual({
    limit: 10,
    reset: "daily",
    resetTime: "02:00",
    timezone: "UTC",
  });
});

test("limit: unlimited is rejected with a clear message pointing at api: unlimited", () => {
  for (const quotas of [
    { api: { limit: "unlimited", reset: "daily", resetTime: "00:00" } },
    { api: { limit: null, reset: "daily", resetTime: "00:00" } },
    { api: "unlimited", nzb: { limit: "unlimited", reset: "daily", resetTime: "00:00" } },
  ]) {
    withFixture(
      {
        config: baseConfig({
          indexers: [{ name: "alpha", url: "https://alpha.example", quotas }],
        }),
        secrets: baseSecrets({ redisUrl: REDIS_URL }),
      },
      (env) => {
        const error = expectConfigError(
          () => loadRuntimeConfig(env),
          [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY, REDIS_URL],
        );
        expect(error.message).toContain("limit");
        expect(error.message).toContain("api: unlimited");
        expect(error.message).toContain("instead of `limit:");
      },
    );
  }
});

test("unknown quota forms are rejected with clear messages", () => {
  const cases: Array<{ quotas: unknown; field: string }> = [
    { quotas: "forever", field: "quotas" },
    { quotas: { api: "forever" }, field: "api" },
    { quotas: { api: 5 }, field: "api" },
  ];
  for (const testCase of cases) {
    withFixture(
      {
        config: baseConfig({
          indexers: [{ name: "alpha", url: "https://alpha.example", quotas: testCase.quotas }],
        }),
        secrets: baseSecrets({ redisUrl: REDIS_URL }),
      },
      (env) => {
        const error = expectConfigError(
          () => loadRuntimeConfig(env),
          [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY, REDIS_URL],
        );
        expect(error.message).toContain(testCase.field);
        expect(error.message).toContain("unlimited");
      },
    );
  }
});

const SENTINEL_VALUE = "value-that-must-not-be-echoed";

test("unknown keys at every config and secrets level fail with path, key, and accepted keys", () => {
  const cases: Array<{
    label: string;
    config: unknown;
    secrets?: unknown;
    path: string;
    accepted: string;
  }> = [
    {
      label: "root config",
      config: { ...baseConfig(), bogusRoot: SENTINEL_VALUE },
      path: "bogusRoot",
      accepted: "server, aggregator, logging, indexers",
    },
    {
      label: "server",
      config: baseConfig({ server: { bogusServer: SENTINEL_VALUE } }),
      path: "server.bogusServer",
      accepted: "port, publicBaseUrl, name",
    },
    {
      label: "aggregator",
      config: baseConfig({ aggregator: { bogusAggregator: SENTINEL_VALUE } }),
      path: "aggregator.bogusAggregator",
      accepted:
        "searchTimeoutMs, maxResults, maxUpstreamPages, pagingBudgetMs, quotaStoreTimeoutMs, grabLinkTtlHours, upstreamUserAgent, proxyUrl, dedupAcrossIndexers, languageInference, titleNormalisation, quotaDefaults",
    },
    {
      label: "aggregator.languageInference",
      config: baseConfig({
        aggregator: { languageInference: { bogusLanguage: SENTINEL_VALUE } },
      }),
      path: "aggregator.languageInference.bogusLanguage",
      accepted: "enabled, minConfidence",
    },
    {
      label: "aggregator.titleNormalisation",
      config: baseConfig({
        aggregator: { titleNormalisation: { bogusTitle: SENTINEL_VALUE } },
      }),
      path: "aggregator.titleNormalisation.bogusTitle",
      accepted: "enabled",
    },
    {
      label: "aggregator.quotaDefaults",
      config: baseConfig({ aggregator: { quotaDefaults: { bogusDefaults: SENTINEL_VALUE } } }),
      path: "aggregator.quotaDefaults.bogusDefaults",
      accepted: "api, nzb",
    },
    {
      label: "aggregator.quotaDefaults.api",
      config: baseConfig({
        aggregator: { quotaDefaults: { api: { limit: 5, bogusDefaultField: SENTINEL_VALUE } } },
      }),
      path: "aggregator.quotaDefaults.api.bogusDefaultField",
      accepted: "limit, reset, resetTime, timezone",
    },
    {
      label: "logging",
      config: baseConfig({ logging: { bogusLogging: SENTINEL_VALUE } }),
      path: "logging.bogusLogging",
      accepted: "level, logTitles",
    },
    {
      label: "indexer",
      config: baseConfig({
        indexers: [{ name: "alpha", url: "https://alpha.example", bogusIndexer: SENTINEL_VALUE }],
      }),
      path: "indexers.0.bogusIndexer",
      accepted:
        "name, url, provider, apiPath, enabled, timeoutMs, userAgent, proxyUrl, priority, catMode, catMap, grabHosts, maxUpstreamLimit, quotas",
    },
    {
      label: "indexer quotas",
      config: baseConfig({
        indexers: [
          { name: "alpha", url: "https://alpha.example", quotas: { bogusQuota: SENTINEL_VALUE } },
        ],
      }),
      path: "indexers.0.quotas.bogusQuota",
      accepted: "api, nzb",
    },
    {
      label: "indexer quotas.api",
      config: baseConfig({
        indexers: [
          {
            name: "alpha",
            url: "https://alpha.example",
            quotas: { api: { limit: 5, bogusUnit: SENTINEL_VALUE } },
          },
        ],
      }),
      path: "indexers.0.quotas.api.bogusUnit",
      accepted: "limit, reset, resetTime, timezone",
    },
    {
      label: "root secrets",
      config: baseConfig(),
      secrets: baseSecrets({ redisUrl: REDIS_URL, bogusSecretRoot: SENTINEL_VALUE }),
      path: "bogusSecretRoot",
      accepted: "auth, grabSecret, redisUrl, indexers",
    },
    {
      label: "auth secrets",
      config: baseConfig(),
      secrets: baseSecrets({
        redisUrl: REDIS_URL,
        auth: { apiKeys: [CLIENT_KEY], bogusAuth: SENTINEL_VALUE },
      }),
      path: "auth.bogusAuth",
      accepted: "apiKeys",
    },
    {
      label: "secrets indexer entry",
      config: baseConfig(),
      secrets: baseSecrets({
        redisUrl: REDIS_URL,
        indexers: [{ name: "alpha", apiKey: UPSTREAM_KEY, bogusSecretEntry: SENTINEL_VALUE }],
      }),
      path: "indexers.0.bogusSecretEntry",
      accepted: "name, apiKey, username, password",
    },
  ];

  for (const testCase of cases) {
    withFixture(
      {
        config: testCase.config,
        secrets: testCase.secrets ?? baseSecrets({ redisUrl: REDIS_URL }),
      },
      (env) => {
        const error = expectConfigError(
          () => loadRuntimeConfig(env),
          [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY, REDIS_URL, "redis-secret", SENTINEL_VALUE],
        );
        expect(error.message).toContain(`${testCase.path}: unrecognized key`);
        expect(error.message).toContain(`accepted keys: ${testCase.accepted}`);
      },
    );
  }
});

test("legacy indexer-level api/nzb quota keys get a targeted migration hint", () => {
  const cases = [
    { name: "miatrix", key: "api", value: { limit: 1000, reset: "daily", resetTime: "00:00" } },
    { name: "ninjacentral", key: "nzb", value: { limit: 500 } },
  ];
  for (const testCase of cases) {
    withFixture(
      {
        config: baseConfig({
          indexers: [
            {
              name: testCase.name,
              url: "https://nzb.example.net",
              [testCase.key]: testCase.value,
            },
          ],
        }),
        secrets: baseSecrets({ redisUrl: REDIS_URL }),
      },
      (env) => {
        const error = expectConfigError(
          () => loadRuntimeConfig(env),
          [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY, REDIS_URL],
        );
        expect(error.message).toContain(
          `indexers[${testCase.name}]: 'api'/'nzb' must be nested under 'quotas' (e.g. quotas: { api: { limit: 1000, reset: daily, ... } })`,
        );
      },
    );
  }
});

test("legacy aggregator-level api/nzb quota keys get a targeted migration hint", () => {
  const aggregators = [
    { api: { limit: 1000 } },
    { nzb: { limit: 500 } },
    { api: { limit: 1000 }, nzb: { limit: 500 } },
  ];
  for (const aggregator of aggregators) {
    withFixture(
      { config: baseConfig({ aggregator }), secrets: baseSecrets({ redisUrl: REDIS_URL }) },
      (env) => {
        const error = expectConfigError(
          () => loadRuntimeConfig(env),
          [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY, REDIS_URL],
        );
        expect(error.message).toContain("aggregator: quota defaults belong under 'quotaDefaults'");
      },
    );
  }
});

test("limit: unlimited and limit: null are rejected with the api: unlimited hint", () => {
  for (const limit of ["unlimited", null]) {
    withFixture(
      {
        config: baseConfig({
          indexers: [
            {
              name: "alpha",
              url: "https://alpha.example",
              quotas: { api: { limit, reset: "daily", resetTime: "00:00" } },
            },
          ],
        }),
        secrets: baseSecrets({ redisUrl: REDIS_URL }),
      },
      (env) => {
        const error = expectConfigError(
          () => loadRuntimeConfig(env),
          [CLIENT_KEY, GRAB_SECRET, UPSTREAM_KEY, REDIS_URL],
        );
        expect(error.message).toContain(
          `use \`api: unlimited\` or \`nzb: unlimited\` instead of \`limit: ${JSON.stringify(limit)}\``,
        );
      },
    );
  }
});

test("x- and _ prefixed keys are ignored recursively in config and secrets", () => {
  const config = withFixture(
    {
      config: {
        "x-root": { anything: true },
        _rootNote: "hello",
        server: { port: 8080, "x-server": "ignored", _note: "ignored" },
        aggregator: {
          maxResults: 500,
          "x-aggregator": [1, 2, 3],
          _note: { nested: true },
          languageInference: { enabled: true, "x-language": "ignored", _n: 1 },
          titleNormalisation: { enabled: true, "x-title": "ignored" },
          quotaDefaults: {
            "x-defaults": "ignored",
            api: { resetTime: "04:30", _unit: "ignored", "x-unit": 1 },
          },
        },
        logging: { level: "debug", "x-logging": true, _log: "ignored" },
        indexers: [
          {
            name: "alpha",
            url: "https://alpha.example",
            "x-indexer": { deep: [1, { x: 2 }] },
            _indexerNote: "ignored",
            quotas: {
              api: {
                limit: 10,
                reset: "daily",
                resetTime: "00:00",
                "x-quota": "ignored",
                _q: 1,
              },
              "x-quotas": true,
              _qn: 0,
            },
          },
        ],
      },
      secrets: {
        "x-secrets": "ignored",
        _note: "ignored",
        auth: { apiKeys: [CLIENT_KEY], "x-auth": "ignored", _a: 1 },
        grabSecret: GRAB_SECRET,
        redisUrl: REDIS_URL,
        indexers: [{ name: "alpha", apiKey: UPSTREAM_KEY, "x-entry": "ignored", _e: 1 }],
      },
    },
    (env) => loadRuntimeConfig(env),
  );
  expect(config.server.port).toBe(8080);
  expect(config.aggregator.maxResults).toBe(500);
  expect(config.aggregator.languageInference).toEqual({ enabled: true, minConfidence: "high" });
  expect(config.aggregator.titleNormalisation).toEqual({ enabled: true });
  expect(config.logLevel).toBe("debug");
  expect(config.indexers[0].quotas?.api).toEqual({
    limit: 10,
    reset: "daily",
    resetTime: "00:00",
    timezone: "UTC",
  });
  expect(config.auth.apiKeys).toEqual([CLIENT_KEY]);
  expect(config.grabSecret).toBe(GRAB_SECRET);
  expect(config.redisUrl).toBe(REDIS_URL);
});
