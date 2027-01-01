import { expect, test } from "bun:test";
import { capsMaxResults, DEFAULT_CATS, type ResolvedIndexer, type RuntimeConfig } from "./config";
import { createGrabService } from "./grab";
import { createLogger, type Logger, type WritableSink } from "./logger";
import {
  type AggregatorMetrics,
  createAggregatorMetrics,
  createRegistry,
  type MetricsRegistry,
} from "./metrics";
import { type MappedItem, xmlEscape } from "./newznab";
import { createQuotaManager, type QuotaManager, type QuotaTarget } from "./quota";
import { createMemoryQuotaStore, createRedisQuotaStore, type QuotaStore } from "./quota-store";
import {
  buildUpstreamQuery,
  buildUpstreamUrl,
  createSearchService,
  deduplicateItems,
  MAX_UPSTREAM_BODY_BYTES,
  normalizePagination,
  normalizeTitle,
  SearchParamError,
  type SearchParams,
  type SearchService,
  sortItems,
} from "./search";
import { createUpstreamClient, type UpstreamClient } from "./upstream-client";

const CLIENT_KEY = "client-key";
const GRAB_SECRET = "grab-secret-that-is-at-least-32-characters-long";

interface FeedItem {
  title: string;
  guid?: string;
  comments?: string;
  pubDate?: string;
  size?: string;
  enclosureUrl?: string;
  enclosureType?: string;
  enclosureLength?: string;
  attrs?: Array<{ name: string; value: string }>;
}

