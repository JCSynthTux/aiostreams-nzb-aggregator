import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CATS,
  EASYNEWS_BASE_URL,
  loadRuntimeConfig,
  type ResolvedIndexer,
  type RuntimeConfig,
} from "./config";
import { createGrabService } from "./grab";
import { createLogger, type WritableSink } from "./logger";
import {
  type AggregatorMetrics,
  createAggregatorMetrics,
  createRegistry,
  type MetricsRegistry,
} from "./metrics";
import { type MappedItem, xmlEscape } from "./newznab";
import {
  capsMaxResultsForProviders,
  type ProviderGrabRequest,
  type ProviderGrabResult,
  type ProviderRuntimeDeps,
  type ProviderSearchContext,
  type ProviderSearchRequest,
  type ProviderSearchResult,
  resolveProviders,
  type UpstreamProvider,
} from "./provider";
import { createQuotaManager, type QuotaTarget } from "./quota";
import { createMemoryQuotaStore } from "./quota-store";
import { createSearchService, type SearchParams } from "./search";
import { createRuntimeDeps } from "./server";
import { createUpstreamClient } from "./upstream-client";

const CLIENT_KEY = "client-key";
const GRAB_SECRET = "grab-secret-that-is-at-least-32-characters-long";
const UPSTREAM_KEY = "upstream-alpha-key";

function makeIndexer(url: string, overrides: Partial<ResolvedIndexer> = {}): ResolvedIndexer {
  return {
    name: "alpha",
    url,
    apiPath: "/api",
    enabled: true,
    timeoutMs: 1000,
    userAgent: "TestAgent/1.0",
    proxyUrl: undefined,
    priority: 100,
    catMode: "passthrough",
    catMap: undefined,
    grabHosts: [],
    maxUpstreamLimit: 100,
    apiKey: UPSTREAM_KEY,
    ...overrides,
  };
}

function makeConfig(
  indexers: ResolvedIndexer[],
  aggregatorOverrides: Partial<RuntimeConfig["aggregator"]> = {},
): RuntimeConfig {
  return {
    server: { port: 8080, publicBaseUrl: "https://agg.example.com", name: "Test Aggregator" },
    aggregator: {
      searchTimeoutMs: 1000,
      maxResults: 1000,
      maxUpstreamPages: 2,
      pagingBudgetMs: 2500,
      grabLinkTtlHours: 24,
      upstreamUserAgent: "GlobalAgent/1.0",
      defaultCats: DEFAULT_CATS,
      dedupAcrossIndexers: false,
      languageInference: { enabled: false, minConfidence: "high" },
      titleNormalisation: { enabled: false },
      ...aggregatorOverrides,
    },
    indexers,
    auth: { apiKeys: [CLIENT_KEY] },
    grabSecret: GRAB_SECRET,
    logLevel: "info",
    logTitles: false,
  };
}

function makeItem(
  sourceIndexerName: string,
  title: string,
  overrides: Partial<MappedItem> = {},
): MappedItem {
  return {
    title,
    guid: `${sourceIndexerName}-${title}`,
    enclosureUrl: `https://agg.example.com/api?t=get&guid=${sourceIndexerName}&id=1&apikey=${CLIENT_KEY}`,
    enclosureType: "application/x-nzb",
    attrs: [{ name: "sourceIndexerName", value: sourceIndexerName }],
    sourceIndexerName,
    indexerPriority: 100,
    upstreamGuid: `${sourceIndexerName}-${title}`,
    upstreamUrl: `https://${sourceIndexerName}.example/nzb/${encodeURIComponent(title)}`,
    ...overrides,
  };
}

function rssFeed(title: string, baseUrl: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><title>Upstream</title><item><title>${xmlEscape(title)}</title><guid isPermaLink="false">${xmlEscape(title)}</guid><size>1000</size><enclosure url="${xmlEscape(`${baseUrl}/nzb/1`)}" length="1000" type="application/x-nzb"/></item></channel></rss>`;
}

function startServer(handler: (req: Request) => Response | Promise<Response>): {
  server: { stop(closeActiveConnections?: boolean): void };
  origin: string;
  requests: string[];
} {
  const requests: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      requests.push(req.url);
      return handler(req);
    },
  });
  return {
    server,
    origin: `http://127.0.0.1:${server.port}`,
    requests,
  };
}

type FakeSearchHandler = (
  request: ProviderSearchRequest,
  ctx: ProviderSearchContext,
  indexer: ResolvedIndexer,
) => ProviderSearchResult | Promise<ProviderSearchResult>;

