import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CATS,
  EASYNEWS_BASE_URL,
  loadRuntimeConfig,
  type ResolvedIndexer,
  type RuntimeConfig,
} from "./config";
import {
  decodeEasynewsReference,
  EASYNEWS_SERVICE_ORIGIN,
  type EasynewsFetch,
  encodeEasynewsReference,
} from "./easynews";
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
const NZB_FIXTURE_TEXT = readFileSync(
  new URL("./fixtures/easynews-nzb.xml", import.meta.url),
  "utf8",
);

function base64NoPadding(value: string): string {
  return Buffer.from(value, "utf8").toString("base64").replace(/=+$/u, "");
}

function makeReference(
  overrides: Partial<{
    hash: string;
    filename: string;
    extension: string;
    sig: string;
  }> = {},
): string {
  return encodeEasynewsReference({
    hash: "fakehash0001",
    filename: "Fake.Movie.2024.1080p.WEB-DL-GRP",
    extension: ".mkv",
    sig: "OLD-SIG",
    ...overrides,
  });
}

function freshRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...fixtureRows()[0],
    hash: "fakehash0001",
    "0": "fakehash0001",
    subject: "Fake.Show.S01E02.1080p.WEB-DL-GRP",
    "6": "Fake.Show.S01E02.1080p.WEB-DL-GRP",
    fn: "Fake.Show.1080p.WEB-DL-GRP",
    "10": "Fake.Show.1080p.WEB-DL-GRP",
    extension: ".mkv",
    "2": ".mkv",
    sig: "FRESH-SIG-VALUE",
    ...overrides,
  };
}

function fixtureRows(): Array<Record<string, unknown>> {
  return (SEARCH_FIXTURE.data as Array<Record<string, unknown>>).map((row) => ({
    ...row,
  }));
}

function withoutServiceFilename(row: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...row };
  delete copy.fn;
  delete copy["10"];
  return copy;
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
  init: RequestInit & { proxy?: string };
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

function searchDocumentWithoutPageCount(options: {
  rows: Array<Record<string, unknown>>;
  results: number;
  page?: number;
}): string {
  const document = structuredClone(SEARCH_FIXTURE);
  document.data = options.rows;
  document.results = options.results;
  delete document.numPages;
  document.page = options.page ?? 1;
  document.returned = options.rows.length;
  return JSON.stringify(document);
}

const GLOBAL_PROXY_URL = "http://global-proxy-user:global-proxy-pass@proxy.example:8080";
const INDEXER_PROXY_URL = "http://indexer-proxy-user:indexer-proxy-pass@indexer-proxy.example:3128";