function rssFeed(items: FeedItem[], baseUrl: string): string {
  const rendered = items
    .map((item, index) => {
      const parts: string[] = [`<title>${xmlEscape(item.title)}</title>`];
      if (item.guid !== undefined) {
        parts.push(`<guid isPermaLink="false">${xmlEscape(item.guid)}</guid>`);
      }
      if (item.comments !== undefined) {
        parts.push(`<comments>${xmlEscape(item.comments)}</comments>`);
      }
      if (item.pubDate !== undefined) {
        parts.push(`<pubDate>${xmlEscape(item.pubDate)}</pubDate>`);
      }
      if (item.size !== undefined) {
        parts.push(`<size>${xmlEscape(item.size)}</size>`);
      }
      const enclosureUrl = item.enclosureUrl ?? `${baseUrl}/nzb/${index + 1}`;
      const type = item.enclosureType ?? "application/x-nzb";
      const length = item.enclosureLength ?? item.size ?? "100";
      parts.push(
        `<enclosure url="${xmlEscape(enclosureUrl)}" length="${xmlEscape(length)}" type="${xmlEscape(type)}"/>`,
      );
      for (const attr of item.attrs ?? []) {
        parts.push(
          `<newznab:attr name="${xmlEscape(attr.name)}" value="${xmlEscape(attr.value)}"/>`,
        );
      }
      return `<item>${parts.join("")}</item>`;
    })
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><title>Upstream</title>${rendered}</channel></rss>`;
}

function rssFeedWithResponse(
  items: FeedItem[],
  baseUrl: string,
  offset: number,
  total: number,
): string {
  const response = `<newznab:response offset="${offset}" total="${total}"/>`;
  return rssFeed(items, baseUrl).replace("</channel>", `${response}</channel>`);
}

function pagedFeedItems(
  origin: string,
  offset: number,
  count: number,
  prefix = "Paged.Item",
): FeedItem[] {
  return Array.from({ length: count }, (_, index) => {
    const absoluteIndex = offset + index;
    return {
      title: `${prefix}.${absoluteIndex}`,
      guid: `${prefix}-guid-${absoluteIndex}`,
      size: String(1000 + absoluteIndex),
      pubDate: "Mon, 01 Jan 2024 00:00:00 GMT",
      enclosureUrl: `${origin}/nzb/${encodeURIComponent(prefix)}-${absoluteIndex}`,
    };
  });
}

function makeIndexer(url: string, overrides: Partial<ResolvedIndexer> = {}): ResolvedIndexer {
  return {
    name: "alpha",
    url,
    apiPath: "/api",
    enabled: true,
    timeoutMs: 1000,
    userAgent: "SearchAgent/1.0",
    proxyUrl: undefined,
    priority: 100,
    catMode: "passthrough",
    catMap: undefined,
    grabHosts: [],
    maxUpstreamLimit: 1000,
    apiKey: "upstream-alpha-key",
    ...overrides,
  };
}

function makeConfig(
  indexers: ResolvedIndexer[],
  aggregatorOverrides: Partial<RuntimeConfig["aggregator"]> = {},
): RuntimeConfig {
  return {
    server: { port: 8080, publicBaseUrl: "https://nzb.example.com", name: "Test Aggregator" },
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

interface TestServer {
  server: { stop(closeActiveConnections?: boolean): void };
  origin: string;
  requests: string[];
}

function startServer(handler: (req: Request) => Response | Promise<Response>): TestServer {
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface Harness {
  service: SearchService;
  registry: MetricsRegistry;
  upstream: UpstreamClient;
  rawLogs: () => string;
  config: RuntimeConfig;
}

function createHarness(config: RuntimeConfig, now?: () => number): Harness {
  let buffer = "";
  const sink: WritableSink = {
    write(chunk: string) {
      buffer += chunk;
      return true;
    },
  };
  const logger = createLogger("debug", sink);
  const registry = createRegistry();
  const metrics = createAggregatorMetrics(registry);
  const upstream = createUpstreamClient({ metrics, logger });
  const service = createSearchService({ config, metrics, logger, upstream, now });
  return { service, registry, upstream, rawLogs: () => buffer, config };
}

function mapParams(entries: Record<string, string>): SearchParams {
  return entries as SearchParams;
}

test("normalizeTitle unicode-lowercases and normalizes separators", () => {
  expect(normalizeTitle("Movie.A.2024.1080p")).toBe("movie a 2024 1080p");
  expect(normalizeTitle("movie a 2024 1080p")).toBe("movie a 2024 1080p");
  expect(normalizeTitle("  ---  ")).toBe("");
  expect(normalizeTitle("ÜBER.Film")).toBe("über film");
  expect(normalizeTitle("Movie—2024")).toBe("movie 2024");
});

test("pagination defaults, clamping, widened limit, and invalid values", () => {
  expect(normalizePagination({}, 1000)).toEqual({
    offset: 0,
    limit: 100,
    upstreamLimit: 100,
    skipUpstream: false,
  });
  expect(normalizePagination({ offset: "20", limit: "10" }, 1000)).toEqual({
    offset: 20,
    limit: 10,
    upstreamLimit: 30,
    skipUpstream: false,
  });
  expect(normalizePagination({ offset: "100", limit: "10" }, 100)).toEqual({
    offset: 100,
    limit: 0,
    upstreamLimit: 0,
    skipUpstream: true,
  });
  expect(normalizePagination({ offset: "20", limit: "100" }, 100)).toEqual({
    offset: 20,
    limit: 80,
    upstreamLimit: 100,
    skipUpstream: false,
  });
  expect(normalizePagination({ limit: "500" }, 100)).toEqual({
    offset: 0,
    limit: 100,
    upstreamLimit: 100,
    skipUpstream: false,
  });

  for (const bad of [
    { limit: "-5" },
    { limit: "abc" },
    { limit: "1.5" },
    { limit: "" },
    { offset: "-1" },
    { offset: "abc" },
    { offset: "1.5" },
    { limit: -1 },
    { offset: 1.2 },
  ]) {
    expect(() => normalizePagination(bad, 100)).toThrow(SearchParamError);
  }
  expect(() => normalizePagination({ limit: "10" }, 100)).not.toThrow();
});

test("buildUpstreamQuery applies allowlist, defaults, catMap, strip, extended=1, widened limit, offset=0", () => {
  const params = mapParams({
    t: "tvsearch",
    q: "show",
    imdbid: "tt1",
    tmdbid: "123",
    tvdbid: "456",
    season: "2",
    ep: "3",
    year: "2024",
    cat: "2000,5000",
    extended: "0",
    apikey: "caller-key",
    foo: "bar",
  });
  const alpha: Pick<ResolvedIndexer, "catMode" | "catMap"> = {
    catMode: "passthrough",
    catMap: { "2000": "2040" },
  };
  const query = buildUpstreamQuery(params, alpha, {
    maxResults: 1000,
    defaultCats: DEFAULT_CATS,
  });
  expect(Array.from(query.keys())[0]).toBe("t");
  expect(query.get("t")).toBe("tvsearch");
  expect(query.get("q")).toBe("show");
  expect(query.get("imdbid")).toBe("tt1");
  expect(query.get("tmdbid")).toBe("123");
  expect(query.get("tvdbid")).toBe("456");
  expect(query.get("season")).toBe("2");
  expect(query.get("ep")).toBe("3");
  expect(query.get("year")).toBe("2024");
  expect(query.get("cat")).toBe("2040,5000");
  expect(query.get("extended")).toBe("1");
  expect(query.get("limit")).toBe("100");
  expect(query.get("offset")).toBe("0");
  expect(query.has("apikey")).toBe(false);
  expect(query.has("foo")).toBe(false);

  const beta: Pick<ResolvedIndexer, "catMode" | "catMap"> = {
    catMode: "passthrough",
    catMap: undefined,
  };
  expect(
    buildUpstreamQuery(params, beta, { maxResults: 1000, defaultCats: DEFAULT_CATS }).get("cat"),
  ).toBe("2000,5000");

  const omittedCat = mapParams({ q: "show" });
  const omittedCatQuery = buildUpstreamQuery(omittedCat, beta, {
    maxResults: 1000,
    defaultCats: DEFAULT_CATS,
  });
  expect(omittedCatQuery.get("cat")).toBe(DEFAULT_CATS);
  expect(omittedCatQuery.get("t")).toBe("search");

  const strip: Pick<ResolvedIndexer, "catMode" | "catMap"> = {
    catMode: "strip",
    catMap: { "2000": "2040" },
  };
  const stripQuery = buildUpstreamQuery(mapParams({ cat: "2000", limit: "10" }), strip, {
    maxResults: 1000,
    defaultCats: DEFAULT_CATS,
  });
  expect(stripQuery.has("cat")).toBe(false);
  expect(stripQuery.get("extended")).toBe("1");
  expect(stripQuery.get("limit")).toBe("10");
  expect(stripQuery.get("offset")).toBe("0");

  const stripDefault = buildUpstreamQuery(omittedCat, strip, {
    maxResults: 1000,
    defaultCats: DEFAULT_CATS,
  });
  expect(stripDefault.has("cat")).toBe(false);

  const widened = buildUpstreamQuery(mapParams({ offset: "20", limit: "10" }), beta, {
    maxResults: 1000,
    defaultCats: DEFAULT_CATS,
  });
  expect(widened.get("limit")).toBe("30");
  expect(widened.get("offset")).toBe("0");

  const emptyParams = buildUpstreamQuery(
    mapParams({ t: "tvsearch", q: "", season: "", ep: "", limit: "10" }),
    beta,
    { maxResults: 1000, defaultCats: DEFAULT_CATS },
  );
  expect(emptyParams.get("t")).toBe("tvsearch");
  expect(emptyParams.has("q")).toBe(false);
  expect(emptyParams.has("season")).toBe(false);
  expect(emptyParams.has("ep")).toBe(false);
});

test("buildUpstreamUrl uses configured origin and apiPath without caller query", () => {
  const indexer = makeIndexer("https://alpha.example", { apiPath: "/custom/api" });
  const url = buildUpstreamUrl(
    mapParams({ t: "movie", q: "matrix", apikey: "caller-key" }),
    indexer,
    {
      maxResults: 1000,
      defaultCats: DEFAULT_CATS,
    },
  );
  expect(url.origin).toBe("https://alpha.example");
  expect(url.pathname).toBe("/custom/api");
  expect(url.searchParams.get("t")).toBe("movie");
  expect(url.searchParams.get("q")).toBe("matrix");
  expect(url.searchParams.get("apikey")).toBeNull();
  expect(url.searchParams.get("extended")).toBe("1");
});

test("parallel fan-out queries all enabled indexers concurrently and skips disabled ones", async () => {
  const servers = [0, 1, 2].map((index) =>
    startServer(async (req) => {
      await sleep(100);
      const origin = new URL(req.url).origin;
      return new Response(
        rssFeed(
          [
            {
              title: `Item ${index}`,
              guid: `guid-${index}`,
              size: "1000",
              enclosureUrl: `${origin}/nzb/${index}`,
            },
          ],
          origin,
        ),
      );
    }),
  );
  const disabledServer = startServer(() => new Response("should not be called"));
  try {
    const indexers = [
      makeIndexer(servers[0].origin, { name: "alpha" }),
      makeIndexer(servers[1].origin, { name: "beta" }),
      makeIndexer(servers[2].origin, { name: "gamma" }),
      makeIndexer(disabledServer.origin, { name: "delta", enabled: false }),
    ];
    const harness = createHarness(makeConfig(indexers));
    const started = Date.now();
    const result = await harness.service.search(
      {},
      {
        publicOrigin: "https://nzb.example.com",
        callerKey: CLIENT_KEY,
      },
    );
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(260);
    expect(servers.every((server) => server.requests.length === 1)).toBe(true);
    expect(disabledServer.requests).toHaveLength(0);
    expect(result.total).toBe(3);
  } finally {
    for (const server of servers) {
      server.server.stop(true);
    }
    disabledServer.server.stop(true);
  }
});

test("per-indexer API path is honoured and default pagination/limits are forwarded", async () => {
  let server: TestServer | undefined;
  server = startServer((req) => {
    const origin = new URL(req.url).origin;
    return new Response(
      rssFeed([{ title: "Item", guid: "g1", size: "10", enclosureUrl: `${origin}/nzb/1` }], origin),
    );
  });
  try {
    const indexer = makeIndexer(server.origin, { apiPath: "/custom/api" });
    const harness = createHarness(makeConfig([indexer]));
    const result = await harness.service.search(
      {},
      {
        publicOrigin: "https://nzb.example.com",
        callerKey: CLIENT_KEY,
      },
    );
    expect(result.items).toHaveLength(1);
    expect(result.offset).toBe(0);
    expect(result.total).toBe(1);
    expect(server.requests).toHaveLength(1);
    const received = new URL(server.requests[0]);
    expect(received.pathname).toBe("/custom/api");
    expect(received.searchParams.get("limit")).toBe("100");
    expect(received.searchParams.get("offset")).toBe("0");
    expect(received.searchParams.get("cat")).toBe(DEFAULT_CATS);
    expect(received.searchParams.get("extended")).toBe("1");
    expect(received.searchParams.get("apikey")).toBe("upstream-alpha-key");
  } finally {
    server.server.stop(true);
  }
});

test("supported parameters are forwarded with extended=1 and caller key/unknown params are not", async () => {
  let server: TestServer | undefined;
  server = startServer((req) => {
    const origin = new URL(req.url).origin;
    return new Response(
      rssFeed(
        [{ title: "Show S02E03", guid: "g1", size: "10", enclosureUrl: `${origin}/nzb/1` }],
        origin,
      ),
    );
  });
  try {
    const indexer = makeIndexer(server.origin, { apiKey: "upstream-alpha-key" });
    const harness = createHarness(makeConfig([indexer]));
    await harness.service.search(
      mapParams({
        q: "show",
        tvdbid: "123",
        season: "2",
        ep: "3",
        cat: "5000",
        year: "2024",
        extended: "0",
        apikey: "client-key",
        foo: "bar",
      }),
      { publicOrigin: "https://nzb.example.com", callerKey: "client-key" },
    );
    const received = new URL(server.requests[0]);
    expect(received.searchParams.get("q")).toBe("show");
    expect(received.searchParams.get("tvdbid")).toBe("123");
    expect(received.searchParams.get("season")).toBe("2");
    expect(received.searchParams.get("ep")).toBe("3");
    expect(received.searchParams.get("cat")).toBe("5000");
    expect(received.searchParams.get("year")).toBe("2024");
    expect(received.searchParams.get("extended")).toBe("1");
    expect(received.searchParams.get("apikey")).toBe("upstream-alpha-key");
    expect(server.requests[0]).not.toContain("client-key");
    expect(server.requests[0]).not.toContain("foo=bar");
    expect(server.requests[0]).not.toContain("extended=0");
  } finally {
    server.server.stop(true);
  }
});

test("client search type t is forwarded to upstream indexers for movie, tvsearch, and search", async () => {
  const server = startServer((req) => {
    const origin = new URL(req.url).origin;
    return new Response(
      rssFeed([{ title: "Item", guid: "g1", size: "10", enclosureUrl: `${origin}/nzb/1` }], origin),
    );
  });
  try {
    const indexer = makeIndexer(server.origin, { apiKey: "upstream-alpha-key" });
    const harness = createHarness(makeConfig([indexer]));
    for (const t of ["movie", "tvsearch", "search"]) {
      await harness.service.search(mapParams({ t, q: "query" }), {
        publicOrigin: "https://nzb.example.com",
        callerKey: CLIENT_KEY,
      });
      const received = new URL(server.requests[server.requests.length - 1]);
      expect(received.searchParams.get("t")).toBe(t);
      expect(received.searchParams.get("apikey")).toBe("upstream-alpha-key");
    }
    expect(server.requests).toHaveLength(3);
  } finally {
    server.server.stop(true);
  }
});

test("production failure fixture: missing t yields Newznab error 200 and valid RSS when t is present", async () => {
  const errorBody =
    '<?xml version="1.0" encoding="UTF-8"?>\n<error code="200" description="Missing parameter"/>\n';
  const server = startServer((req) => {
    const url = new URL(req.url);
    if (url.searchParams.get("t") === null) {
      return new Response(errorBody, {
        status: 200,
        headers: { "Content-Type": "application/xml" },
      });
    }
    const origin = url.origin;
    return new Response(
      rssFeed(
        [
          {
            title: "Ubuntu.ISO",
            guid: "ubuntu-guid",
            size: "100",
            enclosureUrl: `${origin}/nzb/ubuntu`,
          },
        ],
        origin,
      ),
      { status: 200, headers: { "Content-Type": "application/xml" } },
    );
  });
  try {
    const indexer = makeIndexer(server.origin);
    const harness = createHarness(makeConfig([indexer]));
    const result = await harness.service.search(mapParams({ t: "search", q: "ubuntu" }), {
      publicOrigin: "https://nzb.example.com",
      callerKey: CLIENT_KEY,
    });
    expect(result.items.map((item) => item.title)).toEqual(["Ubuntu.ISO"]);
    expect(
      harness.registry.get("aggregator_indexer_errors_total", ["alpha", "invalid_response"]),
    ).toBeUndefined();
  } finally {
    server.server.stop(true);
  }
});

test("upstream Newznab error root is invalid_response and logs diagnostics without secrets", async () => {
  const errorBody =
    '<?xml version="1.0" encoding="UTF-8"?>\n<error code="200" description="Missing parameter"/>\n';
  const server = startServer(
    () =>
      new Response(errorBody, {
        status: 200,
        headers: { "Content-Type": "application/xml; charset=utf-8" },
      }),
  );
  try {
    const indexer = makeIndexer(server.origin, { apiKey: "upstream-alpha-secret" });
    const harness = createHarness(makeConfig([indexer]));
    const result = await harness.service.search(
      mapParams({ t: "search", q: "ubuntu", apikey: "caller-secret-key" }),
      { publicOrigin: "https://nzb.example.com", callerKey: "caller-secret-key" },
    );
    expect(result.items).toHaveLength(0);
    expect(
      harness.registry.get("aggregator_indexer_errors_total", ["alpha", "invalid_response"]),
    ).toBe(1);
    const logs = harness.rawLogs();
    const lines = logs
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const warning = lines.find((line) => line.msg === "upstream search response invalid");
    expect(warning).toBeDefined();
    expect(warning?.indexer).toBe("alpha");
    expect(warning?.reason).toBe("invalid_response");
    expect(warning?.status).toBe(200);
    expect(warning?.contentType).toBe("application/xml; charset=utf-8");
    expect(warning?.bodyBytes).toBe(Buffer.byteLength(errorBody));
    expect(typeof warning?.elapsedMs).toBe("number");
    expect(warning?.upstreamCode).toBe("200");
    expect(warning?.upstreamDescription).toBe("Missing parameter");
    expect(String(warning?.detail)).toContain("200");
    expect(String(warning?.detail)).toContain("Missing parameter");
    expect(logs).not.toContain("upstream-alpha-secret");
    expect(logs).not.toContain("caller-secret-key");
    expect(logs).not.toContain("/api?");
    expect(logs).not.toContain("apikey");
    expect(logs).not.toContain("cookie");
    expect(logs).not.toContain("proxy");
  } finally {
    server.server.stop(true);
  }
});

test("malformed upstream XML log carries parser detail and response metadata", async () => {
  const garbledBody = "<rss><channel><item></rss>";
  const server = startServer(
    () =>
      new Response(garbledBody, {
        status: 200,
        headers: { "Content-Type": "text/xml" },
      }),
  );
  try {
    const indexer = makeIndexer(server.origin);
    const harness = createHarness(makeConfig([indexer]));
    await harness.service.search(mapParams({ t: "search", q: "x" }), {
      publicOrigin: "https://nzb.example.com",
      callerKey: CLIENT_KEY,
    });
    const lines = harness
      .rawLogs()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const warning = lines.find((line) => line.msg === "upstream search response invalid");
    expect(warning?.detail).toBe("Upstream XML is malformed: <rss><channel><item></rss>");
    expect(warning?.status).toBe(200);
    expect(warning?.contentType).toBe("text/xml");
    expect(warning?.bodyBytes).toBe(Buffer.byteLength(garbledBody));
    expect(typeof warning?.elapsedMs).toBe("number");
  } finally {
    server.server.stop(true);
  }
});

test("HTML 200 response (Cloudflare challenge) logs sanitized diagnostics without secrets", async () => {
  const htmlBody =
    '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>apikey=upstream-alpha-secret&token=abcdefghijklmnopqrstuvwxyz123456 <a href="https://api.althub.co.za/api?t=search&apikey=upstream-alpha-secret">retry</a></body></html>';
  const server = startServer(
    () =>
      new Response(htmlBody, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      }),
  );
  try {
    const indexer = makeIndexer(server.origin, { apiKey: "upstream-alpha-secret" });
    const harness = createHarness(makeConfig([indexer]));
    const result = await harness.service.search(
      mapParams({ t: "search", q: "x", apikey: "caller-secret-key" }),
      { publicOrigin: "https://nzb.example.com", callerKey: "caller-secret-key" },
    );
    expect(result).toEqual({
      items: [],
      offset: 0,
      total: 0,
      outcomes: [
        {
          indexer: "alpha",
          status: "error",
          items: 0,
          reason: "invalid_response",
          fetchedPages: 0,
        },
      ],
    });
    expect(
      harness.registry.get("aggregator_indexer_errors_total", ["alpha", "invalid_response"]),
    ).toBe(1);
    const lines = harness
      .rawLogs()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const warning = lines.find((line) => line.msg === "upstream search response invalid");
    expect(warning).toBeDefined();
    expect(warning?.indexer).toBe("alpha");
    expect(warning?.reason).toBe("invalid_response");
    expect(warning?.status).toBe(200);
    expect(warning?.contentType).toBe("text/html; charset=utf-8");
    expect(warning?.bodyBytes).toBe(Buffer.byteLength(htmlBody));
    expect(typeof warning?.elapsedMs).toBe("number");
    expect(String(warning?.detail)).toContain("Just a moment");
    expect(String(warning?.detail)).toContain("[REDACTED]");
    const logs = harness.rawLogs();
    expect(logs).not.toContain("upstream-alpha-secret");
    expect(logs).not.toContain("caller-secret-key");
    expect(logs).not.toContain("abcdefghijklmnopqrstuvwxyz123456");
    expect(logs).not.toContain("apikey=");
    expect(logs).not.toContain("token=");
  } finally {
    server.server.stop(true);
  }
});

test("Newznab auth and quota error roots log upstream rejected request with code and description", async () => {
  const cases = [
    ["100", "Incorrect user credentials", "upstream rejected request"],
    ["102", "Insufficient privileges", "upstream rejected request"],
    ["200", "Missing parameter", "upstream search response invalid"],
  ] as const;
  for (const [code, description, expectedMessage] of cases) {
    const errorBody = `<?xml version="1.0" encoding="UTF-8"?>\n<error code="${code}" description="${description}"/>\n`;
    const server = startServer(
      () =>
        new Response(errorBody, {
          status: 200,
          headers: { "Content-Type": "text/xml" },
        }),
    );
    try {
      const harness = createHarness(makeConfig([makeIndexer(server.origin)]));
      await harness.service.search(mapParams({ t: "search", q: "x" }), {
        publicOrigin: "https://nzb.example.com",
        callerKey: CLIENT_KEY,
      });
      const lines = harness
        .rawLogs()
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const warning = lines.find((line) => line.msg === expectedMessage);
      expect(warning).toBeDefined();
      expect(warning?.indexer).toBe("alpha");
      expect(warning?.reason).toBe("invalid_response");
      expect(warning?.status).toBe(200);
      expect(warning?.upstreamCode).toBe(code);
      expect(warning?.upstreamDescription).toBe(description);
      expect(String(warning?.detail)).toContain(code);
      expect(String(warning?.detail)).toContain(description);
      expect(
        harness.registry.get("aggregator_indexer_errors_total", ["alpha", "invalid_response"]),
      ).toBe(1);
    } finally {
      server.server.stop(true);
    }
  }
});

test("valid RSS with zero items is a success with zero results", async () => {
  const emptyFeed = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/">
  <channel>
    <title>Upstream</title>
    <newznab:response offset="0" total="0" />
  </channel>
</rss>`;
  const server = startServer(
    () => new Response(emptyFeed, { status: 200, headers: { "Content-Type": "text/xml" } }),
  );
  try {
    const harness = createHarness(makeConfig([makeIndexer(server.origin)]));
    const result = await harness.service.search(mapParams({ t: "search", q: "nothing" }), {
      publicOrigin: "https://nzb.example.com",
      callerKey: CLIENT_KEY,
    });
    expect(result).toEqual({
      items: [],
      offset: 0,
      total: 0,
      outcomes: [
        {
          indexer: "alpha",
          status: "success",
          items: 0,
          fetchedPages: 1,
          upstreamTotal: 0,
        },
      ],
    });
    expect(
      harness.registry.get("aggregator_indexer_errors_total", ["alpha", "invalid_response"]),
    ).toBeUndefined();
    expect(harness.registry.get("aggregator_indexer_requests_total", ["alpha", "success"])).toBe(1);
    expect(harness.rawLogs()).not.toContain("invalid_response");
  } finally {
    server.server.stop(true);
  }
});