interface FakeProviderOptions {
  supportsCategories?: boolean;
  depth?: number | ((maxUpstreamPages: number) => number);
  search?: FakeSearchHandler;
}

class FakeProvider implements UpstreamProvider {
  readonly indexer: ResolvedIndexer;
  readonly supportsCategories: boolean;
  readonly usesNewznabQueryParameters = false;
  readonly searchRequests: ProviderSearchRequest[] = [];
  readonly grabRequests: ProviderGrabRequest[] = [];
  private readonly options: FakeProviderOptions;

  constructor(indexer: ResolvedIndexer, options: FakeProviderOptions = {}) {
    this.indexer = indexer;
    this.supportsCategories = options.supportsCategories ?? false;
    this.options = options;
  }

  achievableDepth(maxUpstreamPages: number): number {
    const depth = this.options.depth ?? 0;
    return typeof depth === "function" ? depth(maxUpstreamPages) : depth;
  }

  async search(
    request: ProviderSearchRequest,
    ctx: ProviderSearchContext,
  ): Promise<ProviderSearchResult> {
    this.searchRequests.push(request);
    if (this.options.search !== undefined) {
      return await this.options.search(request, ctx, this.indexer);
    }
    return { items: [], status: "success", fetchedPages: 1 };
  }

  async grab(request: ProviderGrabRequest): Promise<ProviderGrabResult> {
    this.grabRequests.push(request);
    return { ok: false, status: 500, errorXml: '<error code="900"/>' };
  }
}

interface Harness {
  service: ReturnType<typeof createSearchService>;
  registry: MetricsRegistry;
  metrics: AggregatorMetrics;
  rawLogs: () => string;
}

function createHarness(
  config: RuntimeConfig,
  providers?: ReadonlyMap<string, UpstreamProvider> | Record<string, UpstreamProvider>,
  options: {
    quotas?: ProviderRuntimeDeps["quotas"];
    quotaTargets?: QuotaTarget[];
    now?: () => number;
  } = {},
): Harness {
  let buffer = "";
  const sink: WritableSink = {
    write(chunk: string) {
      buffer += chunk;
      return true;
    },
  };
  const logger = createLogger("debug", sink);
  const registry = createRegistry();
  const metrics = createAggregatorMetrics(registry, {
    indexers: config.indexers.map((indexer) => indexer.name),
    ...(options.quotaTargets !== undefined
      ? {
          quotas: options.quotaTargets.map((target) => ({
            indexer: target.indexer,
            unit: target.unit,
          })),
          quotaStore: true,
        }
      : {}),
  });
  const upstream = createUpstreamClient({ metrics, logger });
  const service = createSearchService({
    config,
    metrics,
    logger,
    upstream,
    quotas: options.quotas,
    now: options.now,
    providers,
  });
  return { service, registry, metrics, rawLogs: () => buffer };
}

function parseLogLines(text: string): Array<Record<string, unknown>> {
  const lines: Array<Record<string, unknown>> = [];
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        lines.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Ignore non-JSON output.
    }
  }
  return lines;
}

const SEARCH_CTX = { publicOrigin: "https://agg.example.com", callerKey: CLIENT_KEY };

function mapParams(entries: Record<string, unknown>): SearchParams {
  return entries as SearchParams;
}

