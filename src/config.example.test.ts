import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CATS, DEFAULT_UPSTREAM_USER_AGENT, loadRuntimeConfig } from "./config";

const REPO_ROOT = join(import.meta.dir, "..");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

test("config.example.yaml and secrets.example.yaml load through the config loader with placeholder values", () => {
  const warnings: Array<{ msg: string }> = [];
  const config = loadRuntimeConfig(
    {
      CONFIG_PATH: join(REPO_ROOT, "config.example.yaml"),
      SECRETS_PATH: join(REPO_ROOT, "secrets.example.yaml"),
    },
    {
      warn(msg) {
        warnings.push({ msg });
      },
    },
  );

  expect(config.server.name).toBe("aiostreams-nzb-aggregator");
  expect(config.server.port).toBe(8080);
  expect(config.server.publicBaseUrl).toBe("https://nzb.example.com");
  expect(warnings).toHaveLength(0);
  expect(config.aggregator.maxResults).toBe(1000);
  expect(config.aggregator.maxUpstreamPages).toBe(2);
  expect(config.aggregator.pagingBudgetMs).toBe(2500);
  expect(config.aggregator.quotaStoreTimeoutMs).toBe(500);
  expect(config.aggregator.searchTimeoutMs).toBe(10000);
  expect(config.aggregator.grabLinkTtlHours).toBe(24);
  expect(config.aggregator.upstreamUserAgent).toBe(DEFAULT_UPSTREAM_USER_AGENT);
  expect(config.aggregator.defaultCats).toBe(DEFAULT_CATS);
  // Example config includes a global proxy placeholder with credentials.
  expect(config.aggregator.proxyUrl).toBeUndefined();
  expect(config.aggregator.dedupAcrossIndexers).toBe(false);
  expect(config.aggregator.languageInference).toEqual({ enabled: false, minConfidence: "high" });
  expect(config.aggregator.titleNormalisation).toEqual({ enabled: false });
  expect(config.logLevel).toBe("info");
  expect(config.logTitles).toBe(false);

  expect(config.auth.apiKeys).toHaveLength(2);
  expect(config.auth.apiKeys.every((key) => key.trim().length > 0)).toBe(true);
  expect(config.grabSecret.length).toBeGreaterThanOrEqual(32);

  expect(config.indexers).toHaveLength(2);
  const [miatrix, althub] = config.indexers;
  expect(miatrix).toMatchObject({
    name: "miatrix-example",
    url: "https://nzb.example.net",
    apiPath: "/api",
    enabled: true,
    timeoutMs: 10000,
    userAgent: DEFAULT_UPSTREAM_USER_AGENT,
    priority: 10,
    catMode: "passthrough",
    proxyUrl: undefined,
    grabHosts: [],
    maxUpstreamLimit: 1000,
  });
  expect(miatrix.apiKey).toBe("replace-with-miatrix-example-upstream-api-key");
  expect(althub).toMatchObject({
    name: "althub-example",
    url: "https://api.althub.example.com",
    apiPath: "/api",
    enabled: true,
    timeoutMs: 15000,
    priority: 20,
    catMode: "passthrough",
    catMap: { "2000": "2040", "5000": "5030" },
    grabHosts: [],
    maxUpstreamLimit: 1000,
  });
  expect(althub.proxyUrl).toContain("proxy.example.com:8080");
  expect(althub.userAgent).toContain("Mozilla/5.0");
  expect(althub.apiKey).toBe("replace-with-althub-example-upstream-api-key");
});