test("alternate-host enclosures are dropped with an aggregated warn unless grabHosts allows them", async () => {
  const server = startServer((req) => {
    const origin = new URL(req.url).origin;
    return new Response(
      rssFeed(
        [
          {
            title: "Hosted.Elsewhere",
            guid: "alt-1",
            size: "10",
            enclosureUrl: "https://downloads.alpha.example/nzb/alt-1",
          },
          {
            title: "Origin.Item",
            guid: "orig-1",
            size: "10",
            enclosureUrl: `${origin}/nzb/orig-1`,
          },
        ],
        origin,
      ),
    );
  });
  try {
    const strict = createHarness(makeConfig([makeIndexer(server.origin)]));
    const strictResult = await strict.service.search(mapParams({ t: "search", q: "x" }), {
      publicOrigin: "https://nzb.example.com",
      callerKey: CLIENT_KEY,
    });
    expect(strictResult.items.map((item) => item.title)).toEqual(["Origin.Item"]);
    expect(
      strict.registry.get("aggregator_indexer_errors_total", ["alpha", "invalid_response"]),
    ).toBeUndefined();
    const strictLines = strict
      .rawLogs()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const dropLine = strictLines.find(
      (line) => line.msg === "upstream search items dropped" && line.droppedItems === 1,
    );
    expect(dropLine).toBeDefined();
    expect(dropLine?.firstEnclosureHost).toBe("downloads.alpha.example");
    expect(dropLine?.reason).toBeUndefined();

    const allowed = createHarness(
      makeConfig([makeIndexer(server.origin, { grabHosts: ["downloads.alpha.example"] })]),
    );
    const allowedResult = await allowed.service.search(mapParams({ t: "search", q: "x" }), {
      publicOrigin: "https://nzb.example.com",
      callerKey: CLIENT_KEY,
    });
    expect(allowedResult.items.map((item) => item.title).sort()).toEqual([
      "Hosted.Elsewhere",
      "Origin.Item",
    ]);
    const alt = allowedResult.items.find((item) => item.title === "Hosted.Elsewhere");
    expect(alt).toBeDefined();
    const token = new URL(String(alt?.enclosureUrl)).searchParams.get("guid") ?? "";
    const payload = JSON.parse(
      Buffer.from(token.split(".")[0], "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    expect(payload.url).toBe("https://downloads.alpha.example/nzb/alt-1");
    const allowedRawLogs = allowed.rawLogs().trim();
    const allowedLines =
      allowedRawLogs.length === 0
        ? []
        : allowedRawLogs.split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(allowedLines.some((line) => line.msg === "upstream search items dropped")).toBe(false);
  } finally {
    server.server.stop(true);
  }
});

test("all items dropped for an unreachable enclosure host is a warn, not invalid_response", async () => {
  const server = startServer((req) => {
    const origin = new URL(req.url).origin;
    return new Response(
      rssFeed(
        [
          {
            title: "Only.Foreign.Host",
            guid: "alt-1",
            size: "10",
            enclosureUrl: "https://downloads.other.example/nzb/alt-1",
          },
        ],
        origin,
      ),
    );
  });
  try {
    const harness = createHarness(makeConfig([makeIndexer(server.origin)]));
    const result = await harness.service.search(mapParams({ t: "search", q: "x" }), {
      publicOrigin: "https://nzb.example.com",
      callerKey: CLIENT_KEY,
    });
    expect(result).toEqual({
      items: [],
      offset: 0,
      total: 0,
      outcomes: [{ indexer: "alpha", status: "success", items: 0, fetchedPages: 1 }],
    });
    expect(
      harness.registry.get("aggregator_indexer_errors_total", ["alpha", "invalid_response"]),
    ).toBeUndefined();
    expect(harness.rawLogs()).not.toContain("invalid_response");
    const lines = harness
      .rawLogs()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const dropLine = lines.find((line) => line.msg === "upstream search items dropped");
    expect(dropLine?.droppedItems).toBe(1);
    expect(dropLine?.firstEnclosureHost).toBe("downloads.other.example");
  } finally {
    server.server.stop(true);
  }
});

test("per-indexer maxUpstreamLimit caps the upstream limit sent to that indexer", async () => {
  const server = startServer((req) => {
    const origin = new URL(req.url).origin;
    return new Response(
      rssFeed([{ title: "Item", guid: "g1", size: "10", enclosureUrl: `${origin}/nzb/1` }], origin),
    );
  });
  try {
    const indexer = makeIndexer(server.origin, { maxUpstreamLimit: 25 });
    const harness = createHarness(makeConfig([indexer]));
    await harness.service.search(mapParams({ t: "search", q: "x", limit: "1000" }), {
      publicOrigin: "https://nzb.example.com",
      callerKey: CLIENT_KEY,
    });
    const received = new URL(server.requests[0]);
    expect(received.searchParams.get("limit")).toBe("25");
    expect(received.searchParams.get("offset")).toBe("0");
  } finally {
    server.server.stop(true);
  }
});

test("catMap and strip modes are honoured end-to-end", async () => {
  const makeFeedServer = () =>
    startServer((req) => {
      const origin = new URL(req.url).origin;
      return new Response(
        rssFeed(
          [{ title: "Item", guid: "g1", size: "10", enclosureUrl: `${origin}/nzb/1` }],
          origin,
        ),
      );
    });
  const alphaServer = makeFeedServer();
  const betaServer = makeFeedServer();
  try {
    const alpha = makeIndexer(alphaServer.origin, {
      name: "alpha",
      catMap: { "2000": "2040" },
    });
    const beta = makeIndexer(betaServer.origin, { name: "beta" });
    const harness = createHarness(makeConfig([alpha, beta]));
    await harness.service.search(mapParams({ cat: "2000,5000" }), {
      publicOrigin: "https://nzb.example.com",
      callerKey: CLIENT_KEY,
    });
    expect(new URL(alphaServer.requests[0]).searchParams.get("cat")).toBe("2040,5000");
    expect(new URL(betaServer.requests[0]).searchParams.get("cat")).toBe("2000,5000");

    const stripServer = makeFeedServer();
    try {
      const stripIndexer = makeIndexer(stripServer.origin, {
        name: "strip",
        catMode: "strip",
        catMap: { "2000": "2040" },
      });
      const stripHarness = createHarness(makeConfig([stripIndexer]));
      await stripHarness.service.search(mapParams({ cat: "2000" }), {
        publicOrigin: "https://nzb.example.com",
        callerKey: CLIENT_KEY,
      });
      expect(new URL(stripServer.requests[0]).searchParams.has("cat")).toBe(false);
    } finally {
      stripServer.server.stop(true);
    }
  } finally {
    alphaServer.server.stop(true);
    betaServer.server.stop(true);
  }
});

test("offset beyond maxResults skips upstream calls and returns empty result", async () => {
  const server = startServer(() => new Response("should not be called"));
  try {
    const indexer = makeIndexer(server.origin);
    const harness = createHarness(makeConfig([indexer], { maxResults: 100 }));
    const result = await harness.service.search(
      { offset: "100", limit: "10" },
      {
        publicOrigin: "https://nzb.example.com",
        callerKey: CLIENT_KEY,
      },
    );
    expect(result).toEqual({ items: [], offset: 100, total: 0, outcomes: [] });
    expect(server.requests).toHaveLength(0);
    expect(harness.registry.get("aggregator_searches_total")).toBe(1);
    expect(harness.registry.get("aggregator_search_duration_seconds")).toBe(1);
  } finally {
    server.server.stop(true);
  }
});

test("wide offset widens upstream limit to min(offset + limit, maxResults)", async () => {
  const server = startServer((req) => {
    const origin = new URL(req.url).origin;
    return new Response(
      rssFeed(
        Array.from({ length: 30 }, (_, index) => ({
          title: `Item ${index}`,
          guid: `g-${index}`,
          pubDate: `Mon, 01 Jan 2024 00:${String(index).padStart(2, "0")}:00 GMT`,
          size: "1000",
          enclosureUrl: `${origin}/nzb/${index}`,
        })),
        origin,
      ),
    );
  });
  try {
    const indexer = makeIndexer(server.origin);
    const harness = createHarness(makeConfig([indexer], { maxResults: 1000 }));
    await harness.service.search(
      { offset: "20", limit: "10" },
      {
        publicOrigin: "https://nzb.example.com",
        callerKey: CLIENT_KEY,
      },
    );
    const received = new URL(server.requests[0]);
    expect(received.searchParams.get("offset")).toBe("0");
    expect(received.searchParams.get("limit")).toBe("30");
  } finally {
    server.server.stop(true);
  }
});

test("invalid pagination rejects with SearchParamError before upstream calls", async () => {
  const server = startServer(() => new Response("should not be called"));
  try {
    const indexer = makeIndexer(server.origin);
    const harness = createHarness(makeConfig([indexer]));
    await expect(
      harness.service.search(
        { limit: "-5" },
        {
          publicOrigin: "https://nzb.example.com",
          callerKey: CLIENT_KEY,
        },
      ),
    ).rejects.toBeInstanceOf(SearchParamError);
    expect(server.requests).toHaveLength(0);
    expect(harness.registry.get("aggregator_searches_total")).toBe(0);
  } finally {
    server.server.stop(true);
  }
});

test("per-indexer timeout isolates a slow indexer without blocking fast results", async () => {
  const slow = startServer(() => new Promise<Response>(() => {}));
  const fast = startServer((req) => {
    const origin = new URL(req.url).origin;
    return new Response(
      rssFeed(
        [{ title: "Fast", guid: "fast-guid", size: "10", enclosureUrl: `${origin}/nzb/fast` }],
        origin,
      ),
    );
  });
  try {
    const indexers = [
      makeIndexer(slow.origin, { name: "slow", timeoutMs: 120 }),
      makeIndexer(fast.origin, { name: "fast", timeoutMs: 1000 }),
    ];
    const harness = createHarness(makeConfig(indexers));
    const started = Date.now();
    const result = await harness.service.search(
      {},
      {
        publicOrigin: "https://nzb.example.com",
        callerKey: CLIENT_KEY,
      },
    );
    expect(Date.now() - started).toBeLessThan(500);
    expect(result.items.map((item) => item.title)).toEqual(["Fast"]);
    expect(harness.registry.get("aggregator_indexer_errors_total", ["slow", "timeout"])).toBe(1);
    expect(harness.registry.get("aggregator_indexer_requests_total", ["slow", "timeout"])).toBe(1);
    expect(harness.registry.get("aggregator_indexer_requests_total", ["fast", "success"])).toBe(1);
    expect(harness.registry.get("aggregator_active_upstream_requests", ["slow"])).toBe(0);
    expect(harness.registry.get("aggregator_active_upstream_requests", ["fast"])).toBe(0);
  } finally {
    slow.server.stop(true);
    fast.server.stop(true);
  }
});

test("global search timeout bounds an indexer without a per-indexer override", async () => {
  const stall = startServer(() => new Promise<Response>(() => {}));
  try {
    const indexer = makeIndexer(stall.origin, { timeoutMs: 120 });
    const harness = createHarness(makeConfig([indexer], { searchTimeoutMs: 120 }));
    const started = Date.now();
    const result = await harness.service.search(
      {},
      {
        publicOrigin: "https://nzb.example.com",
        callerKey: CLIENT_KEY,
      },
    );
    expect(Date.now() - started).toBeLessThan(500);
    expect(result.items).toHaveLength(0);
    expect(harness.registry.get("aggregator_indexer_errors_total", ["alpha", "timeout"])).toBe(1);
  } finally {
    stall.server.stop(true);
  }
});

test("timeout stays armed during upstream body read and isolates the stalled indexer", async () => {
  const encoder = new TextEncoder();
  const slowBody = startServer(() => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("<?xml"));
      },
    });
    return new Response(stream, { status: 200 });
  });
  const healthy = startServer((req) => {
    const origin = new URL(req.url).origin;
    return new Response(
      rssFeed(
        [{ title: "Healthy", guid: "h1", size: "10", enclosureUrl: `${origin}/nzb/h` }],
        origin,
      ),
    );
  });
  try {
    const indexers = [
      makeIndexer(slowBody.origin, { name: "slowbody", timeoutMs: 90 }),
      makeIndexer(healthy.origin, { name: "healthy", timeoutMs: 1000 }),
    ];
    const harness = createHarness(makeConfig(indexers));
    const result = await harness.service.search(
      {},
      {
        publicOrigin: "https://nzb.example.com",
        callerKey: CLIENT_KEY,
      },
    );
    expect(result.items.map((item) => item.title)).toEqual(["Healthy"]);
    expect(harness.registry.get("aggregator_indexer_errors_total", ["slowbody", "timeout"])).toBe(
      1,
    );
    expect(harness.registry.get("aggregator_indexer_requests_total", ["slowbody", "timeout"])).toBe(
      1,
    );
    expect(harness.registry.get("aggregator_active_upstream_requests", ["slowbody"])).toBe(0);
  } finally {
    slowBody.server.stop(true);
    healthy.server.stop(true);
  }
});

test("client disconnect aborts in-flight upstream searches", async () => {
  const slow = startServer(() => new Promise<Response>(() => {}));
  try {
    const indexer = makeIndexer(slow.origin, { timeoutMs: 5000 });
    const harness = createHarness(makeConfig([indexer]));
    const controller = new AbortController();
    const pending = harness.service.search(
      {},
      {
        publicOrigin: "https://nzb.example.com",
        callerKey: CLIENT_KEY,
        signal: controller.signal,
      },
    );
    setTimeout(() => controller.abort(), 40);
    const started = Date.now();
    const result = await pending;
    expect(Date.now() - started).toBeLessThan(600);
    expect(result.items).toHaveLength(0);
    expect(harness.registry.get("aggregator_indexer_requests_total", ["alpha", "error"])).toBe(1);
    expect(
      harness.registry.get("aggregator_indexer_errors_total", ["alpha", "network"]),
    ).toBeUndefined();
    expect(harness.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
  } finally {
    slow.server.stop(true);
  }
});

test("search rejects upstream responses over the 32 MiB body cap as invalid_response", async () => {
  expect(MAX_UPSTREAM_BODY_BYTES).toBe(32 * 1024 * 1024);

  let connections = 0;
  let responded = false;
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open() {
        connections += 1;
      },
      data(socket) {
        if (responded) {
          return;
        }
        responded = true;
        socket.write(
          `HTTP/1.1 200 OK\r\nContent-Type: application/xml\r\nContent-Length: ${MAX_UPSTREAM_BODY_BYTES + 1}\r\n\r\n`,
        );
      },
      close() {},
      error() {},
    },
  });
  try {
    const indexer = makeIndexer(`http://127.0.0.1:${listener.port}`);
    const harness = createHarness(makeConfig([indexer]));
    const result = await harness.service.search(
      {},
      { publicOrigin: "https://nzb.example.com", callerKey: CLIENT_KEY },
    );
    expect(result).toEqual({
      items: [],
      offset: 0,
      total: 0,
      outcomes: [
        {
          indexer: "alpha",
          status: "error",
          items: 0,
          reason: "invalid_response",
          fetchedPages: 0,
        },
      ],
    });
    expect(connections).toBe(1);
    expect(
      harness.registry.get("aggregator_indexer_errors_total", ["alpha", "invalid_response"]),
    ).toBe(1);
    expect(harness.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
  } finally {
    listener.stop(true);
  }

  const chunk = new Uint8Array(1024 * 1024).fill(0x61);
  let pulls = 0;
  const streaming = startServer(
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls += 1;
            controller.enqueue(chunk);
          },
        }),
        { status: 200 },
      ),
  );
  try {
    const indexer = makeIndexer(streaming.origin);
    const harness = createHarness(makeConfig([indexer]));
    const result = await harness.service.search(
      {},
      { publicOrigin: "https://nzb.example.com", callerKey: CLIENT_KEY },
    );
    expect(result).toEqual({
      items: [],
      offset: 0,
      total: 0,
      outcomes: [
        {
          indexer: "alpha",
          status: "error",
          items: 0,
          reason: "invalid_response",
          fetchedPages: 0,
        },
      ],
    });
    expect(pulls).toBeLessThan(100);
    expect(
      harness.registry.get("aggregator_indexer_errors_total", ["alpha", "invalid_response"]),
    ).toBe(1);
    expect(harness.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
  } finally {
    streaming.server.stop(true);
  }
});

