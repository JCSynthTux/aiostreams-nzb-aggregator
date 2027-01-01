import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  DEFAULT_CATS,
  EASYNEWS_BASE_URL,
  type ResolvedIndexer,
  type RuntimeConfig,
} from "./config";
import { decodeEasynewsReference, EASYNEWS_SERVICE_ORIGIN, type EasynewsFetch } from "./easynews";
import { createGrabService, GrabTokenError } from "./grab";
import { createLogger, type WritableSink } from "./logger";
import { createAggregatorMetrics, createRegistry, type MetricsRegistry } from "./metrics";
import type { MappedItem } from "./newznab";
import type {
  ProviderRuntimeDeps,
  ProviderSearchContext,
  ProviderSearchRequest,
  UpstreamProvider,
} from "./provider";
import { createEasynewsProvider } from "./provider-easynews";
import { createQuotaManager, type QuotaTarget } from "./quota";
import { createMemoryQuotaStore } from "./quota-store";
import { createSearchService, deduplicateItems, type SearchParams } from "./search";
import { createUpstreamClient } from "./upstream-client";

const CLIENT_KEY = "client-secret-key";
const GRAB_SECRET = "grab-secret-that-is-at-least-32-characters-long";
const EASYNEWS_USERNAME = "easy-user-secret";
const EASYNEWS_PASSWORD = "easy-pass-secret";
const SEARCH_FIXTURE = JSON.parse(
  readFileSync(new URL("./fixtures/easynews-search.json", import.meta.url), "utf8"),
) as Record<string, unknown>;

function fixtureRows(): Array<Record<string, unknown>> {
  return (SEARCH_FIXTURE.data as Array<Record<string, unknown>>).map((row) => ({
    ...row,
  }));
}

function makeIndexer(overrides: Partial<ResolvedIndexer> = {}): ResolvedIndexer {
  return {
    name: "beta",
    provider: "easynews",
    url: EASYNEWS_BASE_URL,
    apiPath: "/api",
    enabled: true,
    timeoutMs: 1000,
    userAgent: "TestAgent/1.0",
    proxyUrl: undefined,
    priority: 100,
    catMode: "passthrough",
    catMap: undefined,
    grabHosts: [],
    maxUpstreamLimit: 1000,
    easynews: { pageSize: 2, maxPages: 3, concurrency: 1, maxConsecutiveFailures: 3 },
    apiKey: "",
    username: EASYNEWS_USERNAME,
    password: EASYNEWS_PASSWORD,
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
    logLevel: "debug",
    logTitles: false,
  };
}

interface CapturedRequest {
  url: URL;
  init: RequestInit;
}

type PageResult = Response | string;