test("mixed-provider fan-out dispatches each indexer through its resolved provider", async () => {
  const upstream = startServer((req) => {
    const url = new URL(req.url);
    return new Response(rssFeed("Newznab.Item", url.origin), {
      status: 200,
      headers: { "Content-Type": "application/xml" },
    });
  });
  try {
    const alpha = makeIndexer(upstream.origin, {
      name: "alpha",
      provider: "newznab",
      maxUpstreamLimit: 100,
    });
    const beta = makeIndexer(EASYNEWS_BASE_URL, {
      name: "beta",
      provider: "easynews",
      apiKey: "",
      username: "user",
      password: "pass",
      easynews: { pageSize: 100, maxPages: 2, concurrency: 1, maxConsecutiveFailures: 3 },
    });
    const fake = new FakeProvider(beta, {
      supportsCategories: false,
      depth: 150,
      search: () => ({
        items: [makeItem("beta", "Easynews.Item", { indexerPriority: 50 })],
        status: "success",
        fetchedPages: 1,
      }),
    });
    const config = makeConfig([alpha, beta]);
    const harness = createHarness(config, new Map([["beta", fake]]));
    const result = await harness.service.search(
      mapParams({
        t: "tvsearch",
        q: "show",
        season: "2",
        ep: "3",
        year: "2024",
        cat: "2000,5000",
        extended: "0",
        apikey: "caller-secret-key",
        foo: "bar",
        kind: "tv",
      }),
      SEARCH_CTX,
    );

    expect(result.outcomes.map((outcome) => outcome.indexer)).toEqual(["alpha", "beta"]);
    expect(result.outcomes.every((outcome) => outcome.status === "success")).toBe(true);
    expect(result.items.map((item) => item.title).sort()).toEqual([
      "Easynews.Item",
      "Newznab.Item",
    ]);

    expect(upstream.requests).toHaveLength(1);
    const upstreamUrl = new URL(upstream.requests[0]);
    expect(upstreamUrl.pathname).toBe("/api");
    expect(upstreamUrl.searchParams.get("t")).toBe("tvsearch");
    expect(upstreamUrl.searchParams.get("q")).toBe("show");
    expect(upstreamUrl.searchParams.get("season")).toBe("2");
    expect(upstreamUrl.searchParams.get("ep")).toBe("3");
    expect(upstreamUrl.searchParams.get("year")).toBe("2024");
    expect(upstreamUrl.searchParams.get("cat")).toBe("2000,5000");
    expect(upstreamUrl.searchParams.get("extended")).toBe("1");
    expect(upstreamUrl.searchParams.get("apikey")).toBe(UPSTREAM_KEY);
    expect(upstreamUrl.searchParams.get("apikey")).not.toBe("caller-secret-key");
    expect(upstreamUrl.searchParams.has("foo")).toBe(false);

    expect(fake.searchRequests).toHaveLength(1);
    const request = fake.searchRequests[0];
    expect(request.searchType).toBe("tvsearch");
    expect(request.terms).toEqual({ q: "show", season: "2", ep: "3", year: "2024" });
    expect(request.kind).toBe("tv");
    expect(request.limit).toBe(100);
    expect(request.offset).toBe(0);
    expect(request.upstreamLimit).toBe(100);
    expect(Object.hasOwn(request, "cat")).toBe(false);
    const serialized = JSON.stringify(request);
    expect(serialized).not.toContain("caller-secret-key");
    expect(serialized).not.toContain("extended");
    expect(serialized).not.toContain("apikey");
  } finally {
    upstream.server.stop(true);
  }
});

test("a provider without category support never receives a cat parameter", async () => {
  const beta = makeIndexer(EASYNEWS_BASE_URL, {
    name: "beta",
    provider: "easynews",
    apiKey: "",
    catMode: "passthrough",
    catMap: { "2000": "2040" },
  });
  const fake = new FakeProvider(beta, { supportsCategories: false });
  const config = makeConfig([beta]);
  const harness = createHarness(config, new Map([["beta", fake]]));

  await harness.service.search(mapParams({ t: "movie", q: "matrix", cat: "2000" }), SEARCH_CTX);
  await harness.service.search(mapParams({ t: "movie", q: "matrix" }), SEARCH_CTX);

  expect(fake.searchRequests).toHaveLength(2);
  for (const request of fake.searchRequests) {
    expect(Object.hasOwn(request, "cat")).toBe(false);
    expect(request.cat).toBeUndefined();
    expect(JSON.stringify(request)).not.toContain("2040");
    expect(JSON.stringify(request)).not.toContain(DEFAULT_CATS);
  }
});

test("a provider that supports categories receives the client cat", async () => {
  const beta = makeIndexer("https://beta.example", { name: "beta" });
  const fake = new FakeProvider(beta, { supportsCategories: true });
  const config = makeConfig([beta]);
  const harness = createHarness(config, new Map([["beta", fake]]));

  await harness.service.search(mapParams({ t: "movie", q: "matrix", cat: "2000" }), SEARCH_CTX);

  expect(fake.searchRequests[0].cat).toBe("2000");
});