test("config.example.yaml parses as a Kubernetes ConfigMap-compatible document", () => {
  const raw = readFileSync(join(REPO_ROOT, "config.example.yaml"), "utf8");
  const parsed = Bun.YAML.parse(raw);
  expect(isPlainObject(parsed)).toBe(true);
  expect(Object.keys(parsed as Record<string, unknown>).sort()).toEqual([
    "aggregator",
    "indexers",
    "logging",
    "server",
  ]);

  const configmap = Bun.YAML.parse(
    readFileSync(join(REPO_ROOT, "deploy/kubernetes/configmap.yaml"), "utf8"),
  );
  expect(isPlainObject(configmap)).toBe(true);
  const configmapDoc = configmap as Record<string, unknown>;
  expect(configmapDoc.apiVersion).toBe("v1");
  expect(configmapDoc.kind).toBe("ConfigMap");
  expect(isPlainObject(configmapDoc.data)).toBe(true);
  const embedded = (configmapDoc.data as Record<string, unknown>)["config.yaml"];
  expect(typeof embedded).toBe("string");
  const embeddedParsed = Bun.YAML.parse(embedded as string);
  expect(isPlainObject(embeddedParsed)).toBe(true);
  expect(Object.keys(embeddedParsed as Record<string, unknown>).sort()).toEqual([
    "aggregator",
    "indexers",
    "server",
  ]);
});

test("deploy/kubernetes manifests parse as YAML and deployment has required security, mounts, and probes", () => {
  const k8sDir = join(REPO_ROOT, "deploy/kubernetes");
  const files = readdirSync(k8sDir).filter(
    (name) => name.endsWith(".yaml") || name.endsWith(".yml"),
  );
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    const text = readFileSync(join(k8sDir, file), "utf8");
    expect(() => Bun.YAML.parse(text)).not.toThrow();
  }

  const deploymentRaw = readFileSync(join(k8sDir, "deployment.yaml"), "utf8");
  expect(deploymentRaw).toContain("readOnlyRootFilesystem: true");
  const deployment = Bun.YAML.parse(deploymentRaw);
  expect(isPlainObject(deployment)).toBe(true);
  const deploymentDoc = deployment as Record<string, unknown>;
  expect(deploymentDoc.kind).toBe("Deployment");

  const spec = deploymentDoc.spec as Record<string, unknown> | undefined;
  const template = spec?.template as Record<string, unknown> | undefined;
  const podSpec = template?.spec as Record<string, unknown> | undefined;
  const podSecurityContext = podSpec?.securityContext as Record<string, unknown> | undefined;
  expect(podSecurityContext?.runAsNonRoot).toBe(true);
  expect(podSecurityContext?.runAsUser).toBe(1000);

  const containers = podSpec?.containers as Array<Record<string, unknown>> | undefined;
  expect(containers?.length).toBeGreaterThan(0);
  const container = containers?.[0];
  const securityContext = container?.securityContext as Record<string, unknown> | undefined;
  expect(securityContext?.readOnlyRootFilesystem).toBe(true);
  expect(securityContext?.runAsNonRoot).toBe(true);
  expect(securityContext?.runAsUser).toBe(1000);

  const mounts = container?.volumeMounts as Array<Record<string, unknown>> | undefined;
  const configMount = mounts?.find((mount) => mount.mountPath === "/config");
  const secretsMount = mounts?.find((mount) => mount.mountPath === "/secrets");
  expect(configMount?.readOnly).toBe(true);
  expect(secretsMount?.readOnly).toBe(true);

  const env = container?.env as Array<Record<string, unknown>> | undefined;
  expect(env?.find((entry) => entry.name === "CONFIG_PATH")?.value).toBe("/config/config.yaml");
  expect(env?.find((entry) => entry.name === "SECRETS_PATH")?.value).toBe("/secrets/secrets.yaml");
  expect(env?.find((entry) => entry.name === "PORT")?.value).toBe("8080");

  const liveness = container?.livenessProbe as Record<string, unknown> | undefined;
  const readiness = container?.readinessProbe as Record<string, unknown> | undefined;
  expect((liveness?.httpGet as Record<string, unknown> | undefined)?.path).toBe("/healthz");
  expect((readiness?.httpGet as Record<string, unknown> | undefined)?.path).toBe("/readyz");

  const ports = container?.ports as Array<Record<string, unknown>> | undefined;
  expect(ports?.some((port) => port.containerPort === 8080)).toBe(true);
});