function makeFetch(handler: (page: number, request: CapturedRequest) => PageResult): {
  fetch: EasynewsFetch;
  requests: CapturedRequest[];
} {
  const requests: CapturedRequest[] = [];
  const fetchImpl: EasynewsFetch = async (url, init) => {
    const captured = { url, init };
    requests.push(captured);
    const page = Number(url.searchParams.get("pno") ?? "1");
    const result = handler(page, captured);
    if (result instanceof Response) {
      return result;
    }
    return new Response(result, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  };
  return { fetch: fetchImpl, requests };
}

function makeRows(count: number, start = 0): Array<Record<string, unknown>> {
  const base = fixtureRows()[0];
  const rows: Array<Record<string, unknown>> = [];
  for (let index = 0; index < count; index += 1) {
    const serial = start + index;
    const hash = `fakehash${serial.toString(16).padStart(4, "0")}`;
    const subject = `Fake.Show.S01E02.Row${serial}.1080p.WEB-DL-GRP`;
    const filename = `Fake.Show.S01E02.Row${serial}.Placeholder.1080p.WEB-DL.H264-GROUP`;
    rows.push({
      ...base,
      "0": hash,
      "6": subject,
      "10": filename,
      hash,
      subject,
      fn: filename,
      sig: `FAKE-SIG-${serial}`,
      timestamp: 1700000000 + serial,
      ts: 1700000000 + serial,
      size: 1000000 + serial,
      rawSize: 1000000 + serial,
    });
  }
  return rows;
}

function searchDocument(options: {
  rows: Array<Record<string, unknown>>;
  results?: number;
  numPages?: number;
  page?: number;
}): string {
  const document = structuredClone(SEARCH_FIXTURE);
  document.data = options.rows;
  document.results = options.results ?? options.rows.length;
  document.numPages = options.numPages ?? 1;
  document.page = options.page ?? 1;
  document.returned = options.rows.length;
  return JSON.stringify(document);
}

interface HarnessOptions {
  indexer?: ResolvedIndexer;
  fetch: EasynewsFetch;
  aggregator?: Partial<RuntimeConfig["aggregator"]>;
  quotas?: ProviderRuntimeDeps["quotas"];
  now?: () => number;
}

function createHarness(options: HarnessOptions): {
  provider: UpstreamProvider;
  registry: MetricsRegistry;
  loggerMessages: () => Array<Record<string, unknown>>;
  deps: ProviderRuntimeDeps;
  config: RuntimeConfig;
} {
  const indexer = options.indexer ?? makeIndexer();
  let buffer = "";
  const sink: WritableSink = {
    write(chunk: string) {
      buffer += chunk;
      return true;
    },
  };
  const logger = createLogger("debug", sink);
  const registry = createRegistry();
  const metrics = createAggregatorMetrics(registry, { indexers: [indexer.name] });
  const config = makeConfig([indexer], options.aggregator ?? {});
  const upstream = createUpstreamClient({ metrics, logger });
  const now = options.now ?? (() => 0);
  const deps: ProviderRuntimeDeps = {
    config,
    metrics,
    logger,
    upstream,
    ...(options.quotas !== undefined ? { quotas: options.quotas } : {}),
    now,
  };
  const provider = createEasynewsProvider(indexer, deps, { fetch: options.fetch });
  return {
    provider,
    registry,
    deps,
    config,
    loggerMessages: () =>
      buffer
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

function makeRequest(overrides: Partial<ProviderSearchRequest> = {}): ProviderSearchRequest {
  return {
    searchType: "movie",
    terms: { q: "Placeholder" },
    offset: 0,
    limit: 2,
    upstreamLimit: 2,
    kind: "movie",
    ...overrides,
  };
}

function makeContext(overrides: Partial<ProviderSearchContext> = {}): ProviderSearchContext {
  return {
    publicOrigin: "https://agg.example.com",
    callerKey: CLIENT_KEY,
    startedAt: 0,
    pagingDeadline: 100_000,
    ...overrides,
  };
}

function simpleResponse(rows: Array<Record<string, unknown>>, results = rows.length, numPages = 1) {
  return new Response(searchDocument({ rows, results, numPages }), {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

test("provider declares its protocol flags and capabilities depth", () => {
  const indexer = makeIndexer({
    easynews: { pageSize: 50, maxPages: 3, concurrency: 1, maxConsecutiveFailures: 3 },
  });
  const { fetch } = makeFetch(() => simpleResponse(makeRows(1)));
  const { provider } = createHarness({ indexer, fetch });

  expect(provider.supportsCategories).toBe(false);
  expect(provider.usesNewznabQueryParameters).toBe(false);
  expect(provider.achievableDepth(1)).toBe(50);
  expect(provider.achievableDepth(2)).toBe(100);
  expect(provider.achievableDepth(3)).toBe(150);
  expect(provider.achievableDepth(5)).toBe(150);
});

test("paging stops at the effective page limit and reports outcome fields", async () => {
  const { fetch, requests } = makeFetch((page) =>
    simpleResponse(makeRows(2, (page - 1) * 2), 10, 5),
  );
  const indexer = makeIndexer({
    easynews: { pageSize: 2, maxPages: 5, concurrency: 1, maxConsecutiveFailures: 3 },
  });
  const { provider, registry } = createHarness({
    indexer,
    fetch,
    aggregator: { maxUpstreamPages: 2 },
  });

  const result = await provider.search(
    makeRequest({ limit: 10, upstreamLimit: 10 }),
    makeContext(),
  );

  expect(requests).toHaveLength(2);
  expect(requests.map((request) => request.url.searchParams.get("pno"))).toEqual(["1", "2"]);
  expect(result.items).toHaveLength(4);
  expect(result.fetchedPages).toBe(2);
  expect(result.upstreamTotal).toBe(10);
  expect(result.partial).toBe(true);
  expect(result.remainingUpstream).toBe(6);
  expect(result.status).toBe("success");
  expect(registry.get("aggregator_indexer_requests_total", ["beta", "success"])).toBe(2);
  expect(registry.get("aggregator_indexer_request_duration_seconds", ["beta"])).toBe(2);
});

test("paging stops when the requested result window is filled", async () => {
  const { fetch, requests } = makeFetch((page) => simpleResponse(makeRows(2, (page - 1) * 2), 10));
  const { provider } = createHarness({ fetch });

  const result = await provider.search(makeRequest({ limit: 2, upstreamLimit: 2 }), makeContext());

  expect(requests).toHaveLength(1);
  expect(result.fetchedPages).toBe(1);
  expect(result.items).toHaveLength(2);
});

test("paging stops when the service reports no further results", async () => {
  const { fetch, requests } = makeFetch(() => simpleResponse(makeRows(2, 0), 2));
  const { provider } = createHarness({ fetch });

  const result = await provider.search(
    makeRequest({ limit: 10, upstreamLimit: 10 }),
    makeContext(),
  );

  expect(requests).toHaveLength(1);
  expect(result.fetchedPages).toBe(1);
  expect(result.upstreamTotal).toBe(2);
  expect(result.partial).toBeUndefined();
  expect(result.remainingUpstream).toBe(0);
});

test("paging stops when the shared paging budget is exhausted", async () => {
  const { fetch, requests } = makeFetch(() => simpleResponse(makeRows(2, 0), 10, 5));
  const { provider } = createHarness({ fetch, now: () => 0 });

  const result = await provider.search(
    makeRequest({ limit: 10, upstreamLimit: 10 }),
    makeContext({ startedAt: 0, pagingDeadline: 0 }),
  );

  expect(requests).toHaveLength(1);
  expect(result.fetchedPages).toBe(1);
  expect(result.partial).toBe(true);
});

test("no cat or client key reaches EasyNews; the provider query uses its own vocabulary", async () => {
  const { fetch, requests } = makeFetch(() => simpleResponse(makeRows(1)));
  const indexer = makeIndexer();
  const { provider, deps, config, registry } = createHarness({ indexer, fetch });
  const service = createSearchService({
    config,
    metrics: createAggregatorMetrics(createRegistry(), { indexers: [indexer.name] }),
    logger: deps.logger,
    upstream: deps.upstream,
    providers: new Map([["beta", provider]]),
  });

  const result = await service.search(
    {
      t: "movie",
      q: "Matrix",
      cat: "2000,2040",
      extended: "1",
      apikey: "caller-secret-should-not-travel",
      foo: "bar",
      kind: "movie",
    } as SearchParams,
    { publicOrigin: "https://agg.example.com", callerKey: CLIENT_KEY },
  );

  expect(result.outcomes[0]).toMatchObject({
    indexer: "beta",
    status: "success",
    fetchedPages: 1,
  });
  expect(requests).toHaveLength(1);
  const url = requests[0].url;
  for (const forbidden of ["cat", "apikey", "extended", "foo", "t", "limit", "offset"]) {
    expect(url.searchParams.has(forbidden)).toBe(false);
  }
  expect(url.toString()).not.toContain("caller-secret-should-not-travel");
  expect(url.toString()).not.toContain("2000,2040");
  expect(requests[0].init.body ?? "").not.toContain("caller-secret-should-not-travel");
  expect(registry.get("aggregator_easynews_rows_dropped_total", ["beta"])).toBe(0);
});

test("rows map onto the normalized item type and feed deduplication", async () => {
  const mappedRow: Record<string, unknown> = {
    ...fixtureRows()[0],
    hash: "fakehash0001",
    "0": "fakehash0001",
    subject: "Shared.Release.Title.2024.1080p.WEB-DL-GRP",
    "6": "Shared.Release.Title.2024.1080p.WEB-DL-GRP",
  };
  const rows = [mappedRow];
  const { fetch } = makeFetch(() => simpleResponse(rows));
  const indexer = makeIndexer();
  const { provider, deps, config } = createHarness({ indexer, fetch });

  const result = await provider.search(makeRequest(), makeContext());
  expect(result.items).toHaveLength(1);
  const item = result.items[0];
  expect(item.title).toBe("Shared.Release.Title.2024.1080p.WEB-DL-GRP");
  expect(item.guid).toBe("fakehash0001");
  expect(item.upstreamGuid).toBe("fakehash0001");
  expect(item.pubDate).toBe(new Date((mappedRow.timestamp as number) * 1000).toISOString());
  expect(item.sizeBytes).toBeGreaterThan(0);
  expect(item.enclosureType).toBe("application/x-nzb");
  expect(item.attrs).toEqual([{ name: "sourceIndexerName", value: "beta" }]);
  expect(item.enclosureUrl.startsWith("https://agg.example.com/api?t=get&guid=")).toBe(true);
  expect(item.enclosureUrl.length).toBeLessThanOrEqual(2048);

  // The signed token carries a self-contained reference to this item.
  const token = new URL(item.enclosureUrl).searchParams.get("guid");
  expect(token).not.toBeNull();
  const grabService = createGrabService({
    config,
    metrics: createAggregatorMetrics(createRegistry(), { indexers: [indexer.name] }),
    logger: deps.logger,
    upstream: deps.upstream,
    now: () => 0,
  });
  const verified = grabService.verifyToken(token ?? "");
  expect(verified).not.toBeInstanceOf(GrabTokenError);
  if (!(verified instanceof GrabTokenError)) {
    expect(verified.url.origin).toBe(EASYNEWS_SERVICE_ORIGIN);
    const reference = verified.url.searchParams.get("ref");
    expect(reference).not.toBeNull();
    expect(decodeEasynewsReference(reference ?? "")).toEqual({
      hash: "fakehash0001",
      filename: mappedRow.fn as string,
      extension: ".mkv",
      sig: mappedRow.sig as string,
    });
  }
  expect(item.enclosureUrl).not.toContain(EASYNEWS_USERNAME);
  expect(item.enclosureUrl).not.toContain(EASYNEWS_PASSWORD);
  const payload = JSON.parse(
    Buffer.from((token ?? "").split(".")[0], "base64url").toString("utf8"),
  ) as Record<string, unknown>;
  expect(JSON.stringify(payload)).not.toContain(EASYNEWS_USERNAME);
  expect(JSON.stringify(payload)).not.toContain(EASYNEWS_PASSWORD);

  const newznabItem: MappedItem = {
    title: "Shared.Release.Title.2024.1080p.WEB-DL-GRP",
    guid: "newznab-guid",
    enclosureUrl: "https://agg.example.com/api?t=get&guid=x",
    enclosureType: "application/x-nzb",
    attrs: [{ name: "sourceIndexerName", value: "alpha" }],
    sourceIndexerName: "alpha",
    indexerPriority: 100,
    upstreamGuid: "newznab-guid",
    upstreamUrl: "https://alpha.example/nzb/1",
    sizeBytes: item.sizeBytes,
  };
  const deduped = deduplicateItems([newznabItem, item], { dedupAcrossIndexers: true });
  expect(deduped).toHaveLength(1);
});

test("unusable EasyNews rows increment the dropped-row metric and logs", async () => {
  const baseRegistry = createRegistry();
  createAggregatorMetrics(baseRegistry, { indexers: ["beta"] });
  expect(baseRegistry.get("aggregator_easynews_rows_dropped_total", ["beta"])).toBe(0);
  expect(baseRegistry.render()).toContain(
    'aggregator_easynews_rows_dropped_total{indexer="beta"} 0',
  );
  expect(baseRegistry.render()).not.toContain(
    'aggregator_easynews_rows_dropped_total{indexer="beta",',
  );

  const rows = [
    ...makeRows(2, 0),
    (() => {
      const invalid = makeRows(1, 9)[0];
      delete invalid.hash;
      delete invalid["0"];
      return invalid;
    })(),
  ];
  const { fetch } = makeFetch(() => simpleResponse(rows, 3));
  const { provider, registry, loggerMessages } = createHarness({ fetch });

  const result = await provider.search(
    makeRequest({ limit: 10, upstreamLimit: 10 }),
    makeContext(),
  );
  expect(result.status).toBe("success");
  expect(result.items).toHaveLength(2);
  expect(registry.get("aggregator_easynews_rows_dropped_total", ["beta"])).toBe(1);
  const dropLogs = loggerMessages().filter(
    (entry) => entry.msg === "upstream search items dropped",
  );
  expect(dropLogs).toHaveLength(1);
  expect(dropLogs[0]).toMatchObject({ indexer: "beta", dropped: 1 });
});

test("season and episode query forms and row matching", async () => {
  const absoluteRow = {
    ...fixtureRows()[0],
    hash: "fakehash0020",
    "0": "fakehash0020",
    subject: "Fake.Show.-.02.1080p.WEB-DL-GRP",
    "6": "Fake.Show.-.02.1080p.WEB-DL-GRP",
  };
  const rows = [...fixtureRows(), absoluteRow];
  const { fetch, requests } = makeFetch(() => simpleResponse(rows, rows.length));
  const { provider, registry } = createHarness({ fetch });

  const result = await provider.search(
    makeRequest({
      searchType: "tvsearch",
      terms: { q: "Fake Show", season: "1", ep: "2" },
      kind: "tv",
    }),
    makeContext(),
  );

  const gps = requests[0].url.searchParams.get("gps") ?? "";
  expect(requests[0].url.searchParams.has("fil")).toBe(false);
  expect(gps).toContain("S01E02");
  expect(gps).toContain("1x02");
  expect(gps).toContain("02");
  expect(gps).toContain("Fake Show");
  expect(result.items.map((item) => item.title)).toEqual([
    "Fake.Show.S01E02.1080p.WEB-DL-GRP",
    "Fake.Show.1x02.720p.HDTV-GRP",
    "Fake.Show.-.02.1080p.WEB-DL-GRP",
  ]);
  expect(result.items.some((item) => item.title.includes("S01E03"))).toBe(false);
  expect(registry.get("aggregator_easynews_rows_dropped_total", ["beta"])).toBe(1);
});

test("EasyNews requests reserve a quota unit and stop on local quota exhaustion", async () => {
  const quota = { limit: 1, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
  const targets: QuotaTarget[] = [{ indexer: "beta", unit: "api", quota }];
  const logger = createLogger("error", { write: () => true });
  const registry = createRegistry();
  const metrics = createAggregatorMetrics(registry, {
    indexers: ["beta"],
    quotas: [{ indexer: "beta", unit: "api" }],
    quotaStore: true,
  });
  const store = createMemoryQuotaStore();
  const quotas = createQuotaManager({ store, metrics, logger, targets });
  const { fetch, requests } = makeFetch((page) =>
    simpleResponse(makeRows(2, (page - 1) * 2), 10, 5),
  );
  const { provider } = createHarness({ fetch, quotas });

  const result = await provider.search(
    makeRequest({ limit: 10, upstreamLimit: 10 }),
    makeContext(),
  );

  expect(requests).toHaveLength(1);
  expect(result.status).toBe("partial");
  expect(result.reason).toBe("quota_api");
  expect(result.partial).toBe(true);
  expect(result.quota).toEqual({ unit: "api", used: 1, limit: 1 });
  expect(result.items).toHaveLength(2);
  const status = await quotas.getStatus("beta", "api");
  expect(status?.used).toBe(1);
});

test("upstream failures are classified and counted per request", async () => {
  const unauthorized = makeFetch(
    () =>
      new Response("denied", {
        status: 401,
        headers: { "content-type": "text/plain" },
      }),
  );
  const first = createHarness({ fetch: unauthorized.fetch });
  const failed = await first.provider.search(makeRequest(), makeContext());
  expect(failed.status).toBe("error");
  expect(failed.reason).toBe("http_status");
  expect(failed.fetchedPages).toBe(0);
  expect(first.registry.get("aggregator_indexer_requests_total", ["beta", "error"])).toBe(1);
  expect(first.registry.get("aggregator_indexer_errors_total", ["beta", "http_status"])).toBe(1);

  const empty = makeFetch(() => new Response("", { status: 200 }));
  const second = createHarness({ fetch: empty.fetch });
  const emptyResult = await second.provider.search(makeRequest(), makeContext());
  expect(emptyResult.status).toBe("error");
  expect(emptyResult.reason).toBe("quota_exhausted");
  expect(second.registry.get("aggregator_indexer_errors_total", ["beta", "quota_exhausted"])).toBe(
    1,
  );

  const invalidJson = makeFetch(() => new Response("<html>nope</html>", { status: 200 }));
  const third = createHarness({ fetch: invalidJson.fetch });
  const invalidResult = await third.provider.search(makeRequest(), makeContext());
  expect(invalidResult.status).toBe("error");
  expect(invalidResult.reason).toBe("invalid_response");
  expect(third.registry.get("aggregator_indexer_requests_total", ["beta", "success"])).toBe(1);
  expect(third.registry.get("aggregator_indexer_errors_total", ["beta", "invalid_response"])).toBe(
    1,
  );
});

test("EasyNews provider grab is stubbed out for the later grab task", async () => {
  const { fetch } = makeFetch(() => simpleResponse(makeRows(1)));
  const { provider } = createHarness({ fetch });
  const result = await provider.grab({});
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.status).toBe(500);
    expect(result.errorXml).toContain('code="900"');
  }
});