function loadResolvedEasynewsIndexer(options: {
  aggregatorProxyUrl?: string;
  indexerProxyUrl?: string;
}): ResolvedIndexer {
  const dir = mkdtempSync(join(tmpdir(), "nzb-easynews-proxy-test-"));
  const configPath = join(dir, "config.yaml");
  const secretsPath = join(dir, "secrets.yaml");
  try {
    writeFileSync(
      configPath,
      Bun.YAML.stringify({
        aggregator:
          options.aggregatorProxyUrl !== undefined ? { proxyUrl: options.aggregatorProxyUrl } : {},
        indexers: [
          {
            name: "beta",
            url: EASYNEWS_BASE_URL,
            provider: "easynews",
            ...(options.indexerProxyUrl !== undefined ? { proxyUrl: options.indexerProxyUrl } : {}),
          },
        ],
      }),
    );
    writeFileSync(
      secretsPath,
      Bun.YAML.stringify({
        auth: { apiKeys: [CLIENT_KEY] },
        grabSecret: GRAB_SECRET,
        indexers: [{ name: "beta", username: EASYNEWS_USERNAME, password: EASYNEWS_PASSWORD }],
      }),
    );
    const config = loadRuntimeConfig({ CONFIG_PATH: configPath, SECRETS_PATH: secretsPath });
    return config.indexers[0];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
    fn: "Shared.Release.Title.2024.1080p.WEB-DL-GRP",
    "10": "Shared.Release.Title.2024.1080p.WEB-DL-GRP",
  };
  const rows = [mappedRow];
  const { fetch } = makeFetch(() => simpleResponse(rows));
  const indexer = makeIndexer();
  const { provider, deps, config } = createHarness({ indexer, fetch });

  const result = await provider.search(makeRequest(), makeContext());
  expect(result.items).toHaveLength(1);
  const item = result.items[0];
  expect(item.title).toBe("Shared.Release.Title.2024.1080p.WEB-DL-GRP.mkv");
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
    expect(verified.kind).toBe("reference");
    if (verified.kind === "reference") {
      expect(verified.reference).not.toContain("http");
      expect(decodeEasynewsReference(verified.reference)).toEqual({
        hash: "fakehash0001",
        filename: mappedRow.fn as string,
        extension: ".mkv",
        sig: mappedRow.sig as string,
      });
    }
  }
  expect(item.enclosureUrl).not.toContain(EASYNEWS_USERNAME);
  expect(item.enclosureUrl).not.toContain(EASYNEWS_PASSWORD);
  const payload = JSON.parse(
    Buffer.from((token ?? "").split(".")[0], "base64url").toString("utf8"),
  ) as Record<string, unknown>;
  expect(JSON.stringify(payload)).not.toContain(EASYNEWS_USERNAME);
  expect(JSON.stringify(payload)).not.toContain(EASYNEWS_PASSWORD);

  const newznabItem: MappedItem = {
    title: "Shared.Release.Title.2024.1080p.WEB-DL-GRP.mkv",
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

test("item title uses the posting filename and extension, falling back to the release subject", async () => {
  const opaqueSubject = "a".repeat(32);
  const opaqueFallbackSubject = "b".repeat(32);
  const base = fixtureRows()[0];
  const rows = [
    {
      ...base,
      hash: "fakehash0101",
      "0": "fakehash0101",
      subject: opaqueSubject,
      "6": opaqueSubject,
      fn: "Fake.Movie.2024.1080p.WEB-DL-GRP",
      "10": "Fake.Movie.2024.1080p.WEB-DL-GRP",
      extension: ".mkv",
      "2": ".mkv",
    },
    withoutServiceFilename({
      ...base,
      hash: "fakehash0102",
      "0": "fakehash0102",
      subject: "Fake.Show.NoFilename.2024.1080p.WEB-DL-GRP",
      "6": "Fake.Show.NoFilename.2024.1080p.WEB-DL-GRP",
    }),
    withoutServiceFilename({
      ...base,
      hash: "fakehash0103",
      "0": "fakehash0103",
      subject: opaqueFallbackSubject,
      "6": opaqueFallbackSubject,
    }),
    {
      ...base,
      hash: "fakehash0104",
      "0": "fakehash0104",
      subject: opaqueSubject,
      "6": opaqueSubject,
      fn: "Fake.Movie.2024.1080p.mkv",
      "10": "Fake.Movie.2024.1080p.mkv",
      extension: ".mkv",
      "2": ".mkv",
    },
  ];
  const { fetch } = makeFetch(() => simpleResponse(rows, rows.length));
  const { provider } = createHarness({ fetch });

  const result = await provider.search(
    makeRequest({ limit: 10, upstreamLimit: 10 }),
    makeContext(),
  );

  expect(result.items.map((item) => item.title)).toEqual([
    "Fake.Movie.2024.1080p.WEB-DL-GRP.mkv",
    "Fake.Show.NoFilename.2024.1080p.WEB-DL-GRP",
    opaqueFallbackSubject,
    "Fake.Movie.2024.1080p.mkv",
  ]);
  const titled = result.items[0];
  expect(titled.title).not.toContain(opaqueSubject);
  expect(titled.guid).toBe("fakehash0101");
  expect(titled.upstreamGuid).toBe("fakehash0101");
  expect(titled.pubDate).toBe(new Date((base.timestamp as number) * 1000).toISOString());
  expect(titled.sizeBytes).toBeGreaterThan(0);
  expect(titled.enclosureType).toBe("application/x-nzb");
  expect(titled.attrs).toEqual([{ name: "sourceIndexerName", value: "beta" }]);
});

test("item title exposes language markers carried in the posting filename", async () => {
  const opaqueSubject = "c".repeat(32);
  const row = {
    ...fixtureRows()[0],
    hash: "fakehash0110",
    "0": "fakehash0110",
    subject: opaqueSubject,
    "6": opaqueSubject,
    fn: "Fake.Show.S01E02.German.DL.1080p.WEB-DL-GRP",
    "10": "Fake.Show.S01E02.German.DL.1080p.WEB-DL-GRP",
  };
  const { fetch } = makeFetch(() => simpleResponse([row], 1));
  const { provider } = createHarness({
    fetch,
    aggregator: { languageInference: { enabled: true, minConfidence: "high" } },
  });

  const result = await provider.search(
    makeRequest({ searchType: "tvsearch", terms: { q: "Fake Show" }, kind: "tv" }),
    makeContext(),
  );

  expect(result.items).toHaveLength(1);
  const item = result.items[0];
  expect(item.title).toBe("Fake.Show.S01E02.German.DL.1080p.WEB-DL-GRP.mkv");
  expect(item.title).toContain("German");
  expect(item.title).toContain("DL");
  expect(item.attrs).toContainEqual({ name: "language", value: "German,English" });
});

test("episode matching reads the posting filename when the subject is opaque", async () => {
  const opaqueSubject = "d".repeat(32);
  const otherOpaqueSubject = "e".repeat(32);
  const base = fixtureRows()[0];
  const rows = [
    {
      ...base,
      hash: "fakehash0201",
      "0": "fakehash0201",
      subject: opaqueSubject,
      "6": opaqueSubject,
      fn: "Fake.Show.S02E02.1080p.WEB-DL-GRP",
      "10": "Fake.Show.S02E02.1080p.WEB-DL-GRP",
      extension: ".mkv",
      "2": ".mkv",
    },
    {
      ...base,
      hash: "fakehash0202",
      "0": "fakehash0202",
      subject: otherOpaqueSubject,
      "6": otherOpaqueSubject,
      fn: "Fake.Show.S02E03.1080p.WEB-DL-GRP",
      "10": "Fake.Show.S02E03.1080p.WEB-DL-GRP",
      extension: ".mkv",
      "2": ".mkv",
    },
    withoutServiceFilename({
      ...base,
      hash: "fakehash0203",
      "0": "fakehash0203",
      subject: "Fake.Show.S02E02.NoFilename.1080p.WEB-DL-GRP (1/1776)",
      "6": "Fake.Show.S02E02.NoFilename.1080p.WEB-DL-GRP (1/1776)",
    }),
  ];
  const { fetch } = makeFetch(() => simpleResponse(rows, rows.length));
  const { provider, registry } = createHarness({ fetch });

  const result = await provider.search(
    makeRequest({
      searchType: "tvsearch",
      terms: { q: "Fake Show", season: "2", ep: "2" },
      kind: "tv",
    }),
    makeContext(),
  );

  expect(result.items.map((item) => item.title)).toEqual([
    "Fake.Show.S02E02.1080p.WEB-DL-GRP.mkv",
    "Fake.Show.S02E02.NoFilename.1080p.WEB-DL-GRP (1/1776)",
  ]);
  expect(result.items.some((item) => item.title.includes("S02E03"))).toBe(false);
  expect(registry.get("aggregator_easynews_rows_dropped_total", ["beta"])).toBe(1);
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
    fn: "Fake.Show.-.02.1080p.WEB-DL-GRP",
    "10": "Fake.Show.-.02.1080p.WEB-DL-GRP",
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
    "Fake.Show.S01E02.1080p.WEB-DL-GRP.FakeSegment.FakeSegment.FakeSegment.FakeSegment.FakeSegment.FakeSegment.FakeSegment.FakeSegment.FakeSegmen.mkv",
    "Fake.Show.1x02.720p.HDTV-GRP.FakeSegment.FakeSegment.FakeSegment.FakeSegment.FakeSegment.FakeSegment.FakeSegment.FakeSegment.FakeSegment.Fak.mkv",
    "Fake.Show.-.02.1080p.WEB-DL-GRP.mkv",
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

test("provider grab rejects a missing or malformed download reference without an upstream request", async () => {
  const fetchImpl = makeFetch(() => new Response("unexpected", { status: 500 }));
  const { provider, registry } = createHarness({ fetch: fetchImpl.fetch });
  for (const request of [{}, { reference: "not-a-valid-reference" }]) {
    const result = await provider.grab(request);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.errorXml).toContain('code="900"');
    }
  }
  expect(fetchImpl.requests).toHaveLength(0);
  expect(registry.get("aggregator_grabs_total", ["beta"])).toBe(0);
  expect(registry.get("aggregator_indexer_errors_total", ["beta", "invalid_response"])).toBe(2);
});

test("provider grab decodes the reference and streams provider-supplied NZB bytes", async () => {
  const fetchImpl = makeFetch((_page, request) => {
    if (request.url.pathname === "/2.0/api/dl-nzb" && request.init.method === "POST") {
      return new Response(NZB_FIXTURE_TEXT, {
        status: 200,
        headers: { "content-type": "text/nzb" },
      });
    }
    return new Response("unexpected", { status: 500 });
  });
  const { provider, registry, loggerMessages } = createHarness({
    indexer: makeIndexer(),
    fetch: fetchImpl.fetch,
  });
  const reference = makeReference();
  const result = await provider.grab({ reference });
  expect(result.ok).toBe(true);
  if (!result.ok) {
    return;
  }
  expect(result.status).toBe(200);
  expect(result.headers["Content-Type"]).toBe("application/x-nzb");
  expect(result.headers["Content-Disposition"]).toMatch(/^attachment; filename="[^"\\/]+\.nzb"$/u);
  expect(await new Response(result.body).text()).toBe(NZB_FIXTURE_TEXT);

  expect(fetchImpl.requests).toHaveLength(1);
  const request = fetchImpl.requests[0];
  expect(request.url.origin).toBe(EASYNEWS_SERVICE_ORIGIN);
  expect(request.url.pathname).toBe("/2.0/api/dl-nzb");
  expect(request.init.method).toBe("POST");
  const headers = request.init.headers as Record<string, string>;
  expect(headers.Authorization).toBe(
    `Basic ${Buffer.from(`${EASYNEWS_USERNAME}:${EASYNEWS_PASSWORD}`, "utf8").toString("base64")}`,
  );
  const form = new URLSearchParams(String(request.init.body));
  expect(form.get("autoNZB")).toBe("1");
  expect(form.get("0&sig=OLD-SIG")).toBe(
    `fakehash0001|${base64NoPadding("Fake.Movie.2024.1080p.WEB-DL-GRP")}:${base64NoPadding(".mkv")}`,
  );
  expect(form.get("i")).toBeNull();
  expect(registry.get("aggregator_grabs_total", ["beta"])).toBe(1);
  expect(registry.get("aggregator_indexer_requests_total", ["beta", "success"])).toBe(1);
  expect(JSON.stringify(loggerMessages())).not.toContain(EASYNEWS_USERNAME);
  expect(JSON.stringify(loggerMessages())).not.toContain(EASYNEWS_PASSWORD);
});

test("provider grab failure returns 500 code 900, records the error, and leaks no upstream body", async () => {
  const fetchImpl = makeFetch((_page, request) => {
    if (request.url.pathname === "/2.0/api/dl-nzb") {
      return new Response("<html>upstream secret body</html>", {
        status: 503,
        headers: { "content-type": "text/html" },
      });
    }
    return new Response("unexpected", { status: 500 });
  });
  const { provider, registry, loggerMessages } = createHarness({
    indexer: makeIndexer(),
    fetch: fetchImpl.fetch,
  });
  const result = await provider.grab({ reference: makeReference() });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.status).toBe(500);
    expect(result.errorXml).toContain('<error code="900"');
    expect(result.errorXml).not.toContain("upstream secret body");
    expect(result.errorXml).not.toContain("<html");
  }
  expect(registry.get("aggregator_grabs_total", ["beta"])).toBe(0);
  expect(registry.get("aggregator_indexer_errors_total", ["beta", "http_status"])).toBe(1);
  expect(registry.get("aggregator_indexer_requests_total", ["beta", "error"])).toBe(1);
  const logs = JSON.stringify(loggerMessages());
  expect(logs).not.toContain(EASYNEWS_PASSWORD);
  expect(logs).not.toContain("upstream secret body");
});