test("rejected provider download references drop the item and log one aggregated warning", async () => {
  const beta = makeIndexer(EASYNEWS_BASE_URL, {
    name: "beta",
    provider: "easynews",
    apiKey: "",
  });
  const fake = new FakeProvider(beta, {
    supportsCategories: false,
    search: () => ({
      items: [makeItem("beta", "Kept.Item")],
      status: "success",
      fetchedPages: 1,
      rejectedReferences: { count: 2, firstHost: "ref.example" },
    }),
  });
  const config = makeConfig([beta]);
  const harness = createHarness(config, new Map([["beta", fake]]));

  const result = await harness.service.search(mapParams({ t: "search", q: "x" }), SEARCH_CTX);

  expect(result.items.map((item) => item.title)).toEqual(["Kept.Item"]);
  expect(result.outcomes).toEqual([
    {
      indexer: "beta",
      status: "success",
      items: 1,
      fetchedPages: 1,
    },
  ]);
  const dropLines = parseLogLines(harness.rawLogs()).filter(
    (line) => line.msg === "upstream search items dropped",
  );
  expect(dropLines).toHaveLength(1);
  expect(dropLines[0]).toMatchObject({
    indexer: "beta",
    droppedItems: 2,
    firstEnclosureHost: "ref.example",
  });
  expect(dropLines[0].reason).toBeUndefined();
  expect(
    harness.registry.get("aggregator_indexer_errors_total", ["beta", "invalid_response"]),
  ).toBe(0);
});

test("caps depth sums enabled provider achievable depths and excludes disabled indexers", () => {
  const alpha = makeIndexer("https://alpha.example", {
    name: "alpha",
    maxUpstreamLimit: 100,
  });
  const beta = makeIndexer(EASYNEWS_BASE_URL, { name: "beta", provider: "easynews" });
  const gamma = makeIndexer("https://gamma.example", { name: "gamma", maxUpstreamLimit: 100 });
  const disabled = makeIndexer("https://delta.example", {
    name: "delta",
    maxUpstreamLimit: 100,
    enabled: false,
  });
  const disabledFake = makeIndexer(EASYNEWS_BASE_URL, {
    name: "disabled-fake",
    provider: "easynews",
    enabled: false,
  });
  const config = makeConfig([alpha, beta, gamma, disabled, disabledFake], {
    maxResults: 1000,
    maxUpstreamPages: 2,
  });
  const providers = new Map<string, UpstreamProvider>([
    ["alpha", new FakeProvider(alpha, { supportsCategories: true, depth: 200 })],
    ["beta", new FakeProvider(beta, { supportsCategories: false, depth: 250 })],
    ["gamma", new FakeProvider(gamma, { supportsCategories: false, depth: 50 })],
    ["delta", new FakeProvider(disabled, { supportsCategories: false, depth: 999 })],
    ["disabled-fake", new FakeProvider(disabledFake, { supportsCategories: false, depth: 999 })],
  ]);

  expect(capsMaxResultsForProviders(config, providers)).toBe(500);
  expect(
    capsMaxResultsForProviders(
      makeConfig([alpha, beta, gamma, disabled, disabledFake], {
        maxResults: 300,
        maxUpstreamPages: 2,
      }),
      providers,
    ),
  ).toBe(300);
});