test("search follows same-origin redirects and rejects cross-origin redirects without contacting the foreign host", async () => {
  let foreignRequests = 0;
  const foreign = startServer(() => {
    foreignRequests += 1;
    return new Response("evil feed", { status: 200 });
  });
  const sameOrigin = startServer((req) => {
    const url = new URL(req.url);
    if (url.pathname === "/api") {
      return new Response(null, { status: 302, headers: { Location: "/redirected/api" } });
    }
    return new Response(
      rssFeed(
        [
          {
            title: "Same.Origin.Result",
            guid: "same-1",
            size: "10",
            enclosureUrl: `${sameOrigin.origin}/nzb/1`,
          },
        ],
        sameOrigin.origin,
      ),
      { status: 200 },
    );
  });
  const crossOrigin = startServer(() => {
    return new Response(null, {
      status: 302,
      headers: { Location: `${foreign.origin}/evil/feed` },
    });
  });
  try {
    const harness = createHarness(
      makeConfig([
        makeIndexer(sameOrigin.origin, { name: "same" }),
        makeIndexer(crossOrigin.origin, { name: "cross" }),
      ]),
    );
    const result = await harness.service.search(
      {},
      { publicOrigin: "https://nzb.example.com", callerKey: CLIENT_KEY },
    );
    expect(result.items.map((item) => item.title)).toEqual(["Same.Origin.Result"]);
    expect(foreignRequests).toBe(0);
    expect(
      harness.registry.get("aggregator_indexer_errors_total", ["cross", "invalid_response"]),
    ).toBe(1);
    expect(harness.registry.get("aggregator_indexer_requests_total", ["cross", "error"])).toBe(1);
    expect(
      harness.registry.get("aggregator_indexer_requests_total", ["cross", "success"]),
    ).toBeUndefined();
    expect(harness.registry.get("aggregator_indexer_requests_total", ["same", "error"])).toBe(1);
    expect(harness.registry.get("aggregator_indexer_requests_total", ["same", "success"])).toBe(1);
  } finally {
    foreign.server.stop(true);
    sameOrigin.server.stop(true);
    crossOrigin.server.stop(true);
  }
});

test("failure isolation: broken indexer omitted, malformed XML omitted, all failing yields empty success", async () => {
  const healthy = startServer((req) => {
    const origin = new URL(req.url).origin;
    return new Response(
      rssFeed(
        [
          { title: "One", guid: "h1", size: "100", enclosureUrl: `${origin}/nzb/1` },
          { title: "Two", guid: "h2", size: "200", enclosureUrl: `${origin}/nzb/2` },
        ],
        origin,
      ),
    );
  });
  const broken = startServer(() => new Response("<html>503</html>", { status: 503 }));
  const garbled = startServer(() => new Response("<rss><channel><item></rss>", { status: 200 }));
  try {
    const indexers = [
      makeIndexer(healthy.origin, { name: "healthy" }),
      makeIndexer(broken.origin, { name: "broken" }),
      makeIndexer(garbled.origin, { name: "garbled" }),
    ];
    const harness = createHarness(makeConfig(indexers));
    const result = await harness.service.search(
      {},
      {
        publicOrigin: "https://nzb.example.com",
        callerKey: CLIENT_KEY,
      },
    );
    expect(result.total).toBe(2);
    expect(result.items.map((item) => item.title).sort()).toEqual(["One", "Two"]);
    expect(result.outcomes).toEqual([
      { indexer: "healthy", status: "success", items: 2, fetchedPages: 1 },
      {
        indexer: "broken",
        status: "error",
        items: 0,
        reason: "http_status",
        fetchedPages: 0,
      },
      {
        indexer: "garbled",
        status: "error",
        items: 0,
        reason: "invalid_response",
        fetchedPages: 0,
      },
    ]);
    expect(harness.registry.get("aggregator_indexer_errors_total", ["broken", "http_status"])).toBe(
      1,
    );
    expect(
      harness.registry.get("aggregator_indexer_errors_total", ["garbled", "invalid_response"]),
    ).toBe(1);
    expect(harness.registry.get("aggregator_indexer_requests_total", ["healthy", "success"])).toBe(
      1,
    );
    expect(harness.rawLogs()).toContain("broken");
    expect(harness.rawLogs()).toContain("http_status");
    expect(harness.rawLogs()).toContain("garbled");
    expect(harness.rawLogs()).toContain("invalid_response");
    expect(harness.rawLogs()).not.toContain("127.0.0.1");
    expect(harness.rawLogs()).not.toContain("upstream-alpha-key");

    const allFailHarness = createHarness(
      makeConfig([
        makeIndexer(broken.origin, { name: "broken" }),
        makeIndexer(garbled.origin, { name: "garbled" }),
      ]),
    );
    const empty = await allFailHarness.service.search(
      {},
      {
        publicOrigin: "https://nzb.example.com",
        callerKey: CLIENT_KEY,
      },
    );
    expect(empty).toEqual({
      items: [],
      offset: 0,
      total: 0,
      outcomes: [
        {
          indexer: "broken",
          status: "error",
          items: 0,
          reason: "http_status",
          fetchedPages: 0,
        },
        {
          indexer: "garbled",
          status: "error",
          items: 0,
          reason: "invalid_response",
          fetchedPages: 0,
        },
      ],
    });
    expect(allFailHarness.registry.get("aggregator_searches_total")).toBe(1);
    expect(allFailHarness.registry.get("aggregator_search_duration_seconds")).toBe(1);
    expect(allFailHarness.registry.get("aggregator_active_upstream_requests", ["broken"])).toBe(0);
    expect(allFailHarness.registry.get("aggregator_active_upstream_requests", ["garbled"])).toBe(0);
  } finally {
    healthy.server.stop(true);
    broken.server.stop(true);
    garbled.server.stop(true);
  }
});

test("search metrics count searches, duration, and per-indexer parsed results before dedup", async () => {
  const makeFeedServer = (feedItems: FeedItem[]) =>
    startServer((req) => {
      const origin = new URL(req.url).origin;
      const withOrigin = feedItems.map((item, index) => ({
        ...item,
        enclosureUrl: `${origin}/nzb/${encodeURIComponent(item.title)}-${index}`,
      }));
      return new Response(rssFeed(withOrigin, origin));
    });
  const alpha = makeFeedServer([
    { title: "Alpha One", guid: "a1", size: "100" },
    { title: "Alpha Two", guid: "a2", size: "200" },
  ]);
  const beta = makeFeedServer([
    { title: "Beta One", guid: "b1", size: "300" },
    { title: "Beta Two", guid: "b2", size: "400" },
    { title: "Beta Three", guid: "b3", size: "500" },
  ]);
  const gamma = startServer(() => new Response("bad gateway", { status: 502 }));
  try {
    const indexers = [
      makeIndexer(alpha.origin, { name: "alpha" }),
      makeIndexer(beta.origin, { name: "beta" }),
      makeIndexer(gamma.origin, { name: "gamma" }),
    ];
    const harness = createHarness(makeConfig(indexers), () => 1234567890);
    const result = await harness.service.search(
      {},
      {
        publicOrigin: "https://nzb.example.com",
        callerKey: CLIENT_KEY,
      },
    );
    expect(result.total).toBe(5);
    expect(harness.registry.get("aggregator_searches_total")).toBe(1);
    expect(harness.registry.get("aggregator_search_duration_seconds")).toBe(1);
    expect(harness.registry.get("aggregator_search_results_total", ["alpha"])).toBe(2);
    expect(harness.registry.get("aggregator_search_results_total", ["beta"])).toBe(3);
    expect(harness.registry.get("aggregator_search_results_total", ["gamma"])).toBeUndefined();
    expect(harness.registry.get("aggregator_indexer_errors_total", ["gamma", "http_status"])).toBe(
      1,
    );
  } finally {
    alpha.server.stop(true);
    beta.server.stop(true);
    gamma.server.stop(true);
  }
});

test("enclosure URLs target the aggregator with encoded caller key and signed token without secrets", async () => {
  const server = startServer((req) => {
    const origin = new URL(req.url).origin;
    return new Response(
      rssFeed(
        [
          {
            title: "Item",
            guid: "g1",
            size: "100",
            enclosureUrl: `${origin}/nzb/1?i=123&apikey=upstream-alpha-key&r=abc`,
            enclosureType: "application/octet-stream",
          },
        ],
        origin,
      ),
    );
  });
  try {
    const indexer = makeIndexer(server.origin);
    const config = makeConfig([indexer]);
    const harness = createHarness(config);
    const callerKey = "k+1&2";
    const result = await harness.service.search(
      {},
      {
        publicOrigin: "https://nzb.example.com/",
        callerKey,
      },
    );
    expect(result.items).toHaveLength(1);
    const item = result.items[0];
    expect(item.enclosureUrl.startsWith("https://nzb.example.com/api?t=get&guid=")).toBe(true);
    expect(item.enclosureUrl).toContain("apikey=k%2B1%262");
    expect(item.enclosureUrl).not.toContain(server.origin);
    expect(item.enclosureUrl).not.toContain("upstream-alpha-key");
    expect(item.enclosureUrl).not.toContain("client-key");
    expect(item.enclosureType).toBe("application/x-nzb");

    const url = new URL(item.enclosureUrl);
    expect(url.searchParams.get("t")).toBe("get");
    expect(url.searchParams.get("apikey")).toBe(callerKey);
    const token = url.searchParams.get("guid");
    expect(token).toBeTruthy();
    expect(url.searchParams.get("id")).toBe(token);
    const [payloadPart] = String(token).split(".");
    const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    expect(String(payload.url)).not.toContain("upstream-alpha-key");
    expect(String(payload.url)).not.toContain("apikey");
    expect(String(payload.url)).toContain("i=123");
    expect(String(payload.url)).toContain("r=abc");

    const grabHarness = createGrabService({
      config,
      metrics: createAggregatorMetrics(createRegistry()),
      logger: createLogger("error", { write: () => true }),
      upstream: harness.upstream,
    });
    const verified = grabHarness.verifyToken(String(token));
    expect(verified).not.toHaveProperty("reason");
    if (!("reason" in verified)) {
      expect(verified.indexer.name).toBe("alpha");
      expect(verified.kind).toBe("url");
      if (verified.kind === "url") {
        expect(verified.url.origin).toBe(server.origin);
      }
    }
  } finally {
    server.server.stop(true);
  }
});

test("mapping-time foreign-origin and oversized enclosure URLs are dropped and counted", async () => {
  const server = startServer((req) => {
    const origin = new URL(req.url).origin;
    const hugeUrl = `${origin}/nzb/1?x=${"a".repeat(2200)}`;
    return new Response(
      rssFeed(
        [
          {
            title: "Foreign",
            guid: "foreign-guid",
            size: "100",
            enclosureUrl: "https://evil.example/nzb/foreign",
          },
          {
            title: "Oversized",
            guid: "oversized-guid",
            size: "200",
            enclosureUrl: hugeUrl,
          },
          {
            title: "Valid",
            guid: "valid-guid",
            size: "300",
            enclosureUrl: `${origin}/nzb/valid`,
          },
        ],
        origin,
      ),
    );
  });
  try {
    const indexer = makeIndexer(server.origin, { name: "alpha" });
    const harness = createHarness(makeConfig([indexer]));
    const result = await harness.service.search(
      {},
      {
        publicOrigin: "https://nzb.example.com",
        callerKey: CLIENT_KEY,
      },
    );
    expect(result.items.map((item) => item.title)).toEqual(["Valid"]);
    expect(
      harness.registry.get("aggregator_indexer_errors_total", ["alpha", "invalid_response"]),
    ).toBe(1);
    expect(harness.registry.get("aggregator_search_results_total", ["alpha"])).toBe(3);
    const lines = harness
      .rawLogs()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const dropLine = lines.find(
      (line) => line.msg === "upstream search items dropped" && line.droppedItems === 1,
    );
    expect(dropLine).toBeDefined();
    expect(dropLine?.indexer).toBe("alpha");
    expect(dropLine?.firstEnclosureHost).toBe("evil.example");
    expect(dropLine?.reason).toBeUndefined();
  } finally {
    server.server.stop(true);
  }
});

