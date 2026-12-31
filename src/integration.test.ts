import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { XMLParser } from "fast-xml-parser";
import { DEFAULT_CATS, type ResolvedIndexer, type RuntimeConfig } from "./config";
import { createLogger, type LogLevel, type WritableSink } from "./logger";
import { xmlEscape } from "./newznab";
import { createMemoryQuotaStore, type QuotaStore } from "./quota-store";
import { type App, type AppDeps, createApp, createRuntimeDeps } from "./server";

const CLIENT_KEY = "client-key+1&2";
const GRAB_SECRET = "grab-secret-that-is-at-least-32-characters-long";
const ALPHA_KEY = "upstream-alpha-secret-key";
const BETA_KEY = "upstream-beta-secret-key";
const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>';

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

function rssFeed(
  items: FeedItem[],
  baseUrl: string,
  response?: { offset: number; total: number },
): string {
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
  const responseXml =
    response === undefined
      ? ""
      : `<newznab:response offset="${response.offset}" total="${response.total}"/>`;
  return `${XML_DECLARATION}<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><title>Upstream</title>${rendered}${responseXml}</channel></rss>`;
}

interface RecordedRequest {
  method: string;
  url: URL;
  headers: Headers;
}

type UpstreamHandler = (request: Request, url: URL) => Response | Promise<Response>;

interface FakeUpstream {
  origin: string;
  requests: RecordedRequest[];
  setHandler(handler: UpstreamHandler): void;
  stop(): Promise<void>;
}

function startFakeUpstream(
  handler: UpstreamHandler = () => new Response("not found", { status: 404 }),
): FakeUpstream {
  let current = handler;
  const requests: RecordedRequest[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      requests.push({ method: request.method, url, headers: request.headers });
      return current(request, url);
    },
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
    requests,
    setHandler(next) {
      current = next;
    },
    async stop() {
      await server.stop(true);
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface Harness {
  app: App;
  deps: AppDeps;
  alpha: FakeUpstream;
  beta: FakeUpstream;
  logs: () => string;
  cleanup(): Promise<void>;
}

function createHarness(
  options: {
    logLevel?: LogLevel;
    logTitles?: boolean;
    dedupAcrossIndexers?: boolean;
    languageInference?: RuntimeConfig["aggregator"]["languageInference"];
    titleNormalisation?: RuntimeConfig["aggregator"]["titleNormalisation"];
    maxResults?: number;
    maxUpstreamLimit?: number;
    maxUpstreamPages?: number;
    pagingBudgetMs?: number;
    quotas?: {
      alpha?: NonNullable<ResolvedIndexer["quotas"]>;
      beta?: NonNullable<ResolvedIndexer["quotas"]>;
    };
    now?: () => number;
    quotaStore?: QuotaStore;
  } = {},
): Harness {
  const alpha = startFakeUpstream();
  const beta = startFakeUpstream();
  const alphaIndexer: ResolvedIndexer = {
    name: "alpha",
    url: alpha.origin,
    apiPath: "/api",
    enabled: true,
    timeoutMs: 2000,
    userAgent: "AlphaAgent/1.0",
    proxyUrl: undefined,
    priority: 10,
    catMode: "passthrough",
    catMap: undefined,
    grabHosts: [],
    maxUpstreamLimit: options.maxUpstreamLimit ?? 500,
    ...(options.quotas?.alpha !== undefined ? { quotas: options.quotas.alpha } : {}),
    apiKey: ALPHA_KEY,
  };
  const betaIndexer: ResolvedIndexer = {
    name: "beta",
    url: beta.origin,
    apiPath: "/api",
    enabled: true,
    timeoutMs: 2000,
    userAgent: "BetaAgent/1.0",
    proxyUrl: undefined,
    priority: 20,
    catMode: "passthrough",
    catMap: undefined,
    grabHosts: [],
    maxUpstreamLimit: options.maxUpstreamLimit ?? 500,
    ...(options.quotas?.beta !== undefined ? { quotas: options.quotas.beta } : {}),
    apiKey: BETA_KEY,
  };
  const config: RuntimeConfig = {
    server: { port: 8080, publicBaseUrl: "https://agg.example.com", name: "Test Aggregator" },
    aggregator: {
      searchTimeoutMs: 2000,
      maxResults: options.maxResults ?? 500,
      maxUpstreamPages: options.maxUpstreamPages ?? 2,
      pagingBudgetMs: options.pagingBudgetMs ?? 2500,
      grabLinkTtlHours: 24,
      upstreamUserAgent: "GlobalAgent/1.0",
      defaultCats: DEFAULT_CATS,
      dedupAcrossIndexers: options.dedupAcrossIndexers ?? false,
      languageInference: options.languageInference ?? { enabled: false, minConfidence: "high" },
      titleNormalisation: options.titleNormalisation ?? { enabled: false },
    },
    indexers: [alphaIndexer, betaIndexer],
    auth: { apiKeys: [CLIENT_KEY] },
    grabSecret: GRAB_SECRET,
    logLevel: options.logLevel ?? "error",
    logTitles: options.logTitles ?? false,
  };
  let buffer = "";
  const sink: WritableSink = {
    write(chunk: string) {
      buffer += chunk;
      return true;
    },
  };
  const logger = createLogger(config.logLevel, sink);
  const deps = createRuntimeDeps(config, logger, {
    now: options.now,
    quotaStore: options.quotaStore,
  });
  const app = createApp(deps);
  return {
    app,
    deps,
    alpha,
    beta,
    logs: () => buffer,
    async cleanup() {
      await deps.quotas?.close();
      await alpha.stop();
      await beta.stop();
    },
  };
}

function searchPath(query: Record<string, string>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    params.set(key, value);
  }
  params.set("apikey", CLIENT_KEY);
  return `/api?${params.toString()}`;
}

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  processEntities: true,
  parseTagValue: false,
});

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    return value;
  }
  if (value === undefined || value === null) {
    return [];
  }
  return [value];
}

interface ParsedRss {
  channel: Record<string, unknown>;
  items: Array<Record<string, unknown>>;
  response: Record<string, unknown>;
}

function parseJsonLines(text: string): Array<Record<string, unknown>> {
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function parseRss(xml: string): ParsedRss {
  const parsed = asRecord(xmlParser.parse(xml));
  const rss = asRecord(parsed.rss);
  const channel = asRecord(rss.channel);
  return {
    channel,
    items: asArray(channel.item).map(asRecord),
    response: asRecord(channel["newznab:response"]),
  };
}

function parseCaps(xml: string): Record<string, unknown> {
  return asRecord(asRecord(xmlParser.parse(xml)).caps);
}

function itemAttrs(item: Record<string, unknown>): Array<{ name: string; value: string }> {
  return asArray(item["newznab:attr"]).map((entry) => {
    const record = asRecord(entry);
    return {
      name: String(record["@_name"] ?? ""),
      value: String(record["@_value"] ?? ""),
    };
  });
}

function nodeText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  const record = asRecord(value);
  return typeof record["#text"] === "string" ? record["#text"] : "";
}

function enclosureOf(item: Record<string, unknown>): Record<string, unknown> {
  return asRecord(item.enclosure);
}

function capsCategoryIds(caps: Record<string, unknown>): string[] {
  const ids: string[] = [];
  const categories = asRecord(caps.categories);
  for (const entry of asArray(categories.category)) {
    const category = asRecord(entry);
    if (typeof category["@_id"] === "string") {
      ids.push(category["@_id"]);
    }
    for (const sub of asArray(category.subcat)) {
      const subcat = asRecord(sub);
      if (typeof subcat["@_id"] === "string") {
        ids.push(subcat["@_id"]);
      }
    }
  }
  return ids;
}