test("provider host validation rejects a host outside the known EasyNews set before any request", async () => {
  let requests = 0;
  const fetchImpl: EasynewsFetch = async () => {
    requests += 1;
    return new Response(NZB_FIXTURE_TEXT, { status: 200 });
  };
  const indexer = makeIndexer({ url: "https://evil.example" });
  const { provider, registry, loggerMessages } = createHarness({ indexer, fetch: fetchImpl });
  const result = await provider.grab({ reference: makeReference() });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.status).toBe(500);
    expect(result.errorXml).toContain('<error code="900"');
  }
  expect(requests).toBe(0);
  expect(registry.get("aggregator_grabs_total", ["beta"])).toBe(0);
  expect(registry.get("aggregator_indexer_errors_total", ["beta", "invalid_response"])).toBe(1);
  expect(registry.get("aggregator_indexer_requests_total", ["beta", "success"]) ?? 0).toBe(0);
  expect(JSON.stringify(loggerMessages())).not.toContain(EASYNEWS_PASSWORD);
});

test("stale download reference triggers exactly one refresh search and a successful retry", async () => {
  let nzbRequests = 0;
  const fresh = freshRow();
  const fetchImpl = makeFetch((_page, request) => {
    if (request.url.pathname === "/2.0/api/dl-nzb") {
      nzbRequests += 1;
      if (nzbRequests === 1) {
        return new Response("stale", { status: 404, headers: { "content-type": "text/plain" } });
      }
      return new Response(NZB_FIXTURE_TEXT, {
        status: 200,
        headers: { "content-type": "text/nzb" },
      });
    }
    if (request.url.pathname === "/2.0/search/solr-search/advanced") {
      return simpleResponse([fresh], 1, 1);
    }
    return new Response("unexpected", { status: 500 });
  });
  const { provider, registry } = createHarness({
    indexer: makeIndexer(),
    fetch: fetchImpl.fetch,
  });
  const result = await provider.grab({ reference: makeReference({ sig: "OLD-SIG" }) });
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(await new Response(result.body).text()).toBe(NZB_FIXTURE_TEXT);
  }
  const postRequests = fetchImpl.requests.filter(
    (request) => request.url.pathname === "/2.0/api/dl-nzb",
  );
  const searchRequests = fetchImpl.requests.filter(
    (request) => request.url.pathname === "/2.0/search/solr-search/advanced",
  );
  expect(postRequests).toHaveLength(2);
  expect(searchRequests).toHaveLength(1);
  const refresh = searchRequests[0];
  expect(refresh.url.searchParams.get("fil")).toContain("Fake.Movie");
  expect(refresh.url.searchParams.has("gps")).toBe(false);
  expect(refresh.url.searchParams.get("pno")).toBe("1");
  const retryForm = new URLSearchParams(String(postRequests[1].init.body));
  expect(retryForm.get("0&sig=FRESH-SIG-VALUE")).not.toBeNull();
  expect(registry.get("aggregator_grabs_total", ["beta"])).toBe(1);
  expect(registry.get("aggregator_indexer_errors_total", ["beta", "http_status"])).toBe(1);
  expect(registry.get("aggregator_indexer_requests_total", ["beta", "success"])).toBe(2);
});