function mappedItem(overrides: Partial<MappedItem> & { title: string }): MappedItem {
  return {
    guid: `guid-${overrides.title}`,
    comments: undefined,
    pubDate: "Mon, 01 Jan 2024 00:00:00 GMT",
    size: "1000",
    enclosureUrl: "https://nzb.example.com/api?t=get&guid=token",
    enclosureType: "application/x-nzb",
    enclosureLength: "1000",
    attrs: [],
    sourceIndexerName: "alpha",
    indexerPriority: 100,
    upstreamGuid: `guid-${overrides.title}`,
    upstreamUrl: `https://alpha.example/nzb/${overrides.title}`,
    sizeBytes: 1000,
    ...overrides,
  };
}

test("deduplication defaults to within-indexer and handles missing sizes, GUID/URL matches, and priority", () => {
  const alphaRelease = mappedItem({
    title: "Movie.A.2024.1080p",
    size: "1000000000",
    sizeBytes: 1000000000,
    sourceIndexerName: "alpha",
    indexerPriority: 10,
    upstreamGuid: "g-a",
    guid: "g-a",
    upstreamUrl: "https://alpha.example/nzb/a",
  });
  const betaRelease = mappedItem({
    title: "movie a 2024 1080p",
    size: "1005000000",
    sizeBytes: 1005000000,
    sourceIndexerName: "beta",
    indexerPriority: 20,
    upstreamGuid: "g-b",
    guid: "g-b",
    upstreamUrl: "https://beta.example/nzb/b",
  });

  // Default: same release from two indexers stays two items.
  const defaultKept = deduplicateItems([alphaRelease, betaRelease]);
  expect(defaultKept).toHaveLength(2);
  expect(defaultKept.map((item) => item.sourceIndexerName).sort()).toEqual(["alpha", "beta"]);

  // Default: same-indexer duplicates by title+size, GUID, or URL are removed.
  const alphaSameTitle = mappedItem({
    title: "movie a 2024 1080p",
    size: "1005000000",
    sizeBytes: 1005000000,
    sourceIndexerName: "alpha",
    indexerPriority: 10,
    upstreamGuid: "g-a2",
    guid: "g-a2",
    upstreamUrl: "https://alpha.example/nzb/a2",
  });
  const alphaSameGuid = mappedItem({
    title: "Different Title",
    sourceIndexerName: "alpha",
    indexerPriority: 10,
    upstreamGuid: "g-a",
    guid: "g-a",
    upstreamUrl: "https://alpha.example/nzb/a3",
  });
  const alphaSameUrl = mappedItem({
    title: "Other Title",
    sourceIndexerName: "alpha",
    indexerPriority: 10,
    upstreamGuid: "g-a4",
    guid: "g-a4",
    upstreamUrl: "https://alpha.example/nzb/a",
  });
  expect(deduplicateItems([alphaRelease, alphaSameTitle])).toHaveLength(1);
  expect(deduplicateItems([alphaRelease, alphaSameGuid])).toHaveLength(1);
  expect(deduplicateItems([alphaRelease, alphaSameUrl])).toHaveLength(1);

  // Default: cross-indexer GUID and URL matches are not merged.
  const betaSameGuid = mappedItem({
    title: "Unrelated",
    sourceIndexerName: "beta",
    upstreamGuid: "g-a",
    guid: "g-a",
    upstreamUrl: "https://beta.example/nzb/other",
  });
  const betaSameUrl = mappedItem({
    title: "Unrelated 2",
    sourceIndexerName: "beta",
    indexerPriority: 20,
    upstreamGuid: "g-b2",
    guid: "g-b2",
    upstreamUrl: "https://alpha.example/nzb/a",
  });
  expect(deduplicateItems([alphaRelease, betaSameGuid])).toHaveLength(2);
  expect(deduplicateItems([alphaRelease, betaSameUrl])).toHaveLength(2);

  // Enabled: cross-indexer same title + size within 1% merges to the priority winner.
  const merged = deduplicateItems([betaRelease, alphaRelease], { dedupAcrossIndexers: true });
  expect(merged).toHaveLength(1);
  expect(merged[0].sourceIndexerName).toBe("alpha");

  // Enabled: a missing size on either side is never a title duplicate.
  const missingAlpha = mappedItem({
    title: "Movie.A.2024.1080p",
    size: undefined,
    sizeBytes: undefined,
    sourceIndexerName: "alpha",
    indexerPriority: 10,
    upstreamGuid: "missing-a",
    guid: "missing-a",
    upstreamUrl: "https://alpha.example/nzb/missing-a",
  });
  const missingBeta = mappedItem({
    title: "movie a 2024 1080p",
    size: undefined,
    sizeBytes: undefined,
    sourceIndexerName: "beta",
    indexerPriority: 20,
    upstreamGuid: "missing-b",
    guid: "missing-b",
    upstreamUrl: "https://beta.example/nzb/missing-b",
  });
  expect(deduplicateItems([missingAlpha, missingBeta], { dedupAcrossIndexers: true })).toHaveLength(
    2,
  );
  expect(
    deduplicateItems([missingAlpha, alphaRelease], { dedupAcrossIndexers: true }),
  ).toHaveLength(2);
  expect(deduplicateItems([alphaRelease, missingBeta], { dedupAcrossIndexers: true })).toHaveLength(
    2,
  );

  // Enabled: materially different sizes are both kept.
  const bigAlpha = mappedItem({
    title: "Movie.2024.1080p",
    size: "1073741824",
    sizeBytes: 1073741824,
    sourceIndexerName: "alpha",
    upstreamGuid: "big-a",
    guid: "big-a",
    upstreamUrl: "https://alpha.example/nzb/big-a",
  });
  const bigBeta = mappedItem({
    title: "Movie.2024.1080p",
    size: "4400000000",
    sizeBytes: 4400000000,
    sourceIndexerName: "beta",
    indexerPriority: 20,
    upstreamGuid: "big-b",
    guid: "big-b",
    upstreamUrl: "https://beta.example/nzb/big-b",
  });
  expect(deduplicateItems([bigAlpha, bigBeta], { dedupAcrossIndexers: true })).toHaveLength(2);

  // Enabled: cross-indexer GUID and URL matches still merge.
  expect(
    deduplicateItems([alphaRelease, betaSameGuid], { dedupAcrossIndexers: true }),
  ).toHaveLength(1);
  expect(deduplicateItems([alphaRelease, betaSameUrl], { dedupAcrossIndexers: true })).toHaveLength(
    1,
  );

  // Empty normalized titles are never a title match.
  const emptyTitles = deduplicateItems([
    mappedItem({
      title: "!!!",
      sourceIndexerName: "alpha",
      upstreamGuid: "empty-1",
      guid: "empty-1",
      upstreamUrl: "https://alpha.example/nzb/e1",
    }),
    mappedItem({
      title: "---",
      sourceIndexerName: "alpha",
      upstreamGuid: "empty-2",
      guid: "empty-2",
      upstreamUrl: "https://alpha.example/nzb/e2",
    }),
  ]);
  expect(emptyTitles).toHaveLength(2);
});

test("end-to-end dedup keeps one item per indexer by default and merges across indexers when enabled", async () => {
  const alpha = startServer((req) => {
    const origin = new URL(req.url).origin;
    return new Response(
      rssFeed(
        [
          {
            title: "Shared.Movie.2024",
            guid: "alpha-g1",
            size: "1000000000",
            enclosureUrl: `${origin}/nzb/a1`,
          },
          {
            title: "Alpha.Only",
            guid: "alpha-g2",
            size: "100",
            enclosureUrl: `${origin}/nzb/a2`,
          },
        ],
        origin,
      ),
    );
  });
  const beta = startServer((req) => {
    const origin = new URL(req.url).origin;
    return new Response(
      rssFeed(
        [
          {
            title: "shared movie 2024",
            guid: "beta-g1",
            size: "1005000000",
            enclosureUrl: `${origin}/nzb/b1`,
          },
          {
            title: "Beta.Only",
            guid: "beta-g2",
            size: "100",
            enclosureUrl: `${origin}/nzb/b2`,
          },
        ],
        origin,
      ),
    );
  });
  try {
    const alphaIndexer = makeIndexer(alpha.origin, { name: "alpha", priority: 10 });
    const betaIndexer = makeIndexer(beta.origin, { name: "beta", priority: 20 });

    const defaultHarness = createHarness(makeConfig([alphaIndexer, betaIndexer]));
    const defaultResult = await defaultHarness.service.search(
      {},
      { publicOrigin: "https://nzb.example.com", callerKey: CLIENT_KEY },
    );
    expect(defaultResult.total).toBe(4);
    const sharedDefault = defaultResult.items.filter(
      (item) => normalizeTitle(item.title) === "shared movie 2024",
    );
    expect(sharedDefault.map((item) => item.sourceIndexerName).sort()).toEqual(["alpha", "beta"]);

    const mergedHarness = createHarness(
      makeConfig([alphaIndexer, betaIndexer], { dedupAcrossIndexers: true }),
    );
    const mergedResult = await mergedHarness.service.search(
      {},
      { publicOrigin: "https://nzb.example.com", callerKey: CLIENT_KEY },
    );
    expect(mergedResult.total).toBe(3);
    const sharedMerged = mergedResult.items.filter(
      (item) => normalizeTitle(item.title) === "shared movie 2024",
    );
    expect(sharedMerged).toHaveLength(1);
    expect(sharedMerged[0].sourceIndexerName).toBe("alpha");
    expect(mergedResult.items.some((item) => item.title === "Alpha.Only")).toBe(true);
    expect(mergedResult.items.some((item) => item.title === "Beta.Only")).toBe(true);
  } finally {
    alpha.server.stop(true);
    beta.server.stop(true);
  }
});

test("ordering is by pubDate descending, invalid dates last, with deterministic tie-breakers", () => {
  const newer = mappedItem({
    title: "Newer",
    pubDate: "Mon, 05 Jan 2024 00:00:00 GMT",
    upstreamGuid: "newer",
    guid: "newer",
    upstreamUrl: "https://alpha.example/nzb/newer",
  });
  const older = mappedItem({
    title: "Older",
    pubDate: "Mon, 01 Jan 2024 00:00:00 GMT",
    upstreamGuid: "older",
    guid: "older",
    upstreamUrl: "https://alpha.example/nzb/older",
  });
  const invalid = mappedItem({
    title: "Invalid",
    pubDate: "not a date",
    upstreamGuid: "invalid-b",
    guid: "invalid-b",
    upstreamUrl: "https://alpha.example/nzb/invalid",
  });
  const missing = mappedItem({
    title: "Missing",
    pubDate: undefined,
    upstreamGuid: "missing-a",
    guid: "missing-a",
    upstreamUrl: "https://alpha.example/nzb/missing",
  });
  expect(sortItems([older, missing, newer, invalid]).map((item) => item.title)).toEqual([
    "Newer",
    "Older",
    "Invalid",
    "Missing",
  ]);

  const alphaOlder = mappedItem({
    title: "Alpha Older",
    pubDate: "Mon, 01 Jan 2024 00:00:00 GMT",
    sourceIndexerName: "alpha",
    indexerPriority: 10,
    upstreamGuid: "a-old",
    guid: "a-old",
    upstreamUrl: "https://alpha.example/nzb/a-old",
  });
  const betaNewer = mappedItem({
    title: "Beta Newer",
    pubDate: "Tue, 02 Jan 2024 00:00:00 GMT",
    sourceIndexerName: "beta",
    indexerPriority: 20,
    upstreamGuid: "b-new",
    guid: "b-new",
    upstreamUrl: "https://beta.example/nzb/b-new",
  });
  // Priority does not reorder different dates.
  expect(sortItems([alphaOlder, betaNewer]).map((item) => item.title)).toEqual([
    "Beta Newer",
    "Alpha Older",
  ]);

  const sameDateBeta = mappedItem({
    title: "Same Date Beta",
    pubDate: "Mon, 01 Jan 2024 00:00:00 GMT",
    sourceIndexerName: "beta",
    indexerPriority: 20,
    upstreamGuid: "same-beta",
    guid: "same-beta",
    upstreamUrl: "https://beta.example/nzb/same",
  });
  const sameDateAlpha = mappedItem({
    title: "Same Date Alpha",
    pubDate: "Mon, 01 Jan 2024 00:00:00 GMT",
    sourceIndexerName: "alpha",
    indexerPriority: 10,
    upstreamGuid: "same-alpha",
    guid: "same-alpha",
    upstreamUrl: "https://alpha.example/nzb/same",
  });
  expect(sortItems([sameDateBeta, sameDateAlpha]).map((item) => item.title)).toEqual([
    "Same Date Alpha",
    "Same Date Beta",
  ]);

  const zeta = mappedItem({
    title: "Zeta",
    pubDate: "Mon, 01 Jan 2024 00:00:00 GMT",
    sourceIndexerName: "zeta",
    indexerPriority: 10,
    upstreamGuid: "same-name",
    guid: "same-name",
    upstreamUrl: "https://zeta.example/nzb/z",
  });
  const alpha = mappedItem({
    title: "Alpha",
    pubDate: "Mon, 01 Jan 2024 00:00:00 GMT",
    sourceIndexerName: "alpha",
    indexerPriority: 10,
    upstreamGuid: "same-name",
    guid: "same-name",
    upstreamUrl: "https://alpha.example/nzb/a",
  });
  const sorted = sortItems([zeta, alpha]);
  expect(sorted.map((item) => item.sourceIndexerName)).toEqual(["alpha", "zeta"]);
  // Repeated sorts are stable.
  expect(sortItems([zeta, alpha]).map((item) => item.sourceIndexerName)).toEqual(["alpha", "zeta"]);
});