function decodeTokenPayload(token: string): Record<string, unknown> {
  const [payloadPart] = token.split(".");
  return asRecord(JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")));
}

function expectXmlError(response: Response, status: number, code: string, body: string): void {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type") ?? "").toContain("xml");
  expect(body.startsWith(XML_DECLARATION)).toBe(true);
  expect(body).toContain(`<error code="${code}"`);
}

test("caps is served locally without contacting upstream indexers and parses as a Newznab caps document", async () => {
  const harness = createHarness();
  try {
    const response = await harness.app.request(
      `/api?t=caps&apikey=${encodeURIComponent(CLIENT_KEY)}`,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type") ?? "").toContain("xml");
    const body = await response.text();
    const caps = parseCaps(body);
    expect(asRecord(caps.server)["@_title"]).toBe("Test Aggregator");
    const limits = asRecord(caps.limits);
    expect(limits["@_max"]).toBe("500");
    expect(limits["@_default"]).toBe("100");
    const searching = asRecord(caps.searching);
    expect(asRecord(searching["movie-search"])["@_available"]).toBe("yes");
    expect(asRecord(searching["tv-search"])["@_available"]).toBe("yes");
    expect(asRecord(searching.search)["@_available"]).toBe("yes");
    const categoryIds = capsCategoryIds(caps);
    expect(categoryIds).toContain("2000");
    expect(categoryIds).toContain("5000");

    expect(harness.alpha.requests).toHaveLength(0);
    expect(harness.beta.requests).toHaveLength(0);
    expect(body).not.toContain(CLIENT_KEY);
    expect(body).not.toContain(ALPHA_KEY);
    expect(body).not.toContain(BETA_KEY);
    expect(body).not.toContain(GRAB_SECRET);
  } finally {
    await harness.cleanup();
  }
});

test("parallel fan-out hits both indexers concurrently, dedups, orders, and emits aggregator enclosure URLs", async () => {
  const harness = createHarness();
  try {
    harness.alpha.setHandler(async (_request, url) => {
      if (url.pathname !== "/api") {
        return new Response("not found", { status: 404 });
      }
      await sleep(250);
      return new Response(
        rssFeed(
          [
            {
              title: "Shared.Release.2024",
              guid: "shared-guid",
              pubDate: "Mon, 01 Jan 2024 12:00:00 GMT",
              size: "1073741824",
              enclosureUrl: `${harness.alpha.origin}/nzb/shared?apikey=${ALPHA_KEY}`,
              enclosureType: "application/octet-stream",
              enclosureLength: "1073741824",
              attrs: [{ name: "prowlarrindexer", value: "upstream-name" }],
            },
            {
              title: "Alpha.Older",
              guid: "alpha-old",
              pubDate: "Sun, 31 Dec 2023 12:00:00 GMT",
              size: "500000000",
              enclosureUrl: `${harness.alpha.origin}/nzb/alpha-old`,
            },
          ],
          harness.alpha.origin,
        ),
        { status: 200, headers: { "Content-Type": "application/xml" } },
      );
    });
    harness.beta.setHandler(async (_request, url) => {
      if (url.pathname !== "/api") {
        return new Response("not found", { status: 404 });
      }
      await sleep(250);
      return new Response(
        rssFeed(
          [
            {
              title: "Shared Release 2024",
              guid: "beta-shared-guid",
              pubDate: "Mon, 01 Jan 2024 12:00:00 GMT",
              size: "1073741825",
              enclosureUrl: `${harness.beta.origin}/nzb/shared-beta?apikey=${BETA_KEY}`,
            },
            {
              title: "Beta.Newest",
              guid: "beta-new",
              pubDate: "Wed, 03 Jan 2024 12:00:00 GMT",
              size: "2000000000",
              enclosureUrl: `${harness.beta.origin}/nzb/beta-new`,
            },
          ],
          harness.beta.origin,
        ),
        { status: 200, headers: { "Content-Type": "application/xml" } },
      );
    });

    const startedAt = Date.now();
    const response = await harness.app.request(searchPath({ t: "movie", q: "batch" }));
    const elapsedMs = Date.now() - startedAt;
    expect(response.status).toBe(200);
    expect(elapsedMs).toBeLessThan(450);
    expect(harness.alpha.requests).toHaveLength(1);
    expect(harness.beta.requests).toHaveLength(1);

    for (const [upstream, expectedKey] of [
      [harness.alpha, ALPHA_KEY],
      [harness.beta, BETA_KEY],
    ] as const) {
      const recorded = upstream.requests[0];
      expect(recorded.url.searchParams.get("extended")).toBe("1");
      expect(recorded.url.searchParams.get("q")).toBe("batch");
      expect(recorded.url.searchParams.get("apikey")).toBe(expectedKey);
      expect(recorded.url.href).not.toContain(CLIENT_KEY);
    }

    const body = await response.text();
    const parsed = parseRss(body);
    expect(parsed.items).toHaveLength(4);
    expect(parsed.items.map((item) => item.title)).toEqual([
      "Beta.Newest",
      "Shared.Release.2024",
      "Shared Release 2024",
      "Alpha.Older",
    ]);
    expect(parsed.response["@_offset"]).toBe("0");
    expect(parsed.response["@_total"]).toBe("4");

    const shared = parsed.items[1];
    expect(shared.title).toBe("Shared.Release.2024");
    expect(nodeText(shared.guid)).toBe("shared-guid");
    const sharedAttrs = itemAttrs(shared);
    expect(sharedAttrs).toContainEqual({ name: "sourceIndexerName", value: "alpha" });
    expect(sharedAttrs).toContainEqual({ name: "prowlarrindexer", value: "upstream-name" });
    const betaShared = parsed.items[2];
    expect(itemAttrs(betaShared)).toContainEqual({
      name: "sourceIndexerName",
      value: "beta",
    });

    const expectedEncodedKey = encodeURIComponent(CLIENT_KEY);
    const enclosureUrls = new Set<string>();
    for (const item of parsed.items) {
      const enclosure = enclosureOf(item);
      const enclosureUrl = String(enclosure["@_url"] ?? "");
      expect(item.link).toBe(enclosureUrl);
      enclosureUrls.add(enclosureUrl);
      expect(enclosureUrl.startsWith("https://agg.example.com/api?t=get&guid=")).toBe(true);
      expect(enclosureUrl).toContain(`apikey=${expectedEncodedKey}`);
      expect(String(enclosure["@_type"] ?? "").toLowerCase()).toContain("nzb");
      expect(enclosureUrl).not.toContain(ALPHA_KEY);
      expect(enclosureUrl).not.toContain(BETA_KEY);
      expect(enclosureUrl).not.toContain(harness.alpha.origin);
      expect(enclosureUrl).not.toContain(harness.beta.origin);
      const parsedEnclosure = new URL(enclosureUrl);
      expect(parsedEnclosure.searchParams.get("id")).toBe(parsedEnclosure.searchParams.get("guid"));
    }
    expect(enclosureUrls.size).toBe(parsed.items.length);

    const sharedEnclosure = new URL(String(enclosureOf(shared)["@_url"]));
    expect(sharedEnclosure.searchParams.get("apikey")).toBe(CLIENT_KEY);
    const token = sharedEnclosure.searchParams.get("guid") ?? "";
    const payload = decodeTokenPayload(token);
    expect(payload.indexer).toBe("alpha");
    expect(typeof payload.exp).toBe("number");
    const payloadUrl = new URL(String(payload.url));
    expect(payloadUrl.searchParams.has("apikey")).toBe(false);
    expect(String(payload.url)).not.toContain(ALPHA_KEY);
    expect(payloadUrl.pathname).toBe("/nzb/shared");
  } finally {
    await harness.cleanup();
  }
});

test("same release from two indexers yields distinct links, enclosures, and AIOStreams NZB identities", async () => {
  const harness = createHarness();
  try {
    const makeHandler =
      (origin: string): UpstreamHandler =>
      (_request, url) => {
        if (url.pathname !== "/api") {
          return new Response("not found", { status: 404 });
        }
        return new Response(
          rssFeed(
            [
              {
                title: "Same.Release.2024.1080p",
                guid: `same-guid-${origin}`,
                pubDate: "Mon, 01 Jan 2024 12:00:00 GMT",
                size: "1073741824",
                enclosureUrl: `${origin}/nzb/same?apikey=upstream`,
                enclosureLength: "1073741824",
              },
            ],
            origin,
          ),
          { status: 200, headers: { "Content-Type": "application/xml" } },
        );
      };
    harness.alpha.setHandler(makeHandler(harness.alpha.origin));
    harness.beta.setHandler(makeHandler(harness.beta.origin));

    const response = await harness.app.request(searchPath({ t: "search", q: "same" }));
    expect(response.status).toBe(200);
    const parsed = parseRss(await response.text());
    expect(parsed.items).toHaveLength(2);

    const links = parsed.items.map((item) => String(item.link ?? ""));
    const enclosures = parsed.items.map((item) => String(enclosureOf(item)["@_url"] ?? ""));
    expect(links).toEqual(enclosures);
    expect(new Set(links).size).toBe(2);
    expect(new Set(enclosures).size).toBe(2);

    // Mirror AIOStreams' canonicalNzbHash/hashNzbUrl (debrid/utils.ts):
    // a newznab /api?t=get|g&id=... URL keeps only t and id; otherwise the
    // query is stripped entirely, making every such URL hash identically.
    const aioStreamsNzbHash = (nzbUrl: string): string => {
      const url = new URL(nzbUrl);
      const pathName = url.pathname.replace(/\/$/, "");
      if (pathName.endsWith("/api")) {
        const params = url.searchParams;
        if (["get", "g"].includes(params.get("t") ?? "") && params.get("id")) {
          for (const key of Array.from(params.keys())) {
            if (key !== "t" && key !== "id") {
              params.delete(key);
            }
          }
          return createHash("md5").update(url.toString()).digest("hex");
        }
      }
      return createHash("md5").update(nzbUrl.split("?")[0].split("#")[0]).digest("hex");
    };
    const nzbHashes = enclosures.map(aioStreamsNzbHash);
    expect(new Set(nzbHashes).size).toBe(parsed.items.length);
    // AIOStreams' usenet dedup identity key is `infoHash:${stream.nzbUrl}`
    // (deduplicator.ts), where nzbUrl is the per-item enclosure URL.
    const dedupKeys = enclosures.map((url) => `infoHash:${url}`);
    expect(new Set(dedupKeys).size).toBe(parsed.items.length);
    expect(new Set(dedupKeys).size).toBe(2);
    for (const enclosureUrl of enclosures) {
      const url = new URL(enclosureUrl);
      expect(url.searchParams.get("id")).toBe(url.searchParams.get("guid"));
      expect(url.searchParams.get("apikey")).toBe(CLIENT_KEY);
    }
  } finally {
    await harness.cleanup();
  }
});

test("client search type t is forwarded to each upstream for movie, tvsearch, and search", async () => {
  const harness = createHarness();
  try {
    const respond = (_request: Request, url: URL) => {
      if (url.pathname !== "/api") {
        return new Response("not found", { status: 404 });
      }
      return new Response(
        rssFeed(
          [
            {
              title: "Type.Item",
              guid: "type-guid",
              size: "10",
              enclosureUrl: `${url.origin}/nzb/type`,
            },
          ],
          url.origin,
        ),
        { status: 200, headers: { "Content-Type": "application/xml" } },
      );
    };
    harness.alpha.setHandler(respond);
    harness.beta.setHandler(respond);
    for (const t of ["movie", "tvsearch", "search"]) {
      const response = await harness.app.request(searchPath({ t, q: "query" }));
      expect(response.status).toBe(200);
      const parsed = parseRss(await response.text());
      expect(parsed.items).toHaveLength(2);
      const alphaUrl = harness.alpha.requests[harness.alpha.requests.length - 1].url;
      const betaUrl = harness.beta.requests[harness.beta.requests.length - 1].url;
      expect(alphaUrl.searchParams.get("t")).toBe(t);
      expect(betaUrl.searchParams.get("t")).toBe(t);
    }
    expect(harness.alpha.requests).toHaveLength(3);
    expect(harness.beta.requests).toHaveLength(3);
  } finally {
    await harness.cleanup();
  }
});

test("production failure fixture: upstream without t returns Newznab error 200, with t returns items", async () => {
  const harness = createHarness();
  try {
    const errorBody =
      '<?xml version="1.0" encoding="UTF-8"?>\n<error code="200" description="Missing parameter"/>\n';
    const handler = (_request: Request, url: URL) => {
      if (url.pathname !== "/api") {
        return new Response("not found", { status: 404 });
      }
      if (url.searchParams.get("t") === null) {
        return new Response(errorBody, {
          status: 200,
          headers: { "Content-Type": "application/xml" },
        });
      }
      return new Response(
        rssFeed(
          [
            {
              title: "Production.Item",
              guid: "prod-guid",
              size: "100",
              enclosureUrl: `${url.origin}/nzb/prod`,
            },
          ],
          url.origin,
        ),
        { status: 200, headers: { "Content-Type": "application/xml" } },
      );
    };
    harness.alpha.setHandler(handler);
    harness.beta.setHandler(handler);
    const response = await harness.app.request(
      searchPath({ t: "tvsearch", tvdbid: "12345", season: "1", ep: "1" }),
    );
    expect(response.status).toBe(200);
    const parsed = parseRss(await response.text());
    expect(parsed.items).toHaveLength(2);
    expect(parsed.items.every((item) => item.title === "Production.Item")).toBe(true);
    expect(
      parsed.items
        .map((item) => itemAttrs(item))
        .map((attrs) => attrs.find((a) => a.name === "sourceIndexerName")?.value),
    ).toEqual(["alpha", "beta"]);
    for (const upstream of [harness.alpha, harness.beta]) {
      expect(upstream.requests).toHaveLength(1);
      expect(upstream.requests[0].url.searchParams.get("t")).toBe("tvsearch");
      expect(upstream.requests[0].url.searchParams.get("apikey")).toBe(
        upstream === harness.alpha ? ALPHA_KEY : BETA_KEY,
      );
    }
  } finally {
    await harness.cleanup();
  }
});

test("grab via emitted enclosure URL streams exact upstream bytes with NZB headers and injected key", async () => {
  const nzbBytes = new Uint8Array([
    0x4e, 0x5a, 0x42, 0x2d, 0x44, 0x41, 0x54, 0x41, 0x00, 0xff, 0x0a,
  ]);
  const harness = createHarness();
  try {
    harness.alpha.setHandler((_request, url) => {
      if (url.pathname === "/api") {
        return new Response(
          rssFeed(
            [
              {
                title: "Grab.Release",
                guid: "grab-guid",
                size: "50",
                enclosureUrl: `${harness.alpha.origin}/nzb/release?apikey=${ALPHA_KEY}&i=1`,
                enclosureLength: "50",
              },
            ],
            harness.alpha.origin,
          ),
          { status: 200, headers: { "Content-Type": "application/xml" } },
        );
      }
      if (url.pathname === "/nzb/release") {
        return new Response(nzbBytes, {
          status: 200,
          headers: {
            "Content-Type": "application/x-nzb",
            "Content-Disposition": 'attachment; filename="release.nzb"',
          },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const search = await harness.app.request(searchPath({ t: "search", q: "grab" }));
    expect(search.status).toBe(200);
    const parsed = parseRss(await search.text());
    expect(parsed.items).toHaveLength(1);
    const enclosureUrl = String(enclosureOf(parsed.items[0])["@_url"] ?? "");
    expect(enclosureUrl.startsWith("https://agg.example.com/api?t=get&guid=")).toBe(true);
    const url = new URL(enclosureUrl);
    expect(url.searchParams.get("apikey")).toBe(CLIENT_KEY);
    const token = url.searchParams.get("guid") ?? "";
    const payload = decodeTokenPayload(token);
    expect(payload.indexer).toBe("alpha");
    expect(JSON.stringify(payload)).not.toContain(ALPHA_KEY);
    const payloadUrl = new URL(String(payload.url));
    expect(payloadUrl.pathname).toBe("/nzb/release");
    expect(payloadUrl.searchParams.has("apikey")).toBe(false);
    expect(payloadUrl.searchParams.get("i")).toBe("1");

    const grab = await harness.app.fetch(new Request(enclosureUrl));
    expect(grab.status).toBe(200);
    expect(grab.headers.get("content-type")).toBe("application/x-nzb");
    const disposition = grab.headers.get("content-disposition") ?? "";
    expect(disposition.startsWith("attachment;")).toBe(true);
    expect(disposition).toMatch(/filename="[^"]+\.nzb"/u);
    const received = new Uint8Array(await grab.arrayBuffer());
    expect(Array.from(received)).toEqual(Array.from(nzbBytes));

    const grabRequests = harness.alpha.requests.filter(
      (entry) => entry.url.pathname === "/nzb/release",
    );
    expect(grabRequests).toHaveLength(1);
    expect(grabRequests[0].url.searchParams.get("apikey")).toBe(ALPHA_KEY);
    expect(grabRequests[0].url.searchParams.get("i")).toBe("1");

    const ignored = await harness.app.fetch(
      new Request(`${enclosureUrl}&url=http://169.254.169.254/latest/meta-data/`),
    );
    expect(ignored.status).toBe(200);
    const ignoredBytes = new Uint8Array(await ignored.arrayBuffer());
    expect(Array.from(ignoredBytes)).toEqual(Array.from(nzbBytes));
    const releaseRequests = harness.alpha.requests.filter(
      (entry) => entry.url.pathname === "/nzb/release",
    );
    expect(releaseRequests).toHaveLength(2);
    expect(harness.alpha.requests.some((entry) => entry.url.hostname === "169.254.169.254")).toBe(
      false,
    );
  } finally {
    await harness.cleanup();
  }
});

test("auth failures, unknown search types, and foreign-origin enclosure drops behave per spec", async () => {
  const harness = createHarness();
  try {
    const missingAuth = await harness.app.request("/api?t=caps");
    expectXmlError(missingAuth, 401, "100", await missingAuth.text());

    const wrongQueryWithHeader = await harness.app.fetch(
      new Request("http://localhost/api?t=caps&apikey=wrong", {
        headers: { "X-Api-Key": CLIENT_KEY },
      }),
    );
    expectXmlError(wrongQueryWithHeader, 401, "100", await wrongQueryWithHeader.text());

    const headerAuth = await harness.app.fetch(
      new Request("http://localhost/api?t=caps", {
        headers: { "X-Api-Key": CLIENT_KEY },
      }),
    );
    expect(headerAuth.status).toBe(200);
    await headerAuth.text();

    const unknownType = await harness.app.request(
      `/api?t=music&apikey=${encodeURIComponent(CLIENT_KEY)}`,
    );
    expectXmlError(unknownType, 400, "200", await unknownType.text());

    const missingType = await harness.app.request(`/api?apikey=${encodeURIComponent(CLIENT_KEY)}`);
    expectXmlError(missingType, 400, "200", await missingType.text());
    expect(harness.alpha.requests).toHaveLength(0);
    expect(harness.beta.requests).toHaveLength(0);

    harness.alpha.setHandler((_request, url) => {
      if (url.pathname !== "/api") {
        return new Response("not found", { status: 404 });
      }
      return new Response(
        rssFeed(
          [
            {
              title: "Valid.Alpha",
              guid: "valid-alpha",
              pubDate: "Tue, 02 Jan 2024 00:00:00 GMT",
              size: "100",
              enclosureUrl: `${harness.alpha.origin}/nzb/valid-alpha`,
            },
            {
              title: "Foreign.Item",
              guid: "foreign-item",
              pubDate: "Wed, 03 Jan 2024 00:00:00 GMT",
              size: "100",
              enclosureUrl: "https://evil.example/nzb/evil.nzb",
            },
          ],
          harness.alpha.origin,
        ),
        { status: 200, headers: { "Content-Type": "application/xml" } },
      );
    });
    harness.beta.setHandler((_request, url) => {
      if (url.pathname !== "/api") {
        return new Response("not found", { status: 404 });
      }
      return new Response(
        rssFeed(
          [
            {
              title: "Valid.Beta",
              guid: "valid-beta",
              pubDate: "Mon, 01 Jan 2024 00:00:00 GMT",
              size: "100",
              enclosureUrl: `${harness.beta.origin}/nzb/valid-beta`,
            },
          ],
          harness.beta.origin,
        ),
        { status: 200, headers: { "Content-Type": "application/xml" } },
      );
    });

    const search = await harness.app.request(searchPath({ t: "search", q: "foreign" }));
    expect(search.status).toBe(200);
    const body = await search.text();
    expect(body).not.toContain("evil.example");
    const parsed = parseRss(body);
    expect(parsed.items.map((item) => item.title).sort()).toEqual(["Valid.Alpha", "Valid.Beta"]);
    expect(parsed.response["@_total"]).toBe("2");

    const metricsBody = await (await harness.app.request("/metrics")).text();
    expect(metricsBody).toContain(
      'aggregator_indexer_errors_total{indexer="alpha",reason="invalid_response"} 0',
    );
    expect(metricsBody).toContain('aggregator_search_results_total{indexer="alpha"} 2');
  } finally {
    await harness.cleanup();
  }
});

test("cross-origin redirect on grab is rejected with 500 code 900 and no request or apikey to the foreign host", async () => {
  const harness = createHarness();
  const foreign = startFakeUpstream(
    () =>
      new Response("FOREIGN-NZB", {
        status: 200,
        headers: { "Content-Type": "application/x-nzb" },
      }),
  );
  try {
    harness.alpha.setHandler((_request, url) => {
      if (url.pathname === "/api") {
        return new Response(
          rssFeed(
            [
              {
                title: "Redirect.Release",
                guid: "redirect-guid",
                enclosureUrl: `${harness.alpha.origin}/nzb/redirect`,
              },
            ],
            harness.alpha.origin,
          ),
          { status: 200, headers: { "Content-Type": "application/xml" } },
        );
      }
      if (url.pathname === "/nzb/redirect") {
        return new Response(null, {
          status: 302,
          headers: { Location: `${foreign.origin}/leak.nzb` },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const search = await harness.app.request(searchPath({ t: "movie", q: "redirect" }));
    expect(search.status).toBe(200);
    const parsed = parseRss(await search.text());
    expect(parsed.items).toHaveLength(1);
    const enclosureUrl = String(enclosureOf(parsed.items[0])["@_url"] ?? "");

    const grab = await harness.app.fetch(new Request(enclosureUrl));
    const body = await grab.text();
    expectXmlError(grab, 500, "900", body);
    expect(body).not.toContain("FOREIGN-NZB");
    expect(body).not.toContain(foreign.origin);

    expect(foreign.requests).toHaveLength(0);
    const redirectHop = harness.alpha.requests.find(
      (entry) => entry.url.pathname === "/nzb/redirect",
    );
    expect(redirectHop?.url.searchParams.get("apikey")).toBe(ALPHA_KEY);

    const metricsBody = await (await harness.app.request("/metrics")).text();
    expect(metricsBody).toContain(
      'aggregator_indexer_errors_total{indexer="alpha",reason="invalid_response"} 1',
    );
    expect(metricsBody).not.toContain('aggregator_grabs_total{indexer="alpha"} 1');
  } finally {
    await foreign.stop();
    await harness.cleanup();
  }
});

test("metrics endpoint reflects searches, per-indexer requests/status, grabs, errors, and active gauges", async () => {
  const harness = createHarness();
  try {
    harness.alpha.setHandler((_request, url) => {
      if (url.pathname === "/api") {
        if (url.searchParams.get("q") === "foreign") {
          return new Response(
            rssFeed(
              [
                {
                  title: "Dropped.Item",
                  guid: "dropped-guid",
                  enclosureUrl: "https://evil.example/nzb/dropped.nzb",
                },
              ],
              harness.alpha.origin,
            ),
            { status: 200, headers: { "Content-Type": "application/xml" } },
          );
        }
        return new Response(
          rssFeed(
            [
              {
                title: "Metric.One",
                guid: "m1",
                pubDate: "Tue, 02 Jan 2024 00:00:00 GMT",
                size: "100",
                enclosureUrl: `${harness.alpha.origin}/nzb/ok`,
              },
              {
                title: "Metric.Two",
                guid: "m2",
                pubDate: "Mon, 01 Jan 2024 00:00:00 GMT",
                size: "200",
                enclosureUrl: `${harness.alpha.origin}/nzb/ok2`,
              },
            ],
            harness.alpha.origin,
          ),
          { status: 200, headers: { "Content-Type": "application/xml" } },
        );
      }
      if (url.pathname === "/nzb/ok") {
        return new Response("OK-NZB", {
          status: 200,
          headers: {
            "Content-Type": "application/x-nzb",
            "Content-Disposition": 'attachment; filename="ok.nzb"',
          },
        });
      }
      return new Response("not found", { status: 404 });
    });
    harness.beta.setHandler(() => new Response("unavailable", { status: 503 }));

    const searchOne = await harness.app.request(searchPath({ t: "movie", q: "metrics" }));
    expect(searchOne.status).toBe(200);
    const parsedOne = parseRss(await searchOne.text());
    expect(parsedOne.items).toHaveLength(2);
    const enclosureUrl = String(enclosureOf(parsedOne.items[0])["@_url"] ?? "");

    const grab = await harness.app.fetch(new Request(enclosureUrl));
    expect(grab.status).toBe(200);
    expect(await grab.text()).toBe("OK-NZB");

    const searchTwo = await harness.app.request(searchPath({ t: "movie", q: "foreign" }));
    expect(searchTwo.status).toBe(200);
    const parsedTwo = parseRss(await searchTwo.text());
    expect(parsedTwo.items).toHaveLength(0);
    expect(parsedTwo.response["@_total"]).toBe("0");

    const metrics = await harness.app.fetch(new Request("http://localhost/metrics"));
    expect(metrics.status).toBe(200);
    expect(metrics.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    const body = await metrics.text();

    expect(body).toContain("aggregator_searches_total 2");
    expect(body).toContain("aggregator_search_duration_seconds_count 2");
    expect(body).toContain('aggregator_search_results_total{indexer="alpha"} 3');
    expect(body).toContain('aggregator_indexer_requests_total{indexer="alpha",status="success"} 3');
    expect(body).toContain('aggregator_indexer_requests_total{indexer="beta",status="error"} 2');
    expect(body).toContain(
      'aggregator_indexer_errors_total{indexer="beta",reason="http_status"} 2',
    );
    expect(body).toContain(
      'aggregator_indexer_errors_total{indexer="alpha",reason="invalid_response"} 0',
    );
    expect(body).toContain('aggregator_grabs_total{indexer="alpha"} 1');
    expect(body).toContain('aggregator_grab_duration_seconds_count{indexer="alpha"} 1');
    expect(body).toContain('aggregator_indexer_request_duration_seconds_count{indexer="alpha"} 3');
    expect(body).toContain('aggregator_indexer_request_duration_seconds_count{indexer="beta"} 2');
    expect(body).toContain(
      'aggregator_indexer_request_duration_seconds_bucket{indexer="alpha",le="+Inf"} 3',
    );
    expect(body).toContain('aggregator_active_upstream_requests{indexer="alpha"} 0');
    expect(body).toContain('aggregator_active_upstream_requests{indexer="beta"} 0');

    expect(body).not.toContain(CLIENT_KEY);
    expect(body).not.toContain(ALPHA_KEY);
    expect(body).not.toContain(BETA_KEY);
    expect(body).not.toContain(GRAB_SECRET);
  } finally {
    await harness.cleanup();
  }
});

test("no files are written during search, grab, metrics, and health operations", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "nzb-no-write-"));
  const originalCwd = process.cwd();
  const harness = createHarness();
  try {
    process.chdir(workDir);
    const before = readdirSync(workDir).sort();
    expect(before).toEqual([]);

    harness.alpha.setHandler((_request, url) => {
      if (url.pathname === "/api") {
        return new Response(
          rssFeed(
            [
              {
                title: "No.Write.Release",
                guid: "no-write-guid",
                size: "10",
                enclosureUrl: `${harness.alpha.origin}/nzb/no-write`,
              },
            ],
            harness.alpha.origin,
          ),
          { status: 200, headers: { "Content-Type": "application/xml" } },
        );
      }
      if (url.pathname === "/nzb/no-write") {
        return new Response("NZB-NO-WRITE", {
          status: 200,
          headers: {
            "Content-Type": "application/x-nzb",
            "Content-Disposition": 'attachment; filename="no-write.nzb"',
          },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const search = await harness.app.request(searchPath({ t: "search", q: "no-write" }));
    expect(search.status).toBe(200);
    const parsed = parseRss(await search.text());
    expect(parsed.items).toHaveLength(1);
    const enclosureUrl = String(enclosureOf(parsed.items[0])["@_url"] ?? "");
    const grab = await harness.app.fetch(new Request(enclosureUrl));
    expect(grab.status).toBe(200);
    expect(await grab.text()).toBe("NZB-NO-WRITE");

    const health = await harness.app.request("/healthz");
    expect(health.status).toBe(200);
    await health.text();
    const ready = await harness.app.request("/readyz");
    expect(ready.status).toBe(200);
    await ready.text();
    const metrics = await harness.app.request("/metrics");
    expect(metrics.status).toBe(200);
    await metrics.text();

    expect(readdirSync(workDir).sort()).toEqual(before);
  } finally {
    process.chdir(originalCwd);
    await harness.cleanup();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("AIOStreams-shape smoke: parsed caps, tvsearch with apikey last, nzb enclosure type, and grab", async () => {
  const nzbBytes = new TextEncoder().encode("TV-NZB-DATA");
  const harness = createHarness();
  try {
    harness.alpha.setHandler((_request, url) => {
      if (url.pathname === "/api") {
        return new Response(
          rssFeed(
            [
              {
                title: "TV.Show.S02E03",
                guid: "tv-guid",
                pubDate: "Tue, 02 Jan 2024 00:00:00 GMT",
                size: "123456",
                enclosureUrl: `${harness.alpha.origin}/nzb/tv.nzb?i=1`,
                enclosureType: "application/x-nzb",
                enclosureLength: "123456",
              },
            ],
            harness.alpha.origin,
          ),
          { status: 200, headers: { "Content-Type": "application/xml" } },
        );
      }
      if (url.pathname === "/nzb/tv.nzb") {
        return new Response(nzbBytes, {
          status: 200,
          headers: {
            "Content-Type": "application/x-nzb",
            "Content-Disposition": 'attachment; filename="tv.nzb"',
          },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const capsResponse = await harness.app.request(
      `/api?t=caps&apikey=${encodeURIComponent(CLIENT_KEY)}`,
    );
    expect(capsResponse.status).toBe(200);
    const caps = parseCaps(await capsResponse.text());
    expect(asRecord(caps.server)["@_title"]).toBe("Test Aggregator");
    expect(asRecord(caps.limits)["@_max"]).toBe("500");
    expect(asRecord(caps.limits)["@_default"]).toBe("100");
    const searching = asRecord(caps.searching);
    expect(asRecord(searching["movie-search"])["@_available"]).toBe("yes");
    expect(asRecord(searching["tv-search"])["@_available"]).toBe("yes");
    expect(asRecord(searching.search)["@_available"]).toBe("yes");
    expect(capsCategoryIds(caps)).toContain("2000");
    expect(capsCategoryIds(caps)).toContain("5000");
    expect(harness.alpha.requests).toHaveLength(0);
    expect(harness.beta.requests).toHaveLength(0);

    const aioStreamsPath = `/api?t=tvsearch&extended=1&limit=100&tvdbid=12345&season=2&ep=3&apikey=${encodeURIComponent(CLIENT_KEY)}`;
    const searchResponse = await harness.app.request(aioStreamsPath);
    expect(searchResponse.status).toBe(200);
    expect(harness.alpha.requests).toHaveLength(1);
    expect(harness.beta.requests).toHaveLength(1);

    const alphaQuery = harness.alpha.requests[0].url.searchParams;
    expect(alphaQuery.get("t")).toBe("tvsearch");
    expect(alphaQuery.get("extended")).toBe("1");
    expect(alphaQuery.get("limit")).toBe("100");
    expect(alphaQuery.get("offset")).toBe("0");
    expect(alphaQuery.get("tvdbid")).toBe("12345");
    expect(alphaQuery.get("season")).toBe("2");
    expect(alphaQuery.get("ep")).toBe("3");
    expect(alphaQuery.get("cat")).toBe(DEFAULT_CATS);
    expect(alphaQuery.get("apikey")).toBe(ALPHA_KEY);
    expect(harness.alpha.requests[0].url.href).not.toContain(CLIENT_KEY);

    const parsed = parseRss(await searchResponse.text());
    expect(parsed.items).toHaveLength(1);
    const item = parsed.items[0];
    expect(item.title).toBe("TV.Show.S02E03");
    expect(itemAttrs(item)).toContainEqual({ name: "sourceIndexerName", value: "alpha" });
    const enclosure = enclosureOf(item);
    expect(String(enclosure["@_type"] ?? "").toLowerCase()).toContain("nzb");
    const enclosureUrl = String(enclosure["@_url"] ?? "");
    expect(item.link).toBe(enclosureUrl);
    expect(enclosureUrl.startsWith("https://agg.example.com/api?t=get&guid=")).toBe(true);
    expect(enclosureUrl).toContain(`apikey=${encodeURIComponent(CLIENT_KEY)}`);
    expect(new URL(enclosureUrl).searchParams.get("id")).toBe(
      new URL(enclosureUrl).searchParams.get("guid"),
    );

    const grab = await harness.app.fetch(new Request(enclosureUrl));
    expect(grab.status).toBe(200);
    expect(grab.headers.get("content-type")).toBe("application/x-nzb");
    expect(grab.headers.get("content-disposition")).toContain("tv.nzb");
    const bytes = new Uint8Array(await grab.arrayBuffer());
    expect(Array.from(bytes)).toEqual(Array.from(nzbBytes));

    const grabRequest = harness.alpha.requests.find(
      (entry) => entry.url.pathname === "/nzb/tv.nzb",
    );
    expect(grabRequest?.url.searchParams.get("apikey")).toBe(ALPHA_KEY);
    expect(grabRequest?.url.searchParams.get("i")).toBe("1");
  } finally {
    await harness.cleanup();
  }
});

test("request logs record search identity and per-indexer outcomes, gating raw titles on logTitles", async () => {
  const harness = createHarness({ logLevel: "info" });
  try {
    harness.alpha.setHandler((_request, url) => {
      if (url.pathname === "/api") {
        return new Response(
          rssFeed(
            [
              {
                title: "The.Sopranos.S02E09",
                guid: "sop-1",
                size: "123456",
                enclosureUrl: `${harness.alpha.origin}/nzb/sop-1.nzb`,
              },
            ],
            harness.alpha.origin,
          ),
          { status: 200, headers: { "Content-Type": "application/xml" } },
        );
      }
      return new Response("not found", { status: 404 });
    });
    harness.beta.setHandler(() => new Response("upstream down", { status: 503 }));

    const response = await harness.app.request(
      searchPath({ t: "tvsearch", tvdbid: "75299", season: "2", ep: "9", q: "The Sopranos" }),
    );
    expect(response.status).toBe(200);
    const xml = await response.text();
    expect(xml).toContain("The.Sopranos.S02E09");

    const logs = harness.logs();
    expect(logs).not.toContain("The Sopranos");
    expect(logs).not.toContain(CLIENT_KEY);
    expect(logs).not.toContain(ALPHA_KEY);
    expect(logs).not.toContain(BETA_KEY);
    const searchLog = parseJsonLines(logs).find(
      (line) =>
        line.msg === "request" && typeof line.path === "string" && line.path.includes("t=tvsearch"),
    );
    expect(searchLog).toMatchObject({
      tvdbid: "75299",
      season: "2",
      ep: "9",
      qHash: "5451e7723393",
      items: 1,
      total: 1,
      indexers: {
        alpha: { status: "success", items: 1 },
        beta: { status: "error", reason: "http_status" },
      },
    });
    expect(searchLog).not.toHaveProperty("q");
    expect(searchLog).not.toHaveProperty("guid");
    expect(String(searchLog?.path)).toBe("/api?t=tvsearch");
  } finally {
    await harness.cleanup();
  }

  const rawHarness = createHarness({ logLevel: "info", logTitles: true });
  try {
    rawHarness.alpha.setHandler((_request, url) => {
      if (url.pathname === "/api") {
        return new Response(
          rssFeed(
            [
              {
                title: "The.Sopranos.S02E09",
                guid: "sop-1",
                size: "123456",
                enclosureUrl: `${rawHarness.alpha.origin}/nzb/sop-1.nzb`,
              },
            ],
            rawHarness.alpha.origin,
          ),
          { status: 200, headers: { "Content-Type": "application/xml" } },
        );
      }
      return new Response("not found", { status: 404 });
    });
    const response = await rawHarness.app.request(searchPath({ t: "search", q: "The Sopranos" }));
    expect(response.status).toBe(200);
    await response.text();
    const rawLogs = rawHarness.logs();
    expect(rawLogs).toContain("The Sopranos");
    const rawRequestLog = parseJsonLines(rawLogs).find(
      (line) =>
        line.msg === "request" && typeof line.path === "string" && line.path.includes("t=search"),
    );
    expect(rawRequestLog?.q).toBe("The Sopranos");
    expect(rawRequestLog?.qHash).toBe("5451e7723393");
  } finally {
    await rawHarness.cleanup();
  }
});

const LANGUAGE_FEED_ITEMS: FeedItem[] = [
  {
    title: "Movie.High.2024.GERMAN.DL.1080p",
    guid: "lang-high",
    size: "1000",
  },
  {
    title: "Movie.Medium.German.DL.1080p",
    guid: "lang-medium",
    size: "1001",
  },
  {
    title: "Movie.Unmarked.2024.1080p.BluRay.x264",
    guid: "lang-unmarked",
    size: "1002",
  },
  {
    title: "Movie.Upstream.2024.GERMAN.DL.1080p",
    guid: "lang-upstream",
    size: "1003",
    attrs: [{ name: "language", value: "French" }],
  },
];

function languageFeedHandler(origin: string): () => Response {
  return () =>
    new Response(rssFeed(LANGUAGE_FEED_ITEMS, origin), {
      status: 200,
      headers: { "Content-Type": "application/xml" },
    });
}

test("language inference integration: enabled emits attrs and log summary; upstream untouched; disabled emits none", async () => {
  const enabled = createHarness({
    logLevel: "info",
    languageInference: { enabled: true, minConfidence: "medium" },
  });
  try {
    enabled.alpha.setHandler((_request, url) => {
      if (url.pathname === "/api") {
        return languageFeedHandler(enabled.alpha.origin)();
      }
      return new Response("not found", { status: 404 });
    });
    enabled.beta.setHandler(() => new Response("upstream down", { status: 503 }));

    const response = await enabled.app.request(searchPath({ t: "movie", q: "Movie" }));
    expect(response.status).toBe(200);
    const xml = await response.text();
    const parsed = parseRss(xml);
    expect(parsed.items).toHaveLength(4);
    const byTitle = new Map(parsed.items.map((item) => [nodeText(item.title), item] as const));

    const high = itemAttrs(byTitle.get("Movie.High.2024.GERMAN.DL.1080p") ?? {});
    expect(high).toContainEqual({ name: "language", value: "German,English" });
    expect(high).toContainEqual({ name: "aggregatorLanguageSource", value: "regex" });
    expect(high).toContainEqual({ name: "aggregatorLanguageConfidence", value: "high" });
    expect(high).toContainEqual({ name: "aggregatorLanguageMatched", value: "GERMAN.DL" });

    const medium = itemAttrs(byTitle.get("Movie.Medium.German.DL.1080p") ?? {});
    expect(medium).toContainEqual({ name: "language", value: "German,English" });
    expect(medium).toContainEqual({ name: "aggregatorLanguageConfidence", value: "medium" });

    const unmarked = itemAttrs(byTitle.get("Movie.Unmarked.2024.1080p.BluRay.x264") ?? {});
    expect(unmarked.some((attr) => attr.name === "language")).toBe(false);
    expect(unmarked.some((attr) => attr.name.startsWith("aggregatorLanguage"))).toBe(false);

    const upstream = itemAttrs(byTitle.get("Movie.Upstream.2024.GERMAN.DL.1080p") ?? {});
    expect(upstream.filter((attr) => attr.name === "language")).toEqual([
      { name: "language", value: "French" },
    ]);
    expect(upstream.some((attr) => attr.name === "subs")).toBe(false);
    expect(upstream.some((attr) => attr.name.startsWith("aggregatorLanguage"))).toBe(false);

    const logs = enabled.logs();
    expect(logs).not.toContain("Movie.High");
    expect(logs).not.toContain(CLIENT_KEY);
    const searchLog = parseJsonLines(logs).find(
      (line) =>
        line.msg === "request" && typeof line.path === "string" && line.path.includes("t=movie"),
    );
    expect(searchLog?.languages).toEqual({ inferred: 2, high: 1, medium: 1, abstained: 2 });
  } finally {
    await enabled.cleanup();
  }

  const disabled = createHarness({ logLevel: "info" });
  try {
    disabled.alpha.setHandler((_request, url) => {
      if (url.pathname === "/api") {
        return languageFeedHandler(disabled.alpha.origin)();
      }
      return new Response("not found", { status: 404 });
    });
    disabled.beta.setHandler(() => new Response("upstream down", { status: 503 }));

    const response = await disabled.app.request(searchPath({ t: "movie", q: "Movie" }));
    expect(response.status).toBe(200);
    const xml = await response.text();
    expect(xml).not.toContain('name="aggregatorLanguage');
    const parsed = parseRss(xml);
    for (const item of parsed.items) {
      const attrs = itemAttrs(item);
      if (nodeText(item.title) === "Movie.Upstream.2024.GERMAN.DL.1080p") {
        expect(attrs.filter((attr) => attr.name === "language")).toEqual([
          { name: "language", value: "French" },
        ]);
      } else {
        expect(attrs.some((attr) => attr.name === "language" || attr.name === "subs")).toBe(false);
      }
    }
    const searchLog = parseJsonLines(disabled.logs()).find(
      (line) =>
        line.msg === "request" && typeof line.path === "string" && line.path.includes("t=movie"),
    );
    expect(searchLog?.languages).toEqual({ inferred: 0, high: 0, medium: 0, abstained: 4 });
  } finally {
    await disabled.cleanup();
  }
});

test("disabled language inference emits no attrs and no provenance even with markers", async () => {
  // The enabled-path assertions above cover the response shape; this test
  // pins the default-off invariant directly through the app route.
  const harness = createHarness({ logLevel: "error" });
  try {
    harness.alpha.setHandler((_request, url) => {
      if (url.pathname === "/api") {
        return new Response(
          rssFeed(
            [
              {
                title: "Movie.2024.VOSTFR.1080p",
                guid: "vostfr",
                size: "10",
                enclosureUrl: `${harness.alpha.origin}/nzb/vostfr`,
              },
            ],
            harness.alpha.origin,
          ),
          { status: 200, headers: { "Content-Type": "application/xml" } },
        );
      }
      return new Response("not found", { status: 404 });
    });
    const response = await harness.app.request(searchPath({ t: "movie", q: "Movie" }));
    expect(response.status).toBe(200);
    const xml = await response.text();
    expect(xml).not.toContain('name="language"');
    expect(xml).not.toContain('name="subs"');
    expect(xml).not.toContain('name="aggregatorLanguage');
  } finally {
    await harness.cleanup();
  }
});

test("fresh process metrics expose pre-registered zero series for configured indexers", async () => {
  const harness = createHarness();
  try {
    const body = await (await harness.app.request("/metrics")).text();
    expect(body).toContain('aggregator_search_duration_seconds_bucket{le="0.1"} 0');
    expect(body).toContain("aggregator_search_duration_seconds_count 0");
    expect(body).toContain(
      'aggregator_indexer_request_duration_seconds_bucket{indexer="alpha",le="0.5"} 0',
    );
    expect(body).toContain(
      'aggregator_indexer_request_duration_seconds_bucket{indexer="beta",le="+Inf"} 0',
    );
    expect(body).toContain('aggregator_indexer_requests_total{indexer="alpha",status="success"} 0');
    expect(body).toContain('aggregator_indexer_requests_total{indexer="beta",status="timeout"} 0');
    expect(body).toContain('aggregator_indexer_errors_total{indexer="alpha",reason="network"} 0');
    expect(body).toContain('aggregator_search_results_total{indexer="beta"} 0');
    expect(body).toContain('aggregator_grabs_total{indexer="alpha"} 0');
    expect(body).toContain('aggregator_grab_duration_seconds_count{indexer="beta"} 0');
    expect(body).toContain('aggregator_active_upstream_requests{indexer="alpha"} 0');
    expect(harness.alpha.requests).toHaveLength(0);
    expect(harness.beta.requests).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("paging returns 150 results across two upstream pages with total 150", async () => {
  const total = 150;
  const harness = createHarness({
    logLevel: "info",
    maxResults: 1000,
    maxUpstreamLimit: 100,
    maxUpstreamPages: 2,
  });
  try {
    harness.alpha.setHandler((_request, url) => {
      if (url.pathname !== "/api") {
        return new Response("not found", { status: 404 });
      }
      const offset = Number(url.searchParams.get("offset") ?? "0");
      const limit = Number(url.searchParams.get("limit") ?? "100");
      const count = Math.max(0, Math.min(limit, total - offset));
      const items: FeedItem[] = Array.from({ length: count }, (_, index) => {
        const absoluteIndex = offset + index;
        return {
          title: `Paged.Release.${absoluteIndex}`,
          guid: `paged-guid-${absoluteIndex}`,
          pubDate: new Date(Date.UTC(2024, 0, 1) + absoluteIndex * 1000).toUTCString(),
          size: String(1000 + absoluteIndex),
          enclosureUrl: `${url.origin}/nzb/paged-${absoluteIndex}`,
        };
      });
      return new Response(rssFeed(items, url.origin, { offset, total }), {
        status: 200,
        headers: { "Content-Type": "application/xml" },
      });
    });
    harness.beta.setHandler((_request, url) => {
      if (url.pathname !== "/api") {
        return new Response("not found", { status: 404 });
      }
      return new Response(rssFeed([], url.origin, { offset: 0, total: 0 }), {
        status: 200,
        headers: { "Content-Type": "application/xml" },
      });
    });

    const response = await harness.app.request(
      searchPath({ t: "tvsearch", tvdbid: "12345", season: "1", limit: "1000" }),
    );
    expect(response.status).toBe(200);
    const parsed = parseRss(await response.text());
    expect(parsed.items).toHaveLength(150);
    expect(parsed.response["@_offset"]).toBe("0");
    expect(parsed.response["@_total"]).toBe("150");

    expect(harness.alpha.requests.map((entry) => entry.url.searchParams.get("offset"))).toEqual([
      "0",
      "100",
    ]);
    expect(harness.alpha.requests.map((entry) => entry.url.searchParams.get("limit"))).toEqual([
      "100",
      "100",
    ]);
    expect(harness.beta.requests).toHaveLength(1);

    const searchLog = parseJsonLines(harness.logs()).find(
      (line) =>
        line.msg === "request" && typeof line.path === "string" && line.path.includes("limit=1000"),
    );
    expect(searchLog?.items).toBe(150);
    expect(searchLog?.total).toBe(150);
    expect(searchLog?.indexers).toEqual({
      alpha: { status: "success", items: 150, pages: 2, upstreamTotal: 150 },
      beta: { status: "success", items: 0, pages: 1, upstreamTotal: 0 },
    });

    const metricsBody = await (await harness.app.request("/metrics")).text();
    expect(metricsBody).toContain(
      'aggregator_indexer_requests_total{indexer="alpha",status="success"} 2',
    );
    expect(metricsBody).toContain('aggregator_search_results_total{indexer="alpha"} 150');
  } finally {
    await harness.cleanup();
  }
});

test("HTTP integration: quota skips indexers, logs quota fields, serves quota metrics, and returns XML error on grab", async () => {
  const nowMs = Date.parse("2026-06-15T10:00:00Z");
  const quotaStore = createMemoryQuotaStore({ now: () => nowMs });
  const apiQuota = { limit: 3, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
  const nzbQuota = { limit: 1, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
  const harness = createHarness({
    logLevel: "info",
    maxUpstreamLimit: 2,
    maxUpstreamPages: 2,
    quotas: {
      alpha: { api: apiQuota, nzb: nzbQuota },
      beta: { api: apiQuota },
    },
    now: () => nowMs,
    quotaStore,
  });
  const paginated = (origin: string) => (_req: Request, url: URL) => {
    if (url.pathname === "/api") {
      const offset = Number(url.searchParams.get("offset") ?? "0");
      return new Response(
        rssFeed(
          [
            { title: `${origin}-item-${offset + 1}`, guid: `${origin}-g-${offset + 1}` },
            { title: `${origin}-item-${offset + 2}`, guid: `${origin}-g-${offset + 2}` },
          ],
          origin,
          { offset, total: 10 },
        ),
        { headers: { "Content-Type": "application/rss+xml" } },
      );
    }
    return new Response("NZB-DATA", {
      status: 200,
      headers: { "Content-Type": "application/x-nzb" },
    });
  };
  try {
    harness.alpha.setHandler(paginated(harness.alpha.origin));
    harness.beta.setHandler(paginated(harness.beta.origin));

    // Search 1: both indexers fetch 2 pages (2 api units each).
    const first = await harness.app.request(searchPath({ t: "search", q: "x", limit: "6" }));
    expect(first.status).toBe(200);
    expect(harness.alpha.requests).toHaveLength(2);
    expect(harness.beta.requests).toHaveLength(2);

    // Search 2: page 1 allowed (3rd unit), page 2 denied -> partial quota_api.
    const second = await harness.app.request(searchPath({ t: "search", q: "x", limit: "6" }));
    expect(second.status).toBe(200);
    expect(harness.alpha.requests).toHaveLength(3);
    expect(harness.beta.requests).toHaveLength(3);

    // Search 3: page 1 denied -> skipped, no upstream calls.
    const third = await harness.app.request(searchPath({ t: "search", q: "x", limit: "6" }));
    expect(third.status).toBe(200);
    expect(harness.alpha.requests).toHaveLength(3);
    expect(harness.beta.requests).toHaveLength(3);

    const logLines = harness
      .logs()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const requestLogs = logLines.filter((entry) => entry.msg === "request");
    const lastSearch = requestLogs
      .filter((entry) => String(entry.path).startsWith("/api?t=search"))
      .at(-1);
    expect(lastSearch).toBeDefined();
    const indexers = lastSearch?.indexers as Record<string, Record<string, unknown>>;
    expect(indexers.alpha).toMatchObject({
      status: "skipped",
      reason: "quota_api",
      pages: 0,
      quota: { unit: "api", used: 3, limit: 3 },
    });
    expect(indexers.beta).toMatchObject({ status: "skipped", reason: "quota_api" });
    const partialSearch = requestLogs
      .filter((entry) => String(entry.path).startsWith("/api?t=search"))
      .at(-2);
    const partialIndexers = partialSearch?.indexers as Record<string, Record<string, unknown>>;
    expect(partialIndexers.alpha).toMatchObject({
      status: "partial",
      reason: "quota_api",
      pages: 1,
      partial: true,
      quota: { unit: "api", used: 3, limit: 3 },
    });

    const metricsResponse = await harness.app.request("/metrics");
    const metricsBody = await metricsResponse.text();
    expect(metricsBody).toContain('aggregator_indexer_quota_limit{indexer="alpha",unit="api"} 3');
    expect(metricsBody).toContain('aggregator_indexer_quota_used{indexer="alpha",unit="api"} 3');
    expect(metricsBody).toContain(
      'aggregator_indexer_quota_exhausted{indexer="alpha",unit="api"} 1',
    );
    expect(metricsBody).toContain(
      `aggregator_indexer_quota_resets_at_seconds{indexer="alpha",unit="api"} ${Math.floor(Date.parse("2026-06-16T00:00:00Z") / 1000)}`,
    );
    expect(metricsBody).toContain("aggregator_quota_store_up 1");

    const alphaIndexer = harness.deps.config.indexers[0];
    const token = harness.deps.grab.signTarget({
      indexer: alphaIndexer,
      url: `${harness.alpha.origin}/nzb/1`,
    });
    const grabPath = `/api?t=get&guid=${encodeURIComponent(token)}&apikey=${encodeURIComponent(CLIENT_KEY)}`;
    const grabOne = await harness.app.request(grabPath);
    expect(grabOne.status).toBe(200);
    expect(await grabOne.text()).toBe("NZB-DATA");
    const grabTwo = await harness.app.request(grabPath);
    expect(grabTwo.status).toBe(200);
    expect(grabTwo.headers.get("content-type")).toContain("application/xml");
    const grabBody = await grabTwo.text();
    expect(grabBody).toContain('<error code="900"');
    expect(grabBody).toContain("Indexer quota exceeded (nzb); resets at 2026-06-16T00:00:00+00:00");
    expect(harness.alpha.requests.filter((entry) => entry.url.pathname === "/nzb/1")).toHaveLength(
      1,
    );
  } finally {
    await harness.cleanup();
  }
});

test("no configured quotas means no quota manager and no quota store metrics", async () => {
  const harness = createHarness();
  try {
    expect(harness.deps.quotas).toBeUndefined();
    const metricsResponse = await harness.app.request("/metrics");
    const body = await metricsResponse.text();
    expect(body).not.toContain("aggregator_quota_store_up");
    expect(body).not.toContain("aggregator_indexer_quota_limit{");
  } finally {
    await harness.cleanup();
  }
});

test("HTTP integration: unlimited quota units count usage with a store and are never skipped", async () => {
  const nowMs = Date.parse("2026-06-15T10:00:00Z");
  const quotaStore = createMemoryQuotaStore({ now: () => nowMs });
  const unlimited = { limit: null, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
  const harness = createHarness({
    logLevel: "info",
    quotas: { alpha: { api: unlimited, nzb: unlimited } },
    now: () => nowMs,
    quotaStore,
  });
  try {
    const handler =
      (origin: string): UpstreamHandler =>
      () =>
        new Response(rssFeed([{ title: `${origin}-item`, guid: `${origin}-guid` }], origin), {
          headers: { "Content-Type": "application/rss+xml" },
        });
    harness.alpha.setHandler(handler(harness.alpha.origin));
    harness.beta.setHandler(handler(harness.beta.origin));

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const response = await harness.app.request(searchPath({ t: "search", q: "x", limit: "1" }));
      expect(response.status).toBe(200);
    }
    expect(harness.alpha.requests).toHaveLength(4);

    const metricsBody = await (await harness.app.request("/metrics")).text();
    expect(metricsBody).toContain(
      'aggregator_indexer_quota_limit{indexer="alpha",unit="api"} +Inf',
    );
    expect(metricsBody).toContain('aggregator_indexer_quota_used{indexer="alpha",unit="api"} 4');
    expect(metricsBody).toContain(
      'aggregator_indexer_quota_exhausted{indexer="alpha",unit="api"} 0',
    );
    expect(metricsBody).toContain(
      'aggregator_indexer_quota_limit{indexer="alpha",unit="nzb"} +Inf',
    );
    expect(metricsBody).toContain('aggregator_indexer_quota_used{indexer="alpha",unit="nzb"} 0');
    expect(metricsBody).toContain("aggregator_quota_store_up 1");

    const logLines = harness
      .logs()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const lastSearch = logLines
      .filter((entry) => entry.msg === "request" && String(entry.path).startsWith("/api?t=search"))
      .at(-1);
    const indexers = lastSearch?.indexers as Record<string, Record<string, unknown>>;
    expect(indexers.alpha).toMatchObject({ status: "success", items: 1, pages: 1 });
    expect(indexers.alpha?.quota).toBeUndefined();
  } finally {
    await harness.cleanup();
  }
});

test("HTTP integration: unlimited-only config without redisUrl stays stateless, exports +Inf and no used series", async () => {
  const nowMs = Date.parse("2026-06-15T10:00:00Z");
  const unlimited = { limit: null, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
  const harness = createHarness({
    quotas: { alpha: { api: unlimited, nzb: unlimited } },
    now: () => nowMs,
  });
  try {
    const handler =
      (origin: string): UpstreamHandler =>
      () =>
        new Response(rssFeed([{ title: `${origin}-item`, guid: `${origin}-guid` }], origin), {
          headers: { "Content-Type": "application/rss+xml" },
        });
    harness.alpha.setHandler(handler(harness.alpha.origin));
    harness.beta.setHandler(handler(harness.beta.origin));

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const response = await harness.app.request(searchPath({ t: "search", q: "x", limit: "1" }));
      expect(response.status).toBe(200);
    }
    expect(harness.alpha.requests).toHaveLength(3);
    expect(harness.deps.quotas).toBeUndefined();

    const metricsBody = await (await harness.app.request("/metrics")).text();
    expect(metricsBody).toContain(
      'aggregator_indexer_quota_limit{indexer="alpha",unit="api"} +Inf',
    );
    expect(metricsBody).toContain(
      'aggregator_indexer_quota_limit{indexer="alpha",unit="nzb"} +Inf',
    );
    expect(metricsBody).toContain(
      'aggregator_indexer_quota_exhausted{indexer="alpha",unit="api"} 0',
    );
    expect(metricsBody).toContain(
      `aggregator_indexer_quota_resets_at_seconds{indexer="alpha",unit="api"} ${Math.floor(Date.parse("2026-06-16T00:00:00Z") / 1000)}`,
    );
    expect(metricsBody).not.toContain('aggregator_indexer_quota_used{indexer="alpha"');
    expect(metricsBody).not.toContain("aggregator_quota_store_up");
    expect(metricsBody).not.toContain("aggregator_quota_store_errors_total");
  } finally {
    await harness.cleanup();
  }
});

test("title normalisation integration: disabled preserves titles; enabled rewrites, infers from original title, and logs rewrite count", async () => {
  const feedItems: FeedItem[] = [
    {
      title: "Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K",
      guid: "title-breaking",
      size: "2000",
    },
    {
      title: "Movie.2024.1080p.WEB-DL.DDP5.1.H.264-GRP",
      guid: "title-plain",
      size: "2001",
    },
  ];
  const handler = (origin: string) => () =>
    new Response(rssFeed(feedItems, origin), {
      status: 200,
      headers: { "Content-Type": "application/xml" },
    });

  const disabled = createHarness({ logLevel: "info" });
  try {
    disabled.alpha.setHandler((_request, url) => {
      if (url.pathname === "/api") {
        return handler(disabled.alpha.origin)();
      }
      return new Response("not found", { status: 404 });
    });
    disabled.beta.setHandler(() => new Response("upstream down", { status: 503 }));

    const response = await disabled.app.request(searchPath({ t: "tvsearch", q: "Breaking" }));
    expect(response.status).toBe(200);
    const xml = await response.text();
    expect(xml).toContain(
      "<title>Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K</title>",
    );
    expect(xml).not.toContain("aggregatorTitle");
    const searchLog = parseJsonLines(disabled.logs()).find(
      (line) =>
        line.msg === "request" && typeof line.path === "string" && line.path.includes("t=tvsearch"),
    );
    expect(searchLog?.titleRewrites).toBe(0);
  } finally {
    await disabled.cleanup();
  }

  const enabled = createHarness({
    logLevel: "info",
    languageInference: { enabled: true, minConfidence: "high" },
    titleNormalisation: { enabled: true },
  });
  try {
    enabled.alpha.setHandler((_request, url) => {
      if (url.pathname === "/api") {
        return handler(enabled.alpha.origin)();
      }
      return new Response("not found", { status: 404 });
    });
    enabled.beta.setHandler(() => new Response("upstream down", { status: 503 }));

    const response = await enabled.app.request(searchPath({ t: "tvsearch", q: "Breaking" }));
    expect(response.status).toBe(200);
    const xml = await response.text();
    const parsed = parseRss(xml);
    expect(parsed.items).toHaveLength(2);
    const byTitle = new Map(parsed.items.map((item) => [nodeText(item.title), item] as const));

    const rewritten = byTitle.get(
      "Breaking.Bad.S01E01.German.EAC3.5.1.DL.2160p.WEB.SDR.HEVC-NIMA4K",
    );
    expect(rewritten).toBeDefined();
    const attrs = itemAttrs(rewritten ?? {});
    expect(attrs).toContainEqual({ name: "language", value: "German,English" });
    expect(attrs).toContainEqual({ name: "aggregatorLanguageConfidence", value: "high" });
    expect(attrs).toContainEqual({
      name: "aggregatorLanguageMatched",
      value: "GERMAN|DL(non-adjacent)",
    });
    expect(attrs).toContainEqual({ name: "aggregatorTitleNormalised", value: "true" });
    expect(attrs).toContainEqual({
      name: "aggregatorTitleRewrites",
      value: "EAC3D→EAC3;+5.1",
    });

    const plain = byTitle.get("Movie.2024.1080p.WEB-DL.DDP5.1.H.264-GRP");
    expect(plain).toBeDefined();
    const plainAttrs = itemAttrs(plain ?? {});
    expect(plainAttrs.some((attr) => attr.name.startsWith("aggregatorTitle"))).toBe(false);

    const logs = enabled.logs();
    expect(logs).not.toContain("Breaking.Bad");
    const searchLog = parseJsonLines(logs).find(
      (line) =>
        line.msg === "request" && typeof line.path === "string" && line.path.includes("t=tvsearch"),
    );
    expect(searchLog?.titleRewrites).toBe(1);
    expect(searchLog?.languages).toEqual({ inferred: 1, high: 1, medium: 0, abstained: 1 });
  } finally {
    await enabled.cleanup();
  }
});