test("always-stale download reference fails the grab with code 900 after one refresh", async () => {
  const fetchImpl = makeFetch((_page, request) => {
    if (request.url.pathname === "/2.0/api/dl-nzb") {
      return new Response("stale-secret-body", {
        status: 404,
        headers: { "content-type": "text/plain" },
      });
    }
    if (request.url.pathname === "/2.0/search/solr-search/advanced") {
      return simpleResponse([freshRow()], 1, 1);
    }
    return new Response("unexpected", { status: 500 });
  });
  const { provider, registry, loggerMessages } = createHarness({
    indexer: makeIndexer(),
    fetch: fetchImpl.fetch,
  });
  const result = await provider.grab({ reference: makeReference({ sig: "OLD-SIG" }) });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.status).toBe(500);
    expect(result.errorXml).toContain('<error code="900"');
    expect(result.errorXml).not.toContain("stale-secret-body");
  }
  expect(
    fetchImpl.requests.filter((request) => request.url.pathname === "/2.0/api/dl-nzb"),
  ).toHaveLength(2);
  expect(
    fetchImpl.requests.filter(
      (request) => request.url.pathname === "/2.0/search/solr-search/advanced",
    ),
  ).toHaveLength(1);
  expect(registry.get("aggregator_grabs_total", ["beta"])).toBe(0);
  expect(registry.get("aggregator_indexer_errors_total", ["beta", "http_status"])).toBe(2);
  expect(JSON.stringify(loggerMessages())).not.toContain("stale-secret-body");
});

function makeGrabQuotas(): ReturnType<typeof createQuotaManager> {
  const quota = { limit: 5, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
  const targets: QuotaTarget[] = [
    { indexer: "beta", unit: "api", quota },
    { indexer: "beta", unit: "nzb", quota },
  ];
  const logger = createLogger("error", { write: () => true });
  const registry = createRegistry();
  const metrics = createAggregatorMetrics(registry, {
    indexers: ["beta"],
    quotas: [
      { indexer: "beta", unit: "api" },
      { indexer: "beta", unit: "nzb" },
    ],
    quotaStore: true,
  });
  const store = createMemoryQuotaStore();
  return createQuotaManager({ store, metrics, logger, targets });
}

test("provider grab reserves one nzb quota unit", async () => {
  const fetchImpl = makeFetch((_page, request) => {
    if (request.url.pathname === "/2.0/api/dl-nzb") {
      return new Response(NZB_FIXTURE_TEXT, {
        status: 200,
        headers: { "content-type": "text/nzb" },
      });
    }
    return new Response("unexpected", { status: 500 });
  });
  const quotas = makeGrabQuotas();
  const { provider } = createHarness({
    indexer: makeIndexer(),
    fetch: fetchImpl.fetch,
    quotas,
  });
  const result = await provider.grab({ reference: makeReference() });
  expect(result.ok).toBe(true);
  expect((await quotas.getStatus("beta", "nzb"))?.used).toBe(1);
  expect((await quotas.getStatus("beta", "api"))?.used).toBe(0);
});

test("stale reference refresh search reserves one api quota unit", async () => {
  let nzbRequests = 0;
  const fetchImpl = makeFetch((_page, request) => {
    if (request.url.pathname === "/2.0/api/dl-nzb") {
      nzbRequests += 1;
      if (nzbRequests === 1) {
        return new Response("stale", { status: 404, headers: { "content-type": "text/plain" } });
      }
      return new Response(NZB_FIXTURE_TEXT, {
        status: 200,
        headers: { "content-type": "text/nzb" },
      });
    }
    if (request.url.pathname === "/2.0/search/solr-search/advanced") {
      return simpleResponse([freshRow()], 1, 1);
    }
    return new Response("unexpected", { status: 500 });
  });
  const quotas = makeGrabQuotas();
  const { provider } = createHarness({
    indexer: makeIndexer(),
    fetch: fetchImpl.fetch,
    quotas,
  });
  const result = await provider.grab({ reference: makeReference({ sig: "OLD-SIG" }) });
  expect(result.ok).toBe(true);
  expect((await quotas.getStatus("beta", "api"))?.used).toBe(1);
  expect((await quotas.getStatus("beta", "nzb"))?.used).toBe(1);
});

function uniqueAccount(label: string): { username: string; password: string } {
  return { username: `easynews-user-${label}`, password: `easynews-pass-${label}` };
}

function createGate(): { promise: Promise<void>; open: () => void } {
  let open: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

async function waitForCondition(condition: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 1);
    });
  }
}

function makeBlockingFetch(gate: Promise<void>): {
  fetch: EasynewsFetch;
  state: { inFlight: number; maxInFlight: number; started: number };
} {
  const state = { inFlight: 0, maxInFlight: 0, started: 0 };
  const fetchImpl: EasynewsFetch = async () => {
    state.started += 1;
    state.inFlight += 1;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    await gate;
    state.inFlight -= 1;
    return simpleResponse(makeRows(1));
  };
  return { fetch: fetchImpl, state };
}

test("aggregator_easynews_stopped is pre-registered at zero for every configured indexer and has only the indexer label", () => {
  const registry = createRegistry();
  createAggregatorMetrics(registry, { indexers: ["alpha", "beta"] });
  const rendered = registry.render();
  for (const indexer of ["alpha", "beta"]) {
    expect(registry.get("aggregator_easynews_stopped", [indexer])).toBe(0);
    expect(rendered).toContain(`aggregator_easynews_stopped{indexer="${indexer}"} 0`);
  }
  const lines = rendered
    .split("\n")
    .filter((line) => line.startsWith("aggregator_easynews_stopped{"));
  expect(lines).toHaveLength(2);
  for (const line of lines) {
    const match = /^aggregator_easynews_stopped\{([^}]*)\} 0$/u.exec(line);
    expect(match).not.toBeNull();
    if (match !== null) {
      expect(match[1]).toMatch(/^indexer="(?:alpha|beta)"$/u);
      expect(match[1].split(",")).toHaveLength(1);
    }
  }
});