test("merged pagination slices sorted deduplicated results and reports total and offset", async () => {
  const alphaFeed: FeedItem[] = [
    { title: "A1", guid: "ga1", pubDate: "Sat, 06 Jan 2024 00:00:00 GMT", size: "100" },
    { title: "A2", guid: "ga2", pubDate: "Fri, 05 Jan 2024 00:00:00 GMT", size: "100" },
    { title: "Dup", guid: "gdup", pubDate: "Thu, 04 Jan 2024 00:00:00 GMT", size: "100" },
  ];
  const betaFeed: FeedItem[] = [
    { title: "Dup", guid: "gdup-beta", pubDate: "Thu, 04 Jan 2024 00:00:00 GMT", size: "100" },
    { title: "B1", guid: "gb1", pubDate: "Wed, 03 Jan 2024 00:00:00 GMT", size: "100" },
  ];
  const alpha = startServer((req) => {
    const origin = new URL(req.url).origin;
    return new Response(
      rssFeed(
        alphaFeed.map((item, index) => ({
          ...item,
          enclosureUrl: `${origin}/nzb/a-${index}`,
        })),
        origin,
      ),
    );
  });
  const beta = startServer((req) => {
    const origin = new URL(req.url).origin;
    return new Response(
      rssFeed(
        betaFeed.map((item, index) => ({
          ...item,
          enclosureUrl: `${origin}/nzb/b-${index}`,
        })),
        origin,
      ),
    );
  });
  try {
    const indexers = [
      makeIndexer(alpha.origin, { name: "alpha", priority: 10 }),
      makeIndexer(beta.origin, { name: "beta", priority: 20 }),
    ];
    const harness = createHarness(makeConfig(indexers, { dedupAcrossIndexers: true }));
    const result = await harness.service.search(
      { offset: "1", limit: "2" },
      {
        publicOrigin: "https://nzb.example.com",
        callerKey: CLIENT_KEY,
      },
    );
    expect(result.total).toBe(4);
    expect(result.offset).toBe(1);
    expect(result.items.map((item) => item.title)).toEqual(["A2", "Dup"]);
    expect(result.items[1].sourceIndexerName).toBe("alpha");
    expect(new URL(alpha.requests[0]).searchParams.get("limit")).toBe("3");
    expect(new URL(beta.requests[0]).searchParams.get("limit")).toBe("3");

    const past = await harness.service.search(
      { offset: "5", limit: "10" },
      {
        publicOrigin: "https://nzb.example.com",
        callerKey: CLIENT_KEY,
      },
    );
    expect(past.items).toHaveLength(0);
    expect(past.offset).toBe(5);
    expect(past.total).toBe(4);
  } finally {
    alpha.server.stop(true);
    beta.server.stop(true);
  }
});

test("search service emits inferred language attrs only when enabled, respecting upstream attrs and kind", async () => {
  const server = startServer((req) => {
    const origin = new URL(req.url).origin;
    return new Response(
      rssFeed(
        [
          {
            title: "Movie.One.2024.GERMAN.DL.1080p",
            guid: "g1",
            enclosureUrl: `${origin}/nzb/1`,
          },
          {
            title: "Movie.Two.2024.German.DL.1080p",
            guid: "g2",
            enclosureUrl: `${origin}/nzb/2`,
            attrs: [{ name: "language", value: "French" }],
          },
          {
            title: "Movie.Three.2024.VOSTFR.1080p",
            guid: "g3",
            enclosureUrl: `${origin}/nzb/3`,
          },
          {
            title: "Movie.Four.2024.1080p.BluRay.x264",
            guid: "g4",
            enclosureUrl: `${origin}/nzb/4`,
          },
        ],
        origin,
      ),
    );
  });
  try {
    const indexer = makeIndexer(server.origin);
    const enabled = createHarness(
      makeConfig([indexer], { languageInference: { enabled: true, minConfidence: "high" } }),
    );
    const result = await enabled.service.search(
      { t: "movie", kind: "movie" },
      { publicOrigin: "https://nzb.example.com", callerKey: CLIENT_KEY },
    );
    const byTitle = new Map(result.items.map((item) => [item.title, item]));
    const attrsOf = (title: string) =>
      new Map((byTitle.get(title)?.attrs ?? []).map((attr) => [attr.name, attr.value]));

    const one = attrsOf("Movie.One.2024.GERMAN.DL.1080p");
    expect(one.get("language")).toBe("German,English");
    expect(one.get("aggregatorLanguageSource")).toBe("regex");
    expect(one.get("aggregatorLanguageConfidence")).toBe("high");
    expect(one.get("aggregatorLanguageMatched")).toBe("GERMAN.DL");

    const two = byTitle.get("Movie.Two.2024.German.DL.1080p");
    expect(two?.attrs.filter((attr) => attr.name === "language")).toEqual([
      { name: "language", value: "French" },
    ]);
    expect(two?.attrs.some((attr) => attr.name.startsWith("aggregatorLanguage"))).toBe(false);
    expect(two?.attrs.some((attr) => attr.name === "subs")).toBe(false);

    const three = attrsOf("Movie.Three.2024.VOSTFR.1080p");
    expect(three.has("language")).toBe(false);
    expect(three.get("subs")).toBe("French");
    expect(three.get("aggregatorLanguageConfidence")).toBe("high");

    const four = byTitle.get("Movie.Four.2024.1080p.BluRay.x264");
    expect(four?.attrs.some((attr) => attr.name === "language" || attr.name === "subs")).toBe(
      false,
    );
    expect(four?.attrs.some((attr) => attr.name.startsWith("aggregatorLanguage"))).toBe(false);

    expect(server.requests.some((request) => request.includes("kind="))).toBe(false);
  } finally {
    server.server.stop(true);
  }

  const kindServer = startServer((req) => {
    const origin = new URL(req.url).origin;
    return new Response(
      rssFeed(
        [
          {
            title: "Show.S01E02.German.DL.1080p",
            guid: "g-ep",
            enclosureUrl: `${origin}/nzb/ep`,
          },
        ],
        origin,
      ),
    );
  });
  try {
    const indexer = makeIndexer(kindServer.origin);
    const config = () =>
      makeConfig([indexer], {
        languageInference: { enabled: true, minConfidence: "high" },
      });
    const tvHarness = createHarness(config());
    const tvResult = await tvHarness.service.search(
      { kind: "tv" },
      { publicOrigin: "https://nzb.example.com", callerKey: CLIENT_KEY },
    );
    expect(tvResult.items[0].attrs.find((attr) => attr.name === "language")?.value).toBe(
      "German,English",
    );

    const movieHarness = createHarness(config());
    const movieResult = await movieHarness.service.search(
      { kind: "movie" },
      { publicOrigin: "https://nzb.example.com", callerKey: CLIENT_KEY },
    );
    expect(movieResult.items[0].attrs.some((attr) => attr.name === "language")).toBe(false);

    const autoHarness = createHarness(config());
    const autoResult = await autoHarness.service.search(
      { kind: "auto" },
      { publicOrigin: "https://nzb.example.com", callerKey: CLIENT_KEY },
    );
    expect(autoResult.items[0].attrs.find((attr) => attr.name === "language")?.value).toBe(
      "German,English",
    );

    const disabledHarness = createHarness(makeConfig([indexer]));
    const disabledResult = await disabledHarness.service.search(
      { kind: "tv" },
      { publicOrigin: "https://nzb.example.com", callerKey: CLIENT_KEY },
    );
    const baselineHarness = createHarness(makeConfig([indexer]));
    const baselineResult = await baselineHarness.service.search(
      { kind: "tv" },
      { publicOrigin: "https://nzb.example.com", callerKey: CLIENT_KEY },
    );
    expect(disabledResult.items[0].attrs).toEqual(baselineResult.items[0].attrs);
    expect(
      disabledResult.items[0].attrs.some((attr) => attr.name.startsWith("aggregatorLanguage")),
    ).toBe(false);
  } finally {
    kindServer.server.stop(true);
  }
});

test("equal pubDate ties across indexers use priority then name deterministically", async () => {
  const server = startServer((req) => {
    const origin = new URL(req.url).origin;
    const path = new URL(req.url).pathname;
    const name = path.endsWith("/zeta") ? "zeta" : "alpha";
    return new Response(
      rssFeed(
        [
          {
            title: `${name} title`,
            guid: `guid-${name}`,
            pubDate: "Mon, 01 Jan 2024 00:00:00 GMT",
            size: "100",
            enclosureUrl: `${origin}/nzb/${name}`,
          },
        ],
        origin,
      ),
    );
  });
  try {
    const indexers = [
      makeIndexer(server.origin, { name: "zeta", apiPath: "/zeta", priority: 10 }),
      makeIndexer(server.origin, { name: "alpha", apiPath: "/alpha", priority: 10 }),
    ];
    const harness = createHarness(makeConfig(indexers));
    const first = await harness.service.search(
      {},
      {
        publicOrigin: "https://nzb.example.com",
        callerKey: CLIENT_KEY,
      },
    );
    const second = await harness.service.search(
      {},
      {
        publicOrigin: "https://nzb.example.com",
        callerKey: CLIENT_KEY,
      },
    );
    expect(first.items.map((item) => item.sourceIndexerName)).toEqual(["alpha", "zeta"]);
    expect(second.items.map((item) => item.sourceIndexerName)).toEqual(["alpha", "zeta"]);
  } finally {
    server.server.stop(true);
  }
});

test("paging fetches the next upstream page when page 1 is full and total exceeds it", async () => {
  const total = 200;
  const server = startServer((req) => {
    const url = new URL(req.url);
    const offset = Number(url.searchParams.get("offset") ?? "0");
    const limit = Number(url.searchParams.get("limit") ?? "100");
    const count = Math.max(0, Math.min(limit, total - offset));
    return new Response(
      rssFeedWithResponse(pagedFeedItems(url.origin, offset, count), url.origin, offset, total),
      { status: 200, headers: { "Content-Type": "application/xml" } },
    );
  });
  try {
    const indexer = makeIndexer(server.origin, { maxUpstreamLimit: 100 });
    const harness = createHarness(makeConfig([indexer]));
    const result = await harness.service.search(
      mapParams({ t: "tvsearch", q: "show", limit: "1000" }),
      {
        publicOrigin: "https://nzb.example.com",
        callerKey: CLIENT_KEY,
      },
    );
    expect(server.requests).toHaveLength(2);
    const first = new URL(server.requests[0]);
    const second = new URL(server.requests[1]);
    expect(first.searchParams.get("offset")).toBe("0");
    expect(first.searchParams.get("limit")).toBe("100");
    expect(second.searchParams.get("offset")).toBe("100");
    expect(second.searchParams.get("limit")).toBe("100");
    expect(result.items).toHaveLength(200);
    expect(result.total).toBe(200);
    expect(result.outcomes).toEqual([
      {
        indexer: "alpha",
        status: "success",
        items: 200,
        fetchedPages: 2,
        upstreamTotal: 200,
      },
    ]);
    expect(harness.registry.get("aggregator_indexer_requests_total", ["alpha", "success"])).toBe(2);
    expect(harness.registry.get("aggregator_search_results_total", ["alpha"])).toBe(200);
  } finally {
    server.server.stop(true);
  }
});

test("paging stops on a short first page", async () => {
  const server = startServer((req) => {
    const url = new URL(req.url);
    const origin = url.origin;
    const offset = Number(url.searchParams.get("offset") ?? "0");
    return new Response(
      rssFeedWithResponse(
        offset === 0 ? pagedFeedItems(origin, 0, 50) : pagedFeedItems(origin, offset, 100),
        origin,
        offset,
        200,
      ),
      { status: 200, headers: { "Content-Type": "application/xml" } },
    );
  });
  try {
    const indexer = makeIndexer(server.origin, { maxUpstreamLimit: 100 });
    const harness = createHarness(makeConfig([indexer]));
    const result = await harness.service.search(mapParams({ t: "tvsearch", limit: "1000" }), {
      publicOrigin: "https://nzb.example.com",
      callerKey: CLIENT_KEY,
    });
    expect(server.requests).toHaveLength(1);
    expect(result.items).toHaveLength(50);
    expect(result.total).toBe(200);
    expect(result.outcomes).toEqual([
      {
        indexer: "alpha",
        status: "success",
        items: 50,
        fetchedPages: 1,
        upstreamTotal: 200,
      },
    ]);
  } finally {
    server.server.stop(true);
  }
});

test("paging stops when upstream total is already reached by page 1", async () => {
  const server = startServer((req) => {
    const url = new URL(req.url);
    return new Response(
      rssFeedWithResponse(pagedFeedItems(url.origin, 0, 100), url.origin, 0, 100),
      {
        status: 200,
        headers: { "Content-Type": "application/xml" },
      },
    );
  });
  try {
    const indexer = makeIndexer(server.origin, { maxUpstreamLimit: 100 });
    const harness = createHarness(makeConfig([indexer]));
    const result = await harness.service.search(mapParams({ t: "tvsearch", limit: "1000" }), {
      publicOrigin: "https://nzb.example.com",
      callerKey: CLIENT_KEY,
    });
    expect(server.requests).toHaveLength(1);
    expect(result.items).toHaveLength(100);
    expect(result.total).toBe(100);
    expect(result.outcomes).toEqual([
      {
        indexer: "alpha",
        status: "success",
        items: 100,
        fetchedPages: 1,
        upstreamTotal: 100,
      },
    ]);
  } finally {
    server.server.stop(true);
  }
});

test("maxUpstreamPages 1 disables extra upstream pages and marks the outcome partial", async () => {
  const server = startServer((req) => {
    const url = new URL(req.url);
    const offset = Number(url.searchParams.get("offset") ?? "0");
    const limit = Number(url.searchParams.get("limit") ?? "100");
    const count = Math.max(0, Math.min(limit, 200 - offset));
    return new Response(
      rssFeedWithResponse(pagedFeedItems(url.origin, offset, count), url.origin, offset, 200),
      { status: 200, headers: { "Content-Type": "application/xml" } },
    );
  });
  try {
    const indexer = makeIndexer(server.origin, { maxUpstreamLimit: 100 });
    const harness = createHarness(makeConfig([indexer], { maxUpstreamPages: 1 }));
    const result = await harness.service.search(mapParams({ t: "tvsearch", limit: "1000" }), {
      publicOrigin: "https://nzb.example.com",
      callerKey: CLIENT_KEY,
    });
    expect(server.requests).toHaveLength(1);
    expect(result.items).toHaveLength(100);
    expect(result.total).toBe(200);
    expect(result.outcomes).toEqual([
      {
        indexer: "alpha",
        status: "success",
        items: 100,
        fetchedPages: 1,
        upstreamTotal: 200,
        partial: true,
      },
    ]);
  } finally {
    server.server.stop(true);
  }
});