test("a provider reserving a quota unit per upstream request is counted per request", async () => {
  const beta = makeIndexer(EASYNEWS_BASE_URL, {
    name: "beta",
    provider: "easynews",
    apiKey: "",
  });
  const quota = { limit: 5, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
  const targets: QuotaTarget[] = [{ indexer: "beta", unit: "api", quota }];
  const logger = createLogger("debug", { write: () => true });
  const registry = createRegistry();
  const metrics = createAggregatorMetrics(registry, {
    indexers: ["beta"],
    quotas: [{ indexer: "beta", unit: "api" }],
    quotaStore: true,
  });
  const store = createMemoryQuotaStore();
  const quotas = createQuotaManager({ store, metrics, logger, targets });

  const fake = new FakeProvider(beta, {
    supportsCategories: false,
    search: async () => {
      const first = await quotas.reserve("beta", "api");
      const second = await quotas.reserve("beta", "api");
      expect(first?.allowed).toBe(true);
      expect(second?.allowed).toBe(true);
      return { items: [], status: "success", fetchedPages: 1 };
    },
  });
  const config = makeConfig([beta]);
  const upstream = createUpstreamClient({ metrics, logger });
  const service = createSearchService({
    config,
    metrics,
    logger,
    upstream,
    quotas,
    providers: new Map([["beta", fake]]),
  });

  const result = await service.search(mapParams({ t: "search", q: "x" }), SEARCH_CTX);
  expect(result.outcomes[0]).toMatchObject({ indexer: "beta", status: "success" });
  const status = await quotas.getStatus("beta", "api");
  expect(status?.used).toBe(2);
  expect(registry.get("aggregator_indexer_quota_used", ["beta", "api"])).toBe(2);
});

test("resolveProviders uses newznab by default and resolves provider overrides per indexer", () => {
  const alpha = makeIndexer("https://alpha.example", { name: "alpha" });
  const beta = makeIndexer(EASYNEWS_BASE_URL, { name: "beta", provider: "easynews" });
  const config = makeConfig([alpha, beta]);
  const logger = createLogger("error", { write: () => true });
  const registry = createRegistry();
  const metrics = createAggregatorMetrics(registry, { indexers: ["alpha", "beta"] });
  const upstream = createUpstreamClient({ metrics, logger });
  const deps: ProviderRuntimeDeps = { config, metrics, logger, upstream };
  const fake = new FakeProvider(beta);
  const providers = resolveProviders(deps, new Map([["beta", fake]]));

  const alphaProvider = providers.get("alpha");
  expect(alphaProvider).toBeDefined();
  expect(alphaProvider?.supportsCategories).toBe(true);
  expect(alphaProvider?.usesNewznabQueryParameters).toBe(true);
  expect(alphaProvider?.achievableDepth(2)).toBe(200);
  expect(providers.get("beta")).toBe(fake);
});

test("provider easynews resolves to the EasyNews provider", () => {
  const beta = makeIndexer(EASYNEWS_BASE_URL, {
    name: "easynews",
    provider: "easynews",
    apiKey: "",
    username: "secret-user",
    password: "secret-pass",
    easynews: { pageSize: 100, maxPages: 3, concurrency: 1, maxConsecutiveFailures: 3 },
  });
  const config = makeConfig([beta]);
  const logger = createLogger("error", { write: () => true });
  const registry = createRegistry();
  const metrics = createAggregatorMetrics(registry, { indexers: ["easynews"] });
  const upstream = createUpstreamClient({ metrics, logger });

  const providers = resolveProviders({ config, metrics, logger, upstream });
  const provider = providers.get("easynews");
  expect(provider).toBeDefined();
  expect(provider?.supportsCategories).toBe(false);
  expect(provider?.usesNewznabQueryParameters).toBe(false);
  expect(provider?.achievableDepth(2)).toBe(200);
});

test("newznab provider grab is a thin wrapper over the existing grab handler", async () => {
  const upstream = startServer(
    () =>
      new Response("NZB-DATA", {
        status: 200,
        headers: { "Content-Type": "application/nzb" },
      }),
  );
  try {
    const alpha = makeIndexer(upstream.origin, { name: "alpha" });
    const config = makeConfig([alpha]);
    const logger = createLogger("error", { write: () => true });
    const registry = createRegistry();
    const metrics = createAggregatorMetrics(registry, { indexers: ["alpha"] });
    const client = createUpstreamClient({ metrics, logger });
    const providers = resolveProviders({ config, metrics, logger, upstream: client });
    const provider = providers.get("alpha");
    expect(provider).toBeDefined();
    if (provider === undefined) {
      return;
    }
    const grabService = createGrabService({ config, metrics, logger, upstream: client });
    const token = grabService.signTarget({
      indexer: alpha,
      url: `${upstream.origin}/nzb/1`,
    });
    const result = await provider.grab({ token });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.headers["Content-Type"]).toBe("application/x-nzb");
      const body = await new Response(result.body).text();
      expect(body).toBe("NZB-DATA");
    }
  } finally {
    upstream.server.stop(true);
  }
});

test("createRuntimeDeps resolves an EasyNews provider from configuration", () => {
  const dir = mkdtempSync(join(tmpdir(), "nzb-provider-test-"));
  const configPath = join(dir, "config.yaml");
  const secretsPath = join(dir, "secrets.yaml");
  try {
    writeFileSync(
      configPath,
      Bun.YAML.stringify({
        indexers: [{ name: "easynews", url: EASYNEWS_BASE_URL, provider: "easynews" }],
      }),
    );
    writeFileSync(
      secretsPath,
      Bun.YAML.stringify({
        auth: { apiKeys: [CLIENT_KEY] },
        grabSecret: GRAB_SECRET,
        indexers: [{ name: "easynews", username: "user", password: "pass" }],
      }),
    );
    const config = loadRuntimeConfig({ CONFIG_PATH: configPath, SECRETS_PATH: secretsPath });
    const logger = createLogger("error", { write: () => true });
    const deps = createRuntimeDeps(config, logger);
    const provider = deps.providers?.get("easynews");
    expect(provider).toBeDefined();
    expect(provider?.supportsCategories).toBe(false);
    expect(provider?.usesNewznabQueryParameters).toBe(false);
    expect(provider?.achievableDepth(2)).toBe(2000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