test("concurrency limit of one keeps simultaneous EasyNews requests to one in flight", async () => {
  const account = uniqueAccount("concurrency-one");
  const indexer = makeIndexer({
    name: "beta",
    ...account,
    easynews: { pageSize: 2, maxPages: 1, concurrency: 1, maxConsecutiveFailures: 3 },
  });
  const gate = createGate();
  const blocking = makeBlockingFetch(gate.promise);
  const { provider } = createHarness({ indexer, fetch: blocking.fetch });

  const first = provider.search(makeRequest(), makeContext());
  try {
    await waitForCondition(() => blocking.state.started === 1);
    const second = provider.search(makeRequest(), makeContext());
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(blocking.state.started).toBe(1);
    expect(blocking.state.inFlight).toBe(1);
    expect(blocking.state.maxInFlight).toBe(1);
    gate.open();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.status).toBe("success");
    expect(secondResult.status).toBe("success");
    expect(blocking.state.started).toBe(2);
    expect(blocking.state.maxInFlight).toBe(1);
  } finally {
    gate.open();
  }
});

test("concurrency limit of two allows two EasyNews requests in flight at once", async () => {
  const account = uniqueAccount("concurrency-two");
  const indexer = makeIndexer({
    name: "beta",
    ...account,
    easynews: { pageSize: 2, maxPages: 1, concurrency: 2, maxConsecutiveFailures: 3 },
  });
  const gate = createGate();
  const blocking = makeBlockingFetch(gate.promise);
  const { provider } = createHarness({ indexer, fetch: blocking.fetch });

  const first = provider.search(makeRequest(), makeContext());
  const second = provider.search(makeRequest(), makeContext());
  try {
    await waitForCondition(() => blocking.state.started === 2);
    expect(blocking.state.inFlight).toBe(2);
    expect(blocking.state.maxInFlight).toBe(2);
    gate.open();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.status).toBe("success");
    expect(secondResult.status).toBe("success");
    expect(blocking.state.maxInFlight).toBe(2);
  } finally {
    gate.open();
  }
});

test("two indexers with the same account share one concurrency limit", async () => {
  const account = uniqueAccount("shared-account");
  const gate = createGate();
  const blocking = makeBlockingFetch(gate.promise);
  const firstIndexer = makeIndexer({
    name: "alpha",
    ...account,
    easynews: { pageSize: 2, maxPages: 1, concurrency: 1, maxConsecutiveFailures: 3 },
  });
  const secondIndexer = makeIndexer({
    name: "beta",
    ...account,
    easynews: { pageSize: 2, maxPages: 1, concurrency: 1, maxConsecutiveFailures: 3 },
  });
  const firstHarness = createHarness({ indexer: firstIndexer, fetch: blocking.fetch });
  const secondHarness = createHarness({ indexer: secondIndexer, fetch: blocking.fetch });

  const first = firstHarness.provider.search(makeRequest(), makeContext());
  try {
    await waitForCondition(() => blocking.state.started === 1);
    const second = secondHarness.provider.search(makeRequest(), makeContext());
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(blocking.state.started).toBe(1);
    expect(blocking.state.maxInFlight).toBe(1);
    gate.open();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.status).toBe("success");
    expect(secondResult.status).toBe("success");
    expect(blocking.state.started).toBe(2);
    expect(blocking.state.maxInFlight).toBe(1);
  } finally {
    gate.open();
  }
});

test("two indexers with different accounts have independent concurrency limits", async () => {
  const firstAccount = uniqueAccount("separate-account-a");
  const secondAccount = uniqueAccount("separate-account-b");
  const gate = createGate();
  const blocking = makeBlockingFetch(gate.promise);
  const firstIndexer = makeIndexer({
    name: "alpha",
    ...firstAccount,
    easynews: { pageSize: 2, maxPages: 1, concurrency: 1, maxConsecutiveFailures: 3 },
  });
  const secondIndexer = makeIndexer({
    name: "beta",
    ...secondAccount,
    easynews: { pageSize: 2, maxPages: 1, concurrency: 1, maxConsecutiveFailures: 3 },
  });
  const firstHarness = createHarness({ indexer: firstIndexer, fetch: blocking.fetch });
  const secondHarness = createHarness({ indexer: secondIndexer, fetch: blocking.fetch });

  const first = firstHarness.provider.search(makeRequest(), makeContext());
  const second = secondHarness.provider.search(makeRequest(), makeContext());
  try {
    await waitForCondition(() => blocking.state.started === 2);
    expect(blocking.state.inFlight).toBe(2);
    expect(blocking.state.maxInFlight).toBe(2);
    gate.open();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.status).toBe("success");
    expect(secondResult.status).toBe("success");
  } finally {
    gate.open();
  }
});

test("a request waiting for an EasyNews slot does not delay another indexer", async () => {
  const blockedAccount = uniqueAccount("blocked-indexer");
  const healthyAccount = uniqueAccount("healthy-indexer");
  const gate = createGate();
  const blocking = makeBlockingFetch(gate.promise);
  const blockedIndexer = makeIndexer({
    name: "blocked",
    ...blockedAccount,
    easynews: { pageSize: 2, maxPages: 1, concurrency: 1, maxConsecutiveFailures: 3 },
  });
  const healthyIndexer = makeIndexer({
    name: "healthy",
    ...healthyAccount,
    easynews: { pageSize: 2, maxPages: 1, concurrency: 1, maxConsecutiveFailures: 3 },
  });
  const blockedHarness = createHarness({
    indexer: blockedIndexer,
    fetch: blocking.fetch,
  });
  const healthyFetch = makeFetch(() => simpleResponse(makeRows(1)));
  const healthyHarness = createHarness({
    indexer: healthyIndexer,
    fetch: healthyFetch.fetch,
  });

  const holder = blockedHarness.provider.search(makeRequest(), makeContext());
  try {
    await waitForCondition(() => blocking.state.started === 1);
    const waiter = blockedHarness.provider.search(makeRequest(), makeContext());
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
    const healthyResult = await healthyHarness.provider.search(makeRequest(), makeContext());
    expect(healthyResult.status).toBe("success");
    expect(healthyResult.items).toHaveLength(1);
    expect(healthyFetch.requests).toHaveLength(1);
    expect(blocking.state.started).toBe(1);
    gate.open();
    const [holderResult, waiterResult] = await Promise.all([holder, waiter]);
    expect(holderResult.status).toBe("success");
    expect(waiterResult.status).toBe("success");
  } finally {
    gate.open();
  }
});

