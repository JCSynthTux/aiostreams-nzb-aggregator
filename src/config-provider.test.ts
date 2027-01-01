import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, EASYNEWS_BASE_URL, loadRuntimeConfig } from "./config";

const CLIENT_KEY = "client-key-super-secret-1";
const GRAB_SECRET = "grab-secret-that-is-at-least-32-characters-long";
const NEWZNAB_API_KEY = "newznab-upstream-api-key";
const EASYNEWS_USERNAME = "easynews-username-secret";
const EASYNEWS_PASSWORD = "easynews-password-secret";
const FORBIDDEN_SECRETS = [
  CLIENT_KEY,
  GRAB_SECRET,
  NEWZNAB_API_KEY,
  EASYNEWS_USERNAME,
  EASYNEWS_PASSWORD,
];

const EASYNEWS_DEFAULTS = {
  pageSize: 1000,
  maxPages: 3,
  concurrency: 1,
  maxConsecutiveFailures: 3,
};

interface FixtureOptions {
  config: unknown;
  secrets: unknown;
}

function withFixture<T>(options: FixtureOptions, run: (env: Record<string, string>) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "nzb-config-provider-test-"));
  const configPath = join(dir, "config.yaml");
  const secretsPath = join(dir, "secrets.yaml");
  try {
    writeFileSync(configPath, Bun.YAML.stringify(options.config));
    writeFileSync(secretsPath, Bun.YAML.stringify(options.secrets));
    return run({ CONFIG_PATH: configPath, SECRETS_PATH: secretsPath });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function secretsWith(indexers: unknown[], overrides: Record<string, unknown> = {}) {
  return {
    auth: { apiKeys: [CLIENT_KEY] },
    grabSecret: GRAB_SECRET,
    indexers,
    ...overrides,
  };
}

function newznabConfig(overrides: Record<string, unknown> = {}) {
  return { indexers: [{ name: "alpha", url: "https://alpha.example", ...overrides }] };
}

function newznabSecrets() {
  return secretsWith([{ name: "alpha", apiKey: NEWZNAB_API_KEY }]);
}

function easynewsConfig(overrides: Record<string, unknown> = {}) {
  return {
    indexers: [{ name: "easynews", url: EASYNEWS_BASE_URL, provider: "easynews", ...overrides }],
  };
}

function easynewsSecrets() {
  return secretsWith([
    { name: "easynews", username: EASYNEWS_USERNAME, password: EASYNEWS_PASSWORD },
  ]);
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

test("provider defaults to newznab and accepts explicit newznab and easynews", () => {
  const byDefault = withFixture({ config: newznabConfig(), secrets: newznabSecrets() }, (env) =>
    loadRuntimeConfig(env),
  );
  expect(byDefault.indexers[0].provider).toBe("newznab");
  expect(byDefault.indexers[0].easynews).toBeUndefined();
  expect(byDefault.indexers[0].username).toBeUndefined();
  expect(byDefault.indexers[0].password).toBeUndefined();

  const explicitNewznab = withFixture(
    { config: newznabConfig({ provider: "newznab" }), secrets: newznabSecrets() },
    (env) => loadRuntimeConfig(env),
  );
  expect(explicitNewznab.indexers[0].provider).toBe("newznab");

  const easynews = withFixture({ config: easynewsConfig(), secrets: easynewsSecrets() }, (env) =>
    loadRuntimeConfig(env),
  );
  expect(easynews.indexers[0].provider).toBe("easynews");
  expect(easynews.indexers[0].url).toBe(EASYNEWS_BASE_URL);
});

test("invalid provider values fail startup naming the field and accepted values", () => {
  for (const bad of ["easy", "EasyNews", "newznab ", 1, null, true]) {
    withFixture({ config: newznabConfig({ provider: bad }), secrets: newznabSecrets() }, (env) => {
      const error = expectConfigError(() => loadRuntimeConfig(env), FORBIDDEN_SECRETS);
      expect(error.message).toContain("indexers.0.provider");
      expect(error.message).toContain("newznab");
      expect(error.message).toContain("easynews");
    });
  }
});

test("easynews indexers reject keys that only newznab uses", () => {
  const easynewsAccepted =
    "name, url, provider, enabled, timeoutMs, userAgent, proxyUrl, priority, easynews, quotas";
  const cases: Array<{ key: string; value: unknown }> = [
    { key: "apiPath", value: "/api" },
    { key: "apiPath", value: "/custom" },
    { key: "catMode", value: "passthrough" },
    { key: "catMode", value: "strip" },
    { key: "catMap", value: { "2000": "2040" } },
    { key: "grabHosts", value: [] },
    { key: "grabHosts", value: ["cdn.example"] },
    { key: "maxUpstreamLimit", value: 1000 },
    { key: "maxUpstreamLimit", value: 100 },
  ];
  for (const testCase of cases) {
    withFixture(
      {
        config: easynewsConfig({ [testCase.key]: testCase.value }),
        secrets: easynewsSecrets(),
      },
      (env) => {
        const error = expectConfigError(() => loadRuntimeConfig(env), FORBIDDEN_SECRETS);
        expect(error.message).toContain(`indexers.0.${testCase.key}: unrecognized key`);
        expect(error.message).toContain(`accepted keys: ${easynewsAccepted}`);
        expect(error.message).toContain("easynews");
      },
    );
  }
});

test("easynews settings object is rejected on a newznab indexer", () => {
  const newznabAccepted =
    "name, url, provider, apiPath, enabled, timeoutMs, userAgent, proxyUrl, priority, catMode, catMap, grabHosts, maxUpstreamLimit, quotas";
  for (const provider of [undefined, "newznab"]) {
    const indexer: Record<string, unknown> = {
      name: "alpha",
      url: "https://alpha.example",
      easynews: { pageSize: 500 },
    };
    if (provider !== undefined) {
      indexer.provider = provider;
    }
    withFixture({ config: { indexers: [indexer] }, secrets: newznabSecrets() }, (env) => {
      const error = expectConfigError(() => loadRuntimeConfig(env), FORBIDDEN_SECRETS);
      expect(error.message).toContain("indexers.0.easynews: unrecognized key");
      expect(error.message).toContain(`accepted keys: ${newznabAccepted}`);
      expect(error.message).toContain("alpha");
    });
  }
});

test("easynews settings apply defaults and accept configured values", () => {
  const defaults = withFixture({ config: easynewsConfig(), secrets: easynewsSecrets() }, (env) =>
    loadRuntimeConfig(env),
  );
  expect(defaults.indexers[0].easynews).toEqual(EASYNEWS_DEFAULTS);

  const configured = withFixture(
    {
      config: easynewsConfig({
        easynews: {
          pageSize: 500,
          maxPages: 2,
          concurrency: 2,
          maxConsecutiveFailures: 7,
        },
      }),
      secrets: easynewsSecrets(),
    },
    (env) => loadRuntimeConfig(env),
  );
  expect(configured.indexers[0].easynews).toEqual({
    pageSize: 500,
    maxPages: 2,
    concurrency: 2,
    maxConsecutiveFailures: 7,
  });

  const partial = withFixture(
    {
      config: easynewsConfig({ easynews: { pageSize: 250 } }),
      secrets: easynewsSecrets(),
    },
    (env) => loadRuntimeConfig(env),
  );
  expect(partial.indexers[0].easynews).toEqual({
    pageSize: 250,
    maxPages: 3,
    concurrency: 1,
    maxConsecutiveFailures: 3,
  });

  const boundary = withFixture(
    {
      config: easynewsConfig({
        easynews: {
          pageSize: 1,
          maxPages: 10,
          concurrency: 1,
          maxConsecutiveFailures: 10,
        },
      }),
      secrets: easynewsSecrets(),
    },
    (env) => loadRuntimeConfig(env),
  );
  expect(boundary.indexers[0].easynews).toEqual({
    pageSize: 1,
    maxPages: 10,
    concurrency: 1,
    maxConsecutiveFailures: 10,
  });
});

test("invalid easynews settings fail startup naming the field without secrets", () => {
  const invalidCases: Array<{ field: string; value: unknown }> = [
    { field: "pageSize", value: 0 },
    { field: "pageSize", value: 1001 },
    { field: "pageSize", value: 1.5 },
    { field: "pageSize", value: "500" },
    { field: "pageSize", value: null },
    { field: "maxPages", value: 0 },
    { field: "maxPages", value: 11 },
    { field: "maxPages", value: 1.5 },
    { field: "maxPages", value: "2" },
    { field: "concurrency", value: 0 },
    { field: "concurrency", value: 3 },
    { field: "concurrency", value: 1.5 },
    { field: "concurrency", value: "2" },
    { field: "maxConsecutiveFailures", value: 0 },
    { field: "maxConsecutiveFailures", value: 11 },
    { field: "maxConsecutiveFailures", value: 1.5 },
    { field: "maxConsecutiveFailures", value: "3" },
  ];
  for (const testCase of invalidCases) {
    withFixture(
      {
        config: easynewsConfig({ easynews: { [testCase.field]: testCase.value } }),
        secrets: easynewsSecrets(),
      },
      (env) => {
        const error = expectConfigError(() => loadRuntimeConfig(env), FORBIDDEN_SECRETS);
        expect(error.message).toContain(`indexers.0.easynews.${testCase.field}`);
      },
    );
  }

  withFixture(
    {
      config: easynewsConfig({
        easynews: { pageSize: 500, bogusSetting: "value-that-must-not-be-echoed" },
      }),
      secrets: easynewsSecrets(),
    },
    (env) => {
      const error = expectConfigError(
        () => loadRuntimeConfig(env),
        [...FORBIDDEN_SECRETS, "value-that-must-not-be-echoed"],
      );
      expect(error.message).toContain("indexers.0.easynews.bogusSetting: unrecognized key");
      expect(error.message).toContain(
        "accepted keys: pageSize, maxPages, concurrency, maxConsecutiveFailures",
      );
    },
  );
});

test("easynews indexer url must be exactly the easynews base url", () => {
  const accepted = withFixture({ config: easynewsConfig(), secrets: easynewsSecrets() }, (env) =>
    loadRuntimeConfig(env),
  );
  expect(accepted.indexers[0].url).toBe(EASYNEWS_BASE_URL);

  for (const badUrl of [
    "https://other.example",
    "http://members.easynews.com",
    "https://members.easynews.com/path",
    "https://members.easynews.com/",
    "https://members.easynews.com:8443",
    "https://sub.members.easynews.com",
  ]) {
    withFixture({ config: easynewsConfig({ url: badUrl }), secrets: easynewsSecrets() }, (env) => {
      const error = expectConfigError(() => loadRuntimeConfig(env), FORBIDDEN_SECRETS);
      expect(error.message).toContain("indexers.0.url");
      expect(error.message).toContain("url");
      expect(error.message).toContain(EASYNEWS_BASE_URL);
    });
  }
});

test("secrets indexer entries accept provider credential shapes and expose them", () => {
  const newznab = withFixture({ config: newznabConfig(), secrets: newznabSecrets() }, (env) =>
    loadRuntimeConfig(env),
  );
  expect(newznab.indexers[0].apiKey).toBe(NEWZNAB_API_KEY);
  expect(newznab.indexers[0].username).toBeUndefined();
  expect(newznab.indexers[0].password).toBeUndefined();

  const easynews = withFixture({ config: easynewsConfig(), secrets: easynewsSecrets() }, (env) =>
    loadRuntimeConfig(env),
  );
  expect(easynews.indexers[0].apiKey).toBe("");
  expect(easynews.indexers[0].username).toBe(EASYNEWS_USERNAME);
  expect(easynews.indexers[0].password).toBe(EASYNEWS_PASSWORD);
  expect(easynews.indexers[0].easynews).toEqual(EASYNEWS_DEFAULTS);
});

test("secrets entries combining apiKey with easynews credentials are rejected", () => {
  const mixedEntries = [
    {
      name: "alpha",
      apiKey: NEWZNAB_API_KEY,
      username: EASYNEWS_USERNAME,
      password: EASYNEWS_PASSWORD,
    },
    { name: "alpha", apiKey: NEWZNAB_API_KEY, username: EASYNEWS_USERNAME },
    { name: "alpha", apiKey: NEWZNAB_API_KEY, password: EASYNEWS_PASSWORD },
  ];
  for (const entry of mixedEntries) {
    withFixture({ config: newznabConfig(), secrets: secretsWith([entry]) }, (env) => {
      const error = expectConfigError(() => loadRuntimeConfig(env), FORBIDDEN_SECRETS);
      expect(error.message).toContain("indexers.0.");
      expect(error.message).toContain("apiKey");
      expect(error.message).toContain("alpha");
    });
  }
});

test("incomplete and unknown secrets entry shapes are rejected", () => {
  withFixture(
    {
      config: easynewsConfig(),
      secrets: secretsWith([{ name: "easynews", username: EASYNEWS_USERNAME }]),
    },
    (env) => {
      const error = expectConfigError(() => loadRuntimeConfig(env), FORBIDDEN_SECRETS);
      expect(error.message).toContain("indexers.0.password");
    },
  );
  withFixture(
    {
      config: newznabConfig(),
      secrets: secretsWith([{ name: "alpha", apiKey: NEWZNAB_API_KEY, bogusEntry: "ignored" }]),
    },
    (env) => {
      const error = expectConfigError(() => loadRuntimeConfig(env), FORBIDDEN_SECRETS);
      expect(error.message).toContain("indexers.0.bogusEntry: unrecognized key");
      expect(error.message).toContain("accepted keys: name, apiKey, username, password");
    },
  );
});

test("enabled newznab indexers must resolve a non-empty apiKey", () => {
  const secretCases = [
    secretsWith([]),
    secretsWith([{ name: "alpha", apiKey: "" }]),
    secretsWith([{ name: "alpha", apiKey: "   " }]),
  ];
  for (const secrets of secretCases) {
    withFixture({ config: newznabConfig(), secrets }, (env) => {
      const error = expectConfigError(() => loadRuntimeConfig(env), FORBIDDEN_SECRETS);
      expect(error.message).toContain("alpha");
      expect(error.message).toContain("API key");
    });
  }
});

test("enabled easynews indexers must resolve username and password", () => {
  const secretCases: Array<{ secrets: unknown; missing: string[] }> = [
    { secrets: secretsWith([]), missing: ["username", "password"] },
    {
      secrets: secretsWith([{ name: "easynews", username: EASYNEWS_USERNAME, password: "" }]),
      missing: ["password"],
    },
    {
      secrets: secretsWith([{ name: "easynews", username: "   ", password: EASYNEWS_PASSWORD }]),
      missing: ["username"],
    },
  ];
  for (const testCase of secretCases) {
    withFixture({ config: easynewsConfig(), secrets: testCase.secrets }, (env) => {
      const error = expectConfigError(() => loadRuntimeConfig(env), FORBIDDEN_SECRETS);
      expect(error.message).toContain("easynews");
      expect(error.message).toContain("EasyNews credentials");
      for (const field of testCase.missing) {
        expect(error.message).toContain(field);
      }
      expect(error.message).not.toContain("missing an API key");
    });
  }
});

test("enabled easynews indexer with an apiKey-shaped secrets entry is rejected", () => {
  withFixture(
    {
      config: easynewsConfig(),
      secrets: secretsWith([{ name: "easynews", apiKey: NEWZNAB_API_KEY }]),
    },
    (env) => {
      const error = expectConfigError(() => loadRuntimeConfig(env), FORBIDDEN_SECRETS);
      expect(error.message).toContain("easynews");
      expect(error.message).toContain("apiKey");
      expect(error.message).toContain("username");
      expect(error.message).toContain("password");
      expect(error.message).not.toContain("missing an API key");
    },
  );
});

test("newznab indexer with easynews-shaped secrets is rejected naming the unexpected keys", () => {
  withFixture(
    {
      config: newznabConfig(),
      secrets: secretsWith([
        { name: "alpha", username: EASYNEWS_USERNAME, password: EASYNEWS_PASSWORD },
      ]),
    },
    (env) => {
      const error = expectConfigError(() => loadRuntimeConfig(env), FORBIDDEN_SECRETS);
      expect(error.message).toContain("alpha");
      expect(error.message).toContain("username");
      expect(error.message).toContain("password");
      expect(error.message).toContain("apiKey");
    },
  );
});

test("disabled indexers may omit credentials", () => {
  const newznab = withFixture(
    { config: newznabConfig({ enabled: false }), secrets: secretsWith([]) },
    (env) => loadRuntimeConfig(env),
  );
  expect(newznab.indexers[0].enabled).toBe(false);
  expect(newznab.indexers[0].provider).toBe("newznab");
  expect(newznab.indexers[0].apiKey).toBe("");

  const easynews = withFixture(
    { config: easynewsConfig({ enabled: false }), secrets: secretsWith([]) },
    (env) => loadRuntimeConfig(env),
  );
  expect(easynews.indexers[0].enabled).toBe(false);
  expect(easynews.indexers[0].provider).toBe("easynews");
  expect(easynews.indexers[0].username).toBe("");
  expect(easynews.indexers[0].password).toBe("");
  expect(easynews.indexers[0].easynews).toEqual(EASYNEWS_DEFAULTS);
});