test("paging budget exhaustion stops page 2 and reports partial with remaining upstream rows", async () => {
  const server = startServer(async (req) => {
    const url = new URL(req.url);
    const offset = Number(url.searchParams.get("offset") ?? "0");
    if (offset === 0) {
      await sleep(60);
    }
    const limit = Number(url.searchParams.get("limit") ?? "100");
    const count = Math.max(0, Math.min(limit, 200 - offset));
    return new Response(
      rssFeedWithResponse(pagedFeedItems(url.origin, offset, count), url.origin, offset, 200),
      { status: 200, headers: { "Content-Type": "application/xml" } },
    );
  });
  try {
    const indexer = makeIndexer(server.origin, { maxUpstreamLimit: 100, timeoutMs: 1000 });
    const harness = createHarness(makeConfig([indexer], { pagingBudgetMs: 20 }));
    const result = await harness.service.search(mapParams({ t: "tvsearch", limit: "1000" }), {
      publicOrigin: "https://nzb.example.com",
      callerKey: CLIENT_KEY,
    });
    expect(server.requests).toHaveLength(1);
    expect(result.items).toHaveLength(100);
    expect(result.total).toBe(200);
    expect(result.outcomes).toEqual([
      {
        indexer: "alpha",
        status: "success",
        items: 100,
        fetchedPages: 1,
        upstreamTotal: 200,
        partial: true,
      },
    ]);
  } finally {
    server.server.stop(true);
  }
});

test("a page 2 error keeps page 1 items, marks partial, and still reports remaining total", async () => {
  const server = startServer((req) => {
    const url = new URL(req.url);
    const offset = Number(url.searchParams.get("offset") ?? "0");
    if (offset > 0) {
      return new Response("upstream unavailable", { status: 503 });
    }
    return new Response(
      rssFeedWithResponse(pagedFeedItems(url.origin, 0, 100), url.origin, 0, 200),
      {
        status: 200,
        headers: { "Content-Type": "application/xml" },
      },
    );
  });
  try {
    const indexer = makeIndexer(server.origin, { maxUpstreamLimit: 100 });
    const harness = createHarness(makeConfig([indexer]));
    const result = await harness.service.search(mapParams({ t: "tvsearch", limit: "1000" }), {
      publicOrigin: "https://nzb.example.com",
      callerKey: CLIENT_KEY,
    });
    expect(server.requests).toHaveLength(2);
    expect(result.items).toHaveLength(100);
    expect(result.total).toBe(200);
    expect(result.outcomes).toEqual([
      {
        indexer: "alpha",
        status: "success",
        items: 100,
        fetchedPages: 1,
        upstreamTotal: 200,
        partial: true,
      },
    ]);
    expect(harness.registry.get("aggregator_indexer_requests_total", ["alpha", "success"])).toBe(1);
    expect(harness.registry.get("aggregator_indexer_requests_total", ["alpha", "error"])).toBe(1);
    expect(harness.registry.get("aggregator_indexer_errors_total", ["alpha", "http_status"])).toBe(
      1,
    );
  } finally {
    server.server.stop(true);
  }
});

test("total adds remaining upstream rows from partial indexers to merged unique results", async () => {
  const alphaServer = startServer((req) => {
    const url = new URL(req.url);
    const offset = Number(url.searchParams.get("offset") ?? "0");
    const limit = Number(url.searchParams.get("limit") ?? "100");
    const count = Math.max(0, Math.min(limit, 200 - offset));
    return new Response(
      rssFeedWithResponse(
        pagedFeedItems(url.origin, offset, count, "Alpha.Item"),
        url.origin,
        offset,
        200,
      ),
      { status: 200, headers: { "Content-Type": "application/xml" } },
    );
  });
  const betaServer = startServer((req) => {
    const url = new URL(req.url);
    return new Response(
      rssFeedWithResponse(pagedFeedItems(url.origin, 0, 40, "Beta.Item"), url.origin, 0, 40),
      { status: 200, headers: { "Content-Type": "application/xml" } },
    );
  });
  try {
    const indexers = [
      makeIndexer(alphaServer.origin, { name: "alpha", maxUpstreamLimit: 100 }),
      makeIndexer(betaServer.origin, { name: "beta", maxUpstreamLimit: 100 }),
    ];
    const harness = createHarness(makeConfig(indexers, { maxUpstreamPages: 1 }));
    const result = await harness.service.search(mapParams({ t: "tvsearch", limit: "1000" }), {
      publicOrigin: "https://nzb.example.com",
      callerKey: CLIENT_KEY,
    });
    expect(alphaServer.requests).toHaveLength(1);
    expect(betaServer.requests).toHaveLength(1);
    expect(result.items).toHaveLength(140);
    expect(result.total).toBe(240);
    expect(result.outcomes).toEqual([
      {
        indexer: "alpha",
        status: "success",
        items: 100,
        fetchedPages: 1,
        upstreamTotal: 200,
        partial: true,
      },
      {
        indexer: "beta",
        status: "success",
        items: 40,
        fetchedPages: 1,
        upstreamTotal: 40,
      },
    ]);
  } finally {
    alphaServer.server.stop(true);
    betaServer.server.stop(true);
  }
});

test("paging does not fetch extra pages when page 1 already fills the requested window", async () => {
  const makeServer = (prefix: string) =>
    startServer((req) => {
      const url = new URL(req.url);
      const offset = Number(url.searchParams.get("offset") ?? "0");
      const limit = Number(url.searchParams.get("limit") ?? "100");
      const count = Math.max(0, Math.min(limit, 200 - offset));
      return new Response(
        rssFeedWithResponse(
          pagedFeedItems(url.origin, offset, count, prefix),
          url.origin,
          offset,
          200,
        ),
        { status: 200, headers: { "Content-Type": "application/xml" } },
      );
    });
  const alphaServer = makeServer("Alpha.Item");
  const betaServer = makeServer("Beta.Item");
  try {
    const indexers = [
      makeIndexer(alphaServer.origin, { name: "alpha", maxUpstreamLimit: 100 }),
      makeIndexer(betaServer.origin, { name: "beta", maxUpstreamLimit: 100 }),
    ];
    const harness = createHarness(makeConfig(indexers));
    const result = await harness.service.search(mapParams({ t: "tvsearch", limit: "100" }), {
      publicOrigin: "https://nzb.example.com",
      callerKey: CLIENT_KEY,
    });
    expect(alphaServer.requests).toHaveLength(1);
    expect(betaServer.requests).toHaveLength(1);
    expect(result.items).toHaveLength(100);
    expect(result.total).toBe(400);
    expect(result.outcomes).toEqual([
      {
        indexer: "alpha",
        status: "success",
        items: 100,
        fetchedPages: 1,
        upstreamTotal: 200,
        partial: true,
      },
      {
        indexer: "beta",
        status: "success",
        items: 100,
        fetchedPages: 1,
        upstreamTotal: 200,
        partial: true,
      },
    ]);
  } finally {
    alphaServer.server.stop(true);
    betaServer.server.stop(true);
  }
});

test("caps max result computation uses achievable enabled paging depth", () => {
  const indexers = ["alpha", "beta", "gamma"].map((name) =>
    makeIndexer(`https://${name}.example`, { name, maxUpstreamLimit: 100 }),
  );
  const disabled = makeIndexer("https://delta.example", {
    name: "delta",
    maxUpstreamLimit: 100,
    enabled: false,
  });
  expect(capsMaxResults(makeConfig(indexers, { maxResults: 1000, maxUpstreamPages: 2 }))).toBe(600);
  expect(
    capsMaxResults(makeConfig([...indexers, disabled], { maxResults: 1000, maxUpstreamPages: 2 })),
  ).toBe(600);
  expect(capsMaxResults(makeConfig(indexers, { maxResults: 500, maxUpstreamPages: 3 }))).toBe(500);
  expect(capsMaxResults(makeConfig(indexers, { maxResults: 1000, maxUpstreamPages: 1 }))).toBe(300);
  expect(capsMaxResults(makeConfig([], { maxResults: 1000, maxUpstreamPages: 2 }))).toBe(0);
});

interface QuotaSearchHarness extends Harness {
  metrics: AggregatorMetrics;
  quotas: QuotaManager;
  store: QuotaStore;
  logger: Logger;
}

function createQuotaSearchHarness(
  config: RuntimeConfig,
  targets: QuotaTarget[],
  options: {
    now?: () => number;
    storeFactory?: (metrics: AggregatorMetrics, logger: Logger) => QuotaStore;
  } = {},
): QuotaSearchHarness {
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
    quotas: targets.map((target) => ({ indexer: target.indexer, unit: target.unit })),
    quotaStore: true,
  });
  const store =
    options.storeFactory?.(metrics, logger) ?? createMemoryQuotaStore({ now: options.now });
  const quotas = createQuotaManager({
    store,
    metrics,
    logger,
    targets,
    now: options.now,
  });
  const upstream = createUpstreamClient({ metrics, logger });
  const service = createSearchService({
    config,
    metrics,
    logger,
    upstream,
    quotas,
    now: options.now,
  });
  return {
    service,
    registry,
    upstream,
    rawLogs: () => buffer,
    config,
    metrics,
    quotas,
    store,
    logger,
  };
}

const QUOTA_CTX = { publicOrigin: "https://agg.example.com", callerKey: CLIENT_KEY };

test("search skips an exhausted api quota without upstream calls and re-enables at rollover", async () => {
  let now = Date.parse("2026-06-15T10:00:00Z");
  const server = startServer(
    () =>
      new Response(rssFeed([{ title: "A" }], "http://upstream.example"), {
        headers: { "Content-Type": "application/rss+xml" },
      }),
  );
  const quota = { limit: 3, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
  const indexer = makeIndexer(server.origin, {
    grabHosts: ["upstream.example"],
    quotas: { api: quota },
  });
  const config = makeConfig([indexer]);
  const harness = createQuotaSearchHarness(config, [{ indexer: "alpha", unit: "api", quota }], {
    now: () => now,
  });
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = await harness.service.search(mapParams({ t: "search", q: "x" }), QUOTA_CTX);
      expect(result.outcomes[0]).toMatchObject({
        indexer: "alpha",
        status: "success",
        items: 1,
        fetchedPages: 1,
      });
    }
    expect(server.requests).toHaveLength(3);
    expect(harness.registry.get("aggregator_indexer_quota_limit", ["alpha", "api"])).toBe(3);
    expect(harness.registry.get("aggregator_indexer_quota_used", ["alpha", "api"])).toBe(3);
    expect(harness.registry.get("aggregator_indexer_quota_exhausted", ["alpha", "api"])).toBe(1);
    expect(
      harness.registry.get("aggregator_indexer_quota_resets_at_seconds", ["alpha", "api"]),
    ).toBe(Math.floor(Date.parse("2026-06-16T00:00:00Z") / 1000));
    expect(harness.rawLogs()).toContain("indexer quota exhausted");

    const denied = await harness.service.search(mapParams({ t: "search", q: "x" }), QUOTA_CTX);
    expect(server.requests).toHaveLength(3);
    expect(denied.outcomes).toEqual([
      {
        indexer: "alpha",
        status: "skipped",
        items: 0,
        reason: "quota_api",
        fetchedPages: 0,
        quota: { unit: "api", used: 3, limit: 3 },
      },
    ]);
    expect(denied.items).toEqual([]);
    expect(harness.registry.get("aggregator_indexer_requests_total", ["alpha", "success"])).toBe(3);
    expect(
      harness.registry.get("aggregator_indexer_errors_total", ["alpha", "quota_exhausted"]),
    ).toBe(0);

    now = Date.parse("2026-06-16T00:00:01Z");
    const reset = await harness.service.search(mapParams({ t: "search", q: "x" }), QUOTA_CTX);
    expect(reset.outcomes[0]).toMatchObject({ status: "success", items: 1, fetchedPages: 1 });
    expect(server.requests).toHaveLength(4);
    expect(harness.registry.get("aggregator_indexer_quota_used", ["alpha", "api"])).toBe(1);
    expect(harness.registry.get("aggregator_indexer_quota_exhausted", ["alpha", "api"])).toBe(0);
    expect(
      harness.registry.get("aggregator_indexer_quota_resets_at_seconds", ["alpha", "api"]),
    ).toBe(Math.floor(Date.parse("2026-06-17T00:00:00Z") / 1000));
    expect(harness.rawLogs()).toContain("indexer quota available");
  } finally {
    server.server.stop(true);
  }
});