test("a request that cannot obtain an EasyNews slot within its timeout fails only that indexer", async () => {
  const account = uniqueAccount("slot-timeout");
  const gate = createGate();
  const blocking = makeBlockingFetch(gate.promise);
  const holderIndexer = makeIndexer({
    name: "holder",
    ...account,
    timeoutMs: 5000,
    easynews: { pageSize: 2, maxPages: 1, concurrency: 1, maxConsecutiveFailures: 3 },
  });
  const waiterIndexer = makeIndexer({
    name: "waiter",
    ...account,
    timeoutMs: 40,
    easynews: { pageSize: 2, maxPages: 1, concurrency: 1, maxConsecutiveFailures: 3 },
  });
  const holderHarness = createHarness({ indexer: holderIndexer, fetch: blocking.fetch });
  const waiterFetch = makeFetch(() => simpleResponse(makeRows(1)));
  const waiterHarness = createHarness({
    indexer: waiterIndexer,
    fetch: waiterFetch.fetch,
    now: () => Date.now(),
  });

  const holder = holderHarness.provider.search(makeRequest(), makeContext());
  try {
    await waitForCondition(() => blocking.state.started === 1);
    const waiterResult = await waiterHarness.provider.search(makeRequest(), makeContext());
    expect(waiterResult.status).toBe("error");
    expect(waiterResult.reason).toBe("timeout");
    expect(waiterResult.fetchedPages).toBe(0);
    expect(waiterFetch.requests).toHaveLength(0);
    expect(
      waiterHarness.registry.get("aggregator_indexer_errors_total", ["waiter", "timeout"]),
    ).toBe(1);
    expect(
      waiterHarness.registry.get("aggregator_indexer_requests_total", ["waiter", "timeout"]),
    ).toBe(0);
    expect(blocking.state.started).toBe(1);
    gate.open();
    const holderResult = await holder;
    expect(holderResult.status).toBe("success");
    expect(blocking.state.maxInFlight).toBe(1);
  } finally {
    gate.open();
  }
});

test("repeated authentication failures stop an EasyNews indexer without stopping another indexer on the same account", async () => {
  const account = uniqueAccount("breaker-auth");
  const indexer = makeIndexer({
    name: "beta",
    ...account,
    easynews: { pageSize: 2, maxPages: 1, concurrency: 1, maxConsecutiveFailures: 2 },
  });
  const denied = makeFetch(
    () =>
      new Response("denied", {
        status: 401,
        headers: { "content-type": "text/plain" },
      }),
  );
  const harness = createHarness({ indexer, fetch: denied.fetch });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await harness.provider.search(makeRequest(), makeContext());
    expect(result.status).toBe("error");
    expect(result.reason).toBe("http_status");
  }
  expect(denied.requests).toHaveLength(2);
  expect(harness.registry.get("aggregator_easynews_stopped", ["beta"])).toBe(1);
  const stoppedLogs = harness
    .loggerMessages()
    .filter((entry) => entry.msg === "easynews provider stopped");
  expect(stoppedLogs).toHaveLength(1);
  expect(stoppedLogs[0]).toMatchObject({ indexer: "beta", trigger: "authentication" });

  const stoppedResult = await harness.provider.search(makeRequest(), makeContext());
  expect(stoppedResult.status).toBe("error");
  expect(stoppedResult.reason).toBe("provider_stopped");
  expect(denied.requests).toHaveLength(2);
  const rendered = harness.registry.render();
  expect(rendered).toContain('aggregator_easynews_stopped{indexer="beta"} 1');
  expect(rendered).not.toContain('aggregator_easynews_stopped{indexer="beta",');

  const healthyIndexer = makeIndexer({
    name: "gamma",
    ...account,
    easynews: { pageSize: 2, maxPages: 1, concurrency: 1, maxConsecutiveFailures: 2 },
  });
  const healthyFetch = makeFetch(() => simpleResponse(makeRows(1)));
  const healthyHarness = createHarness({
    indexer: healthyIndexer,
    fetch: healthyFetch.fetch,
  });
  const healthyResult = await healthyHarness.provider.search(makeRequest(), makeContext());
  expect(healthyResult.status).toBe("success");
  expect(healthyResult.items).toHaveLength(1);
  expect(healthyFetch.requests).toHaveLength(1);
  expect(healthyHarness.registry.get("aggregator_easynews_stopped", ["gamma"])).toBe(0);
});

test("allowance failures count toward the circuit breaker threshold", async () => {
  const account = uniqueAccount("breaker-allowance");
  const indexer = makeIndexer({
    name: "beta",
    ...account,
    easynews: { pageSize: 2, maxPages: 1, concurrency: 1, maxConsecutiveFailures: 2 },
  });
  let calls = 0;
  const fetchImpl: EasynewsFetch = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response("denied", {
        status: 403,
        headers: { "content-type": "text/plain" },
      });
    }
    return new Response("", { status: 200 });
  };
  const harness = createHarness({ indexer, fetch: fetchImpl });

  const first = await harness.provider.search(makeRequest(), makeContext());
  expect(first.status).toBe("error");
  expect(first.reason).toBe("http_status");
  expect(harness.registry.get("aggregator_easynews_stopped", ["beta"])).toBe(0);
  const second = await harness.provider.search(makeRequest(), makeContext());
  expect(second.status).toBe("error");
  expect(second.reason).toBe("quota_exhausted");
  expect(calls).toBe(2);
  expect(harness.registry.get("aggregator_easynews_stopped", ["beta"])).toBe(1);
  const stoppedLogs = harness
    .loggerMessages()
    .filter((entry) => entry.msg === "easynews provider stopped");
  expect(stoppedLogs).toHaveLength(1);
  expect(stoppedLogs[0]).toMatchObject({ indexer: "beta", trigger: "allowance" });

  const stoppedResult = await harness.provider.search(makeRequest(), makeContext());
  expect(stoppedResult.status).toBe("error");
  expect(calls).toBe(2);
});