test("search page 2 denied by quota keeps page 1 and reports a partial quota_api outcome", async () => {
  const now = Date.parse("2026-06-15T10:00:00Z");
  const server = startServer((req) => {
    const offset = Number(new URL(req.url).searchParams.get("offset") ?? "0");
    return new Response(
      rssFeedWithResponse(
        [
          { title: `Item ${offset + 1}`, guid: `g-${offset + 1}` },
          { title: `Item ${offset + 2}`, guid: `g-${offset + 2}` },
        ],
        server.origin,
        offset,
        10,
      ),
      { headers: { "Content-Type": "application/rss+xml" } },
    );
  });
  const quota = { limit: 1, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
  const indexer = makeIndexer(server.origin, {
    maxUpstreamLimit: 2,
    quotas: { api: quota },
  });
  const config = makeConfig([indexer]);
  const harness = createQuotaSearchHarness(config, [{ indexer: "alpha", unit: "api", quota }], {
    now: () => now,
  });
  try {
    const result = await harness.service.search(
      mapParams({ t: "search", q: "x", limit: "4", offset: "0" }),
      QUOTA_CTX,
    );
    expect(server.requests).toHaveLength(1);
    expect(result.items).toHaveLength(2);
    expect(result.total).toBe(10);
    expect(result.outcomes).toEqual([
      {
        indexer: "alpha",
        status: "partial",
        items: 2,
        reason: "quota_api",
        fetchedPages: 1,
        partial: true,
        upstreamTotal: 10,
        quota: { unit: "api", used: 1, limit: 1 },
      },
    ]);
    expect(harness.registry.get("aggregator_indexer_quota_exhausted", ["alpha", "api"])).toBe(1);
  } finally {
    server.server.stop(true);
  }
});

test("in-band Newznab request-limit error marks the api quota exhausted", async () => {
  const now = Date.parse("2026-06-15T10:00:00Z");
  const server = startServer(
    () =>
      new Response(
        '<?xml version="1.0" encoding="UTF-8"?><error code="500" description="Request limit reached for today"/>',
        { status: 200, headers: { "Content-Type": "application/xml" } },
      ),
  );
  const quota = { limit: 10, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
  const indexer = makeIndexer(server.origin, { quotas: { api: quota } });
  const config = makeConfig([indexer]);
  const harness = createQuotaSearchHarness(config, [{ indexer: "alpha", unit: "api", quota }], {
    now: () => now,
  });
  try {
    const result = await harness.service.search(mapParams({ t: "search", q: "x" }), QUOTA_CTX);
    expect(result.outcomes).toEqual([
      {
        indexer: "alpha",
        status: "error",
        items: 0,
        reason: "quota_exhausted",
        fetchedPages: 0,
        quota: { unit: "api", used: 10, limit: 10 },
      },
    ]);
    expect(
      harness.registry.get("aggregator_indexer_errors_total", ["alpha", "quota_exhausted"]),
    ).toBe(1);
    expect(
      harness.registry.get("aggregator_indexer_errors_total", ["alpha", "invalid_response"]),
    ).toBe(0);
    expect(harness.registry.get("aggregator_indexer_requests_total", ["alpha", "success"])).toBe(1);
    expect(harness.registry.get("aggregator_indexer_quota_used", ["alpha", "api"])).toBe(10);
    expect(harness.registry.get("aggregator_indexer_quota_exhausted", ["alpha", "api"])).toBe(1);
    expect(harness.rawLogs()).toContain("upstream quota exhausted");

    const next = await harness.service.search(mapParams({ t: "search", q: "x" }), QUOTA_CTX);
    expect(next.outcomes[0]).toMatchObject({
      status: "skipped",
      reason: "quota_api",
      quota: { unit: "api", used: 10, limit: 10 },
    });
    expect(server.requests).toHaveLength(1);
  } finally {
    server.server.stop(true);
  }
});

test("upstream HTTP 429 classifies search outcome as quota_exhausted and marks the quota", async () => {
  const now = Date.parse("2026-06-15T10:00:00Z");
  const server = startServer(
    () => new Response("slow down", { status: 429, headers: { "Content-Type": "text/plain" } }),
  );
  const quota = { limit: 4, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
  const indexer = makeIndexer(server.origin, { quotas: { api: quota } });
  const config = makeConfig([indexer]);
  const harness = createQuotaSearchHarness(config, [{ indexer: "alpha", unit: "api", quota }], {
    now: () => now,
  });
  try {
    const result = await harness.service.search(mapParams({ t: "search", q: "x" }), QUOTA_CTX);
    expect(result.outcomes[0]).toMatchObject({
      status: "error",
      reason: "quota_exhausted",
      fetchedPages: 0,
      quota: { unit: "api", used: 4, limit: 4 },
    });
    expect(harness.registry.get("aggregator_indexer_requests_total", ["alpha", "error"])).toBe(1);
    expect(harness.registry.get("aggregator_indexer_errors_total", ["alpha", "http_status"])).toBe(
      1,
    );
    expect(harness.registry.get("aggregator_indexer_quota_exhausted", ["alpha", "api"])).toBe(1);
  } finally {
    server.server.stop(true);
  }
});

test("quota store failure fails open and search still reaches the upstream indexer", async () => {
  const now = Date.parse("2026-06-15T10:00:00Z");
  const server = startServer(
    () =>
      new Response(rssFeed([{ title: "A" }], "http://upstream.example"), {
        headers: { "Content-Type": "application/rss+xml" },
      }),
  );
  const quota = { limit: 1, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
  const indexer = makeIndexer(server.origin, {
    grabHosts: ["upstream.example"],
    quotas: { api: quota },
  });
  const config = makeConfig([indexer]);
  const harness = createQuotaSearchHarness(config, [{ indexer: "alpha", unit: "api", quota }], {
    now: () => now,
    storeFactory: (metrics, logger) =>
      createRedisQuotaStore("redis://127.0.0.1:1/0", {
        logger,
        timeoutMs: 200,
        now: () => now,
        onError: (op) => metrics.quotaStoreErrorsTotal.inc(op),
        onUpChange: (isUp) => metrics.quotaStoreUp.set(isUp ? 1 : 0),
      }),
  });
  harness.metrics.quotaStoreUp.set(1);
  try {
    const result = await harness.service.search(mapParams({ t: "search", q: "x" }), QUOTA_CTX);
    expect(result.outcomes[0]).toMatchObject({ status: "success", items: 1, fetchedPages: 1 });
    expect(server.requests).toHaveLength(1);
    expect(harness.registry.get("aggregator_quota_store_up")).toBe(0);
    expect(harness.registry.get("aggregator_quota_store_errors_total", ["reserve"])).toBe(1);
    expect(harness.rawLogs()).toContain("quota store unavailable; failing open");
    expect(harness.rawLogs()).not.toContain("redis://127.0.0.1:1");
  } finally {
    server.server.stop(true);
  }
});

test("search enforces a capped api quota while unlimited indexers and units are never skipped", async () => {
  const now = Date.parse("2026-06-15T10:00:00Z");
  const server = startServer(
    () =>
      new Response(rssFeed([{ title: "A" }], "http://upstream.example"), {
        headers: { "Content-Type": "application/rss+xml" },
      }),
  );
  const cappedApi = { limit: 2, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
  const unlimitedNzb = {
    limit: null,
    reset: "daily" as const,
    resetTime: "00:00",
    timezone: "UTC",
  };
  const unlimitedApi = {
    limit: null,
    reset: "daily" as const,
    resetTime: "00:00",
    timezone: "UTC",
  };
  const capped = makeIndexer(server.origin, {
    name: "capped",
    grabHosts: ["upstream.example"],
    quotas: { api: cappedApi, nzb: unlimitedNzb },
  });
  const free = makeIndexer(server.origin, {
    name: "free",
    grabHosts: ["upstream.example"],
    quotas: { api: unlimitedApi, nzb: unlimitedNzb },
  });
  const config = makeConfig([capped, free]);
  const harness = createQuotaSearchHarness(
    config,
    [
      { indexer: "capped", unit: "api", quota: cappedApi },
      { indexer: "capped", unit: "nzb", quota: unlimitedNzb },
      { indexer: "free", unit: "api", quota: unlimitedApi },
      { indexer: "free", unit: "nzb", quota: unlimitedNzb },
    ],
    { now: () => now },
  );
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await harness.service.search(mapParams({ t: "search", q: "x" }), QUOTA_CTX);
      expect(result.outcomes.map((outcome) => [outcome.indexer, outcome.status])).toEqual([
        ["capped", "success"],
        ["free", "success"],
      ]);
    }
    const third = await harness.service.search(mapParams({ t: "search", q: "x" }), QUOTA_CTX);
    expect(third.outcomes).toEqual([
      {
        indexer: "capped",
        status: "skipped",
        items: 0,
        reason: "quota_api",
        fetchedPages: 0,
        quota: { unit: "api", used: 2, limit: 2 },
      },
      {
        indexer: "free",
        status: "success",
        items: 1,
        fetchedPages: 1,
      },
    ]);
    expect(server.requests).toHaveLength(5);
    expect(harness.registry.get("aggregator_indexer_quota_limit", ["capped", "api"])).toBe(2);
    expect(harness.registry.get("aggregator_indexer_quota_limit", ["capped", "nzb"])).toBe(
      Number.POSITIVE_INFINITY,
    );
    expect(harness.registry.get("aggregator_indexer_quota_limit", ["free", "api"])).toBe(
      Number.POSITIVE_INFINITY,
    );
    expect(harness.registry.get("aggregator_indexer_quota_used", ["free", "api"])).toBe(3);
    expect(harness.registry.get("aggregator_indexer_quota_used", ["capped", "api"])).toBe(2);
    expect(harness.registry.get("aggregator_indexer_quota_used", ["capped", "nzb"])).toBe(0);
    expect(harness.registry.get("aggregator_indexer_quota_exhausted", ["free", "api"])).toBe(0);
    expect(harness.registry.render()).toContain(
      'aggregator_indexer_quota_limit{indexer="free",unit="api"} +Inf',
    );
  } finally {
    server.server.stop(true);
  }
});

test("in-band limit error on an unlimited unit is honoured for the window with configured unlimited warning", async () => {
  const now = Date.parse("2026-06-15T10:00:00Z");
  const server = startServer(
    () =>
      new Response(
        '<?xml version="1.0" encoding="UTF-8"?><error code="500" description="Request limit reached for today"/>',
        { status: 200, headers: { "Content-Type": "application/xml" } },
      ),
  );
  const unlimited = { limit: null, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
  const indexer = makeIndexer(server.origin, { quotas: { api: unlimited } });
  const config = makeConfig([indexer]);
  const harness = createQuotaSearchHarness(
    config,
    [{ indexer: "alpha", unit: "api", quota: unlimited }],
    { now: () => now },
  );
  try {
    const first = await harness.service.search(mapParams({ t: "search", q: "x" }), QUOTA_CTX);
    expect(first.outcomes).toEqual([
      {
        indexer: "alpha",
        status: "error",
        items: 0,
        reason: "quota_exhausted",
        fetchedPages: 0,
        quota: { unit: "api", used: 1, limit: "unlimited" },
      },
    ]);
    expect(harness.registry.get("aggregator_indexer_quota_limit", ["alpha", "api"])).toBe(
      Number.POSITIVE_INFINITY,
    );
    expect(harness.registry.get("aggregator_indexer_quota_used", ["alpha", "api"])).toBe(1);
    expect(harness.registry.get("aggregator_indexer_quota_exhausted", ["alpha", "api"])).toBe(1);
    const logs = harness.rawLogs();
    expect(logs).toContain("upstream reported quota limit for unlimited unit");
    expect(logs).toContain("upstream quota exhausted");
    expect(logs).toContain('"configured":"unlimited"');
    expect(logs).toContain("indexer quota exhausted");

    const next = await harness.service.search(mapParams({ t: "search", q: "x" }), QUOTA_CTX);
    expect(next.outcomes[0]).toMatchObject({
      status: "skipped",
      reason: "quota_api",
      quota: { unit: "api", used: 1, limit: "unlimited" },
    });
    expect(server.requests).toHaveLength(1);
  } finally {
    server.server.stop(true);
  }
});

test("search title normalisation: disabled keeps original title; enabled rewrites and keeps inference on original title", async () => {
  const server = startServer((req) => {
    const origin = new URL(req.url).origin;
    return new Response(
      rssFeed(
        [
          {
            title: "Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K",
            guid: "g-breaking",
            enclosureUrl: `${origin}/nzb/breaking`,
          },
          {
            title: "Movie.2024.1080p.WEB-DL.DDP5.1.H.264-GRP",
            guid: "g-plain",
            enclosureUrl: `${origin}/nzb/plain`,
          },
        ],
        origin,
      ),
    );
  });
  try {
    const indexer = makeIndexer(server.origin);

    const disabledHarness = createHarness(makeConfig([indexer]));
    const disabled = await disabledHarness.service.search(
      { t: "tvsearch", q: "Breaking", kind: "tv" },
      { publicOrigin: "https://nzb.example.com", callerKey: CLIENT_KEY },
    );
    const disabledBreaking =
      disabled.items.find((item) => item.guid.includes("breaking")) ?? disabled.items[0];
    expect(disabledBreaking.title).toBe(
      "Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K",
    );
    expect(disabledBreaking.attrs.some((attr) => attr.name.startsWith("aggregatorTitle"))).toBe(
      false,
    );

    const enabledHarness = createHarness(
      makeConfig([indexer], {
        languageInference: { enabled: true, minConfidence: "high" },
        titleNormalisation: { enabled: true },
      }),
    );
    const enabled = await enabledHarness.service.search(
      { t: "tvsearch", q: "Breaking", kind: "tv" },
      { publicOrigin: "https://nzb.example.com", callerKey: CLIENT_KEY },
    );
    const breaking = enabled.items.find((item) => item.guid.includes("breaking"));
    const plain = enabled.items.find((item) => item.guid.includes("plain"));
    expect(breaking?.title).toBe(
      "Breaking.Bad.S01E01.German.EAC3.5.1.DL.2160p.WEB.SDR.HEVC-NIMA4K",
    );
    const breakingAttrs = new Map((breaking?.attrs ?? []).map((attr) => [attr.name, attr.value]));
    expect(breakingAttrs.get("language")).toBe("German,English");
    expect(breakingAttrs.get("aggregatorLanguageMatched")).toBe("GERMAN|DL(non-adjacent)");
    expect(breakingAttrs.get("aggregatorTitleNormalised")).toBe("true");
    expect(breakingAttrs.get("aggregatorTitleRewrites")).toBe("EAC3D→EAC3;+5.1");
    expect(plain?.title).toBe("Movie.2024.1080p.WEB-DL.DDP5.1.H.264-GRP");
    expect(plain?.attrs.some((attr) => attr.name.startsWith("aggregatorTitle"))).toBe(false);
  } finally {
    server.server.stop(true);
  }
});