test("the circuit breaker does not trip before the threshold and resets after a success", async () => {
  const account = uniqueAccount("breaker-threshold");
  const indexer = makeIndexer({
    name: "beta",
    ...account,
    easynews: { pageSize: 2, maxPages: 1, concurrency: 1, maxConsecutiveFailures: 3 },
  });
  let calls = 0;
  const fetchImpl: EasynewsFetch = async () => {
    calls += 1;
    if (calls === 3) {
      return simpleResponse(makeRows(1));
    }
    return new Response("denied", {
      status: 401,
      headers: { "content-type": "text/plain" },
    });
  };
  const harness = createHarness({ indexer, fetch: fetchImpl });

  await harness.provider.search(makeRequest(), makeContext());
  await harness.provider.search(makeRequest(), makeContext());
  expect(calls).toBe(2);
  expect(harness.registry.get("aggregator_easynews_stopped", ["beta"])).toBe(0);

  const success = await harness.provider.search(makeRequest(), makeContext());
  expect(success.status).toBe("success");
  expect(calls).toBe(3);
  expect(harness.registry.get("aggregator_easynews_stopped", ["beta"])).toBe(0);

  await harness.provider.search(makeRequest(), makeContext());
  await harness.provider.search(makeRequest(), makeContext());
  expect(calls).toBe(5);
  expect(harness.registry.get("aggregator_easynews_stopped", ["beta"])).toBe(0);

  const tripping = await harness.provider.search(makeRequest(), makeContext());
  expect(tripping.status).toBe("error");
  expect(tripping.reason).toBe("http_status");
  expect(calls).toBe(6);
  expect(harness.registry.get("aggregator_easynews_stopped", ["beta"])).toBe(1);

  const stopped = await harness.provider.search(makeRequest(), makeContext());
  expect(stopped.status).toBe("error");
  expect(calls).toBe(6);
});

test("empty search response marks the api quota exhausted so the next search skips with quota_api", async () => {
  const quota = { limit: 5, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
  const targets: QuotaTarget[] = [{ indexer: "beta", unit: "api", quota }];
  const quotaRegistry = createRegistry();
  const quotaMetrics = createAggregatorMetrics(quotaRegistry, {
    indexers: ["beta"],
    quotas: [{ indexer: "beta", unit: "api" }],
    quotaStore: true,
  });
  const quotas = createQuotaManager({
    store: createMemoryQuotaStore(),
    metrics: quotaMetrics,
    logger: createLogger("error", { write: () => true }),
    targets,
  });
  const { fetch, requests } = makeFetch(() => new Response("", { status: 200 }));
  const harness = createHarness({ fetch, quotas });

  const first = await harness.provider.search(makeRequest(), makeContext());
  expect(first.status).toBe("error");
  expect(first.reason).toBe("quota_exhausted");
  expect(first.fetchedPages).toBe(0);
  expect(first.quota).toEqual({ unit: "api", used: 5, limit: 5 });
  expect(harness.registry.get("aggregator_indexer_errors_total", ["beta", "quota_exhausted"])).toBe(
    1,
  );
  expect(quotaRegistry.get("aggregator_indexer_quota_exhausted", ["beta", "api"])).toBe(1);
  expect(quotaRegistry.get("aggregator_indexer_quota_used", ["beta", "api"])).toBe(5);
  expect((await quotas.getStatus("beta", "api"))?.allowed).toBe(false);
  expect(requests).toHaveLength(1);

  const second = await harness.provider.search(makeRequest(), makeContext());
  expect(second.status).toBe("skipped");
  expect(second.reason).toBe("quota_api");
  expect(second.quota).toEqual({ unit: "api", used: 5, limit: 5 });
  expect(second.fetchedPages).toBe(0);
  expect(requests).toHaveLength(1);
  expect(harness.registry.get("aggregator_indexer_requests_total", ["beta", "success"])).toBe(1);
});

test("stopped outcome uses a distinct reason without marking any quota exhausted", async () => {
  const account = uniqueAccount("breaker-outcome-reason");
  const quota = { limit: 10, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
  const targets: QuotaTarget[] = [{ indexer: "beta", unit: "api", quota }];
  const quotaRegistry = createRegistry();
  const quotaMetrics = createAggregatorMetrics(quotaRegistry, {
    indexers: ["beta"],
    quotas: [{ indexer: "beta", unit: "api" }],
    quotaStore: true,
  });
  const quotas = createQuotaManager({
    store: createMemoryQuotaStore(),
    metrics: quotaMetrics,
    logger: createLogger("error", { write: () => true }),
    targets,
  });
  const indexer = makeIndexer({
    name: "beta",
    ...account,
    easynews: { pageSize: 2, maxPages: 1, concurrency: 1, maxConsecutiveFailures: 2 },
  });
  const denied = makeFetch(
    () =>
      new Response("denied", {
        status: 401,
        headers: { "content-type": "text/plain" },
      }),
  );
  const harness = createHarness({ indexer, fetch: denied.fetch, quotas });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await harness.provider.search(makeRequest(), makeContext());
    expect(result.status).toBe("error");
    expect(result.reason).toBe("http_status");
  }
  expect(harness.registry.get("aggregator_easynews_stopped", ["beta"])).toBe(1);
  const stoppedLogs = harness
    .loggerMessages()
    .filter((entry) => entry.msg === "easynews provider stopped");
  expect(stoppedLogs).toHaveLength(1);
  expect(stoppedLogs[0]).toMatchObject({
    indexer: "beta",
    trigger: "authentication",
    threshold: 2,
  });
  expect(String(stoppedLogs[0].detail)).toContain("authentication");

  const stopped = await harness.provider.search(makeRequest(), makeContext());
  expect(stopped.status).toBe("error");
  expect(stopped.reason).toBe("provider_stopped");
  expect(stopped.reason).not.toBe("quota_exhausted");
  expect(denied.requests).toHaveLength(2);
  expect(harness.registry.get("aggregator_indexer_errors_total", ["beta", "http_status"])).toBe(2);
  expect(
    harness.registry.get("aggregator_indexer_errors_total", ["beta", "provider_stopped"]),
  ).toBeUndefined();
  expect(harness.registry.render()).not.toContain('reason="provider_stopped"');
  expect(quotaRegistry.get("aggregator_indexer_quota_exhausted", ["beta", "api"])).toBe(0);
  expect(quotaRegistry.get("aggregator_indexer_quota_used", ["beta", "api"])).toBe(2);
  const quotaStatus = await quotas.getStatus("beta", "api");
  expect(quotaStatus?.allowed).toBe(true);
  expect(quotaStatus?.used).toBe(2);
});

test("EasyNews search requests honour global, indexer override, and direct proxy selection", async () => {
  const cases: Array<{
    label: string;
    aggregatorProxyUrl?: string;
    indexerProxyUrl?: string;
    expected?: string;
  }> = [
    {
      label: "global proxy",
      aggregatorProxyUrl: GLOBAL_PROXY_URL,
      expected: GLOBAL_PROXY_URL,
    },
    {
      label: "indexer proxy override",
      aggregatorProxyUrl: GLOBAL_PROXY_URL,
      indexerProxyUrl: INDEXER_PROXY_URL,
      expected: INDEXER_PROXY_URL,
    },
    {
      label: "empty indexer proxy forces direct connection",
      aggregatorProxyUrl: GLOBAL_PROXY_URL,
      indexerProxyUrl: "",
      expected: undefined,
    },
  ];
  for (const testCase of cases) {
    const indexer = loadResolvedEasynewsIndexer({
      ...(testCase.aggregatorProxyUrl !== undefined
        ? { aggregatorProxyUrl: testCase.aggregatorProxyUrl }
        : {}),
      ...(testCase.indexerProxyUrl !== undefined
        ? { indexerProxyUrl: testCase.indexerProxyUrl }
        : {}),
    });
    expect(indexer.proxyUrl).toBe(testCase.expected);
    const fetchImpl = makeFetch(() => simpleResponse(makeRows(1)));
    const harness = createHarness({ indexer, fetch: fetchImpl.fetch });
    const result = await harness.provider.search(makeRequest(), makeContext());
    expect(result.status).toBe("success");
    expect(fetchImpl.requests).toHaveLength(1);
    expect(fetchImpl.requests[0].init.proxy).toBe(testCase.expected);
    const logs = JSON.stringify(harness.loggerMessages());
    expect(logs).not.toContain("proxy-user");
    expect(logs).not.toContain("proxy-pass");
    expect(logs).not.toContain(GLOBAL_PROXY_URL);
    expect(logs).not.toContain(INDEXER_PROXY_URL);
  }
});

test("EasyNews grab requests honour the configured proxy without logging credentials", async () => {
  const indexer = loadResolvedEasynewsIndexer({ aggregatorProxyUrl: GLOBAL_PROXY_URL });
  const fetchImpl = makeFetch((_page, request) => {
    if (request.url.pathname === "/2.0/api/dl-nzb") {
      return new Response(NZB_FIXTURE_TEXT, {
        status: 200,
        headers: { "content-type": "text/nzb" },
      });
    }
    return new Response("unexpected", { status: 500 });
  });
  const harness = createHarness({ indexer, fetch: fetchImpl.fetch });
  const result = await harness.provider.grab({ reference: makeReference() });
  expect(result.ok).toBe(true);
  expect(fetchImpl.requests).toHaveLength(1);
  expect(fetchImpl.requests[0].init.proxy).toBe(GLOBAL_PROXY_URL);
  const logs = JSON.stringify(harness.loggerMessages());
  expect(logs).not.toContain("proxy-user");
  expect(logs).not.toContain("proxy-pass");
  expect(logs).not.toContain(GLOBAL_PROXY_URL);
});

test("indexers sharing one account use the highest configured concurrency", async () => {
  for (const [label, firstConcurrency, secondConcurrency] of [
    ["low-then-high", 1, 2],
    ["high-then-low", 2, 1],
  ] as const) {
    const account = uniqueAccount(`shared-highest-${label}`);
    const gate = createGate();
    const blocking = makeBlockingFetch(gate.promise);
    const firstIndexer = makeIndexer({
      name: "alpha",
      ...account,
      easynews: {
        pageSize: 2,
        maxPages: 1,
        concurrency: firstConcurrency,
        maxConsecutiveFailures: 3,
      },
    });
    const secondIndexer = makeIndexer({
      name: "beta",
      ...account,
      easynews: {
        pageSize: 2,
        maxPages: 1,
        concurrency: secondConcurrency,
        maxConsecutiveFailures: 3,
      },
    });
    const firstHarness = createHarness({ indexer: firstIndexer, fetch: blocking.fetch });
    const secondHarness = createHarness({ indexer: secondIndexer, fetch: blocking.fetch });
    const first = firstHarness.provider.search(makeRequest(), makeContext());
    const second = secondHarness.provider.search(makeRequest(), makeContext());
    try {
      await waitForCondition(() => blocking.state.started === 2);
      expect(blocking.state.inFlight).toBe(2);
      expect(blocking.state.maxInFlight).toBe(2);
    } finally {
      gate.open();
    }
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.status).toBe("success");
    expect(secondResult.status).toBe("success");
    expect(blocking.state.maxInFlight).toBe(2);
  }
});

test("an empty page ends paging when the service omits a page count", async () => {
  const { fetch, requests } = makeFetch((page) => {
    const rows = page === 1 ? makeRows(2, 0) : [];
    return new Response(searchDocumentWithoutPageCount({ rows, results: 10, page }), {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  });
  const { provider, registry } = createHarness({ fetch });
  const result = await provider.search(
    makeRequest({ limit: 10, upstreamLimit: 10 }),
    makeContext(),
  );
  expect(requests.map((request) => request.url.searchParams.get("pno"))).toEqual(["1", "2"]);
  expect(result.fetchedPages).toBe(2);
  expect(result.items).toHaveLength(2);
  expect(registry.get("aggregator_indexer_requests_total", ["beta", "success"])).toBe(2);
});

test("a page whose rows are all unusable ends paging when no page count is reported", async () => {
  const invalidRow = makeRows(1, 99)[0];
  delete invalidRow.hash;
  delete invalidRow["0"];
  const { fetch, requests } = makeFetch((page) => {
    const rows = page === 1 ? makeRows(2, 0) : page === 2 ? [invalidRow] : makeRows(2, 10);
    return new Response(searchDocumentWithoutPageCount({ rows, results: 10, page }), {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  });
  const { provider } = createHarness({ fetch });
  const result = await provider.search(
    makeRequest({ limit: 10, upstreamLimit: 10 }),
    makeContext(),
  );
  expect(requests.map((request) => request.url.searchParams.get("pno"))).toEqual(["1", "2"]);
  expect(result.fetchedPages).toBe(2);
});
