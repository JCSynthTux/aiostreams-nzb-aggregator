import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTH_ERROR_DESCRIPTION, AUTH_ERROR_STATUS } from "./auth";
import {
  DEFAULT_CATS,
  EASYNEWS_BASE_URL,
  type ResolvedIndexer,
  type RuntimeConfig,
} from "./config";
import { createLogger, type LogLevel, type WritableSink } from "./logger";
import type { AggregatorMetrics, MetricsRegistry } from "./metrics";
import { xmlEscape } from "./newznab";
import type { ProviderGrabRequest, ProviderOverrides, UpstreamProvider } from "./provider";
import { type App, type AppDeps, createApp, createRuntimeDeps } from "./server";

const CLIENT_KEY = "client-key";
const GRAB_SECRET = "grab-secret-that-is-at-least-32-characters-long";
const UPSTREAM_KEY = "upstream-secret-key";
const REPO_ROOT = join(import.meta.dir, "..");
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
  return `${XML_DECLARATION}<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><title>Upstream</title>${rendered}</channel></rss>`;
}

interface RecordedRequest {
  method: string;
  url: URL;
  headers: Headers;
}

interface FakeUpstream {
  origin: string;
  requests: RecordedRequest[];
  setHandler(handler: (request: Request, url: URL) => Response | Promise<Response>): void;
  stop(): Promise<void>;
}

function startFakeUpstream(
  handler: (request: Request, url: URL) => Response | Promise<Response> = () =>
    new Response("not found", { status: 404 }),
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
    maxUpstreamLimit: 1000,
    apiKey: UPSTREAM_KEY,
    ...overrides,
  };
}

interface ConfigOptions {
  /** `undefined` uses a configured default base URL; `null` omits it. */
  publicBaseUrl?: string | null;
  indexers?: ResolvedIndexer[];
  apiKeys?: string[];
  name?: string;
  aggregator?: Partial<RuntimeConfig["aggregator"]>;
  logTitles?: boolean;
}

function makeConfig(options: ConfigOptions = {}): RuntimeConfig {
  let publicBaseUrl: string | undefined;
  if (options.publicBaseUrl === undefined) {
    publicBaseUrl = "https://agg.example.com";
  } else if (options.publicBaseUrl !== null) {
    publicBaseUrl = options.publicBaseUrl;
  }
  return {
    server: {
      port: 8080,
      name: options.name ?? "Test Aggregator",
      ...(publicBaseUrl !== undefined ? { publicBaseUrl } : {}),
    },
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
      ...options.aggregator,
    },
    indexers: options.indexers ?? [],
    auth: { apiKeys: options.apiKeys ?? [CLIENT_KEY] },
    grabSecret: GRAB_SECRET,
    logLevel: "info",
    logTitles: options.logTitles ?? false,
  };
}

interface Harness {
  app: App;
  deps: AppDeps;
  logger: ReturnType<typeof createLogger>;
  registry: MetricsRegistry;
  metrics: AggregatorMetrics;
  logs: () => string;
}

function createHarness(
  config: RuntimeConfig,
  options: {
    level?: LogLevel;
    now?: () => number;
    ready?: boolean;
    drainTimeoutMs?: number;
    deps?: Partial<AppDeps>;
    providerOverrides?: ProviderOverrides;
  } = {},
): Harness {
  let buffer = "";
  const sink: WritableSink = {
    write(chunk: string) {
      buffer += chunk;
      return true;
    },
  };
  const logger = createLogger(options.level ?? "debug", sink);
  const baseDeps = createRuntimeDeps(config, logger, {
    now: options.now,
    ready: options.ready,
    drainTimeoutMs: options.drainTimeoutMs,
    providerOverrides: options.providerOverrides,
  });
  const deps: AppDeps = { ...baseDeps, ...(options.deps ?? {}) };
  const app = createApp(deps);
  return {
    app,
    deps,
    logger,
    registry: deps.registry,
    metrics: deps.metrics,
    logs: () => buffer,
  };
}

function parseJsonLines(text: string): Array<Record<string, unknown>> {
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
      // Ignore non-JSON noise in log output.
    }
  }
  return lines;
}

function extractEnclosureUrl(xml: string): string {
  const match = /<enclosure url="([^"]+)"/u.exec(xml);
  if (!match) {
    throw new Error("No enclosure URL found in XML");
  }
  return match[1]
    .replace(/&amp;/gu, "&")
    .replace(/&quot;/gu, '"')
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&apos;/gu, "'");
}

function expectXmlError(response: Response, status: number, code: string, bodyText: string): void {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type") ?? "").toContain("xml");
  expect(bodyText.startsWith(XML_DECLARATION)).toBe(true);
  expect(bodyText).toContain(`<error code="${code}"`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function getFreePort(): Promise<number> {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("ok"),
  });
  const port = server.port;
  await server.stop(true);
  if (port === undefined) {
    throw new Error("Failed to allocate a free port");
  }
  return port;
}

async function portAcceptsHttp(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`, {
      signal: AbortSignal.timeout(300),
    });
    await response.text();
    return true;
  } catch {
    return false;
  }
}

async function waitForHttpStatus(
  url: string,
  expectedStatus: number,
  timeoutMs = 6000,
): Promise<Response> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(500) });
      if (response.status === expectedStatus) {
        return response;
      }
      await response.text();
      lastError = new Error(`unexpected status ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${url} -> ${expectedStatus}: ${String(lastError)}`);
}

interface TempFiles {
  dir: string;
  configPath: string;
  secretsPath: string;
  cleanup(): void;
}

function makeTempFiles(config: unknown, secrets: unknown): TempFiles {
  const dir = mkdtempSync(join(tmpdir(), "nzb-server-test-"));
  const configPath = join(dir, "config.yaml");
  const secretsPath = join(dir, "secrets.yaml");
  writeFileSync(configPath, Bun.YAML.stringify(config));
  writeFileSync(secretsPath, Bun.YAML.stringify(secrets));
  return {
    dir,
    configPath,
    secretsPath,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function baseExampleConfig(port: number): Record<string, unknown> {
  return {
    server: { port },
    aggregator: { searchTimeoutMs: 1000, maxResults: 500 },
    indexers: [{ name: "alpha", url: "https://alpha.example" }],
  };
}

function baseExampleSecrets(): Record<string, unknown> {
  return {
    auth: { apiKeys: [CLIENT_KEY] },
    grabSecret: GRAB_SECRET,
    indexers: [{ name: "alpha", apiKey: UPSTREAM_KEY }],
  };
}

function spawnEntrypoint(env: Record<string, string>): {
  proc: ReturnType<typeof Bun.spawn>;
  stdout: Promise<string>;
  stderr: Promise<string>;
} {
  const baseEnv: Record<string, string> = {};
  const overridden = new Set(["PORT", "LOG_LEVEL", "CONFIG_PATH", "SECRETS_PATH"]);
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !overridden.has(key)) {
      baseEnv[key] = value;
    }
  }
  const proc = Bun.spawn(["bun", "src/index.ts"], {
    cwd: REPO_ROOT,
    env: { ...baseEnv, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    proc,
    stdout: new Response(proc.stdout).text(),
    stderr: new Response(proc.stderr).text(),
  };
}

test("known routes respond; unknown paths 404; non-GET on known routes 405 with Allow: GET", async () => {
  const harness = createHarness(makeConfig());
  const health = await harness.app.request("/healthz");
  expect(health.status).toBe(200);
  const ready = await harness.app.request("/readyz");
  expect(ready.status).toBe(200);
  const metrics = await harness.app.request("/metrics");
  expect(metrics.status).toBe(200);
  const caps = await harness.app.request(`/api?t=caps&apikey=${CLIENT_KEY}`);
  expect(caps.status).toBe(200);

  const unknown = await harness.app.request("/admin");
  expect(unknown.status).toBe(404);
  const root = await harness.app.request("/");
  expect(root.status).toBe(404);

  for (const path of ["/healthz", "/readyz", "/metrics", "/api"]) {
    const response = await harness.app.fetch(
      new Request(`http://localhost${path}`, { method: "POST" }),
    );
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET");
  }
});

test("caps is generated locally and search is wired end-to-end against a fake upstream", async () => {
  const upstream = startFakeUpstream((_request, url) => {
    if (url.pathname === "/api") {
      return new Response(
        rssFeed(
          [
            {
              title: "Matrix.1999",
              guid: "guid-1",
              comments: "https://alpha.example/details/1",
              pubDate: "Mon, 01 Jan 2024 00:00:00 GMT",
              size: "1000",
              enclosureUrl: `${upstream.origin}/nzb/1`,
              enclosureType: "application/octet-stream",
              enclosureLength: "1000",
              attrs: [{ name: "hydraIndexerName", value: "upstream-name" }],
            },
          ],
          upstream.origin,
        ),
        { status: 200, headers: { "Content-Type": "application/xml" } },
      );
    }
    return new Response("not found", { status: 404 });
  });
  try {
    const config = makeConfig({
      name: "My Aggregator",
      aggregator: { maxResults: 500 },
      indexers: [makeIndexer(upstream.origin)],
    });
    const harness = createHarness(config);

    const caps = await harness.app.request(`/api?t=caps&apikey=${CLIENT_KEY}`);
    expect(caps.status).toBe(200);
    expect(caps.headers.get("content-type") ?? "").toContain("xml");
    const capsBody = await caps.text();
    expect(capsBody).toContain('<server title="My Aggregator"');
    expect(capsBody).toContain('<limits max="500" default="100"/>');
    expect(capsBody).toContain('<movie-search available="yes"');
    expect(capsBody).toContain('<tv-search available="yes"');
    expect(capsBody).toContain('<search available="yes"');
    expect(capsBody).toContain('id="2000"');
    expect(capsBody).toContain('id="5000"');
    expect(upstream.requests).toHaveLength(0);

    const search = await harness.app.request(`/api?t=movie&q=matrix&apikey=${CLIENT_KEY}`);
    expect(search.status).toBe(200);
    expect(search.headers.get("content-type") ?? "").toContain("xml");
    const body = await search.text();
    expect(body).toContain("<title>Matrix.1999</title>");
    expect(body).toContain('<guid isPermaLink="false">guid-1</guid>');
    expect(body).toContain('<enclosure url="https://agg.example.com/api?t=get&amp;guid=');
    expect(body).toContain(`apikey=${CLIENT_KEY}`);
    expect(body).toContain('type="application/x-nzb"');
    expect(body).toContain('<newznab:attr name="sourceIndexerName" value="alpha"/>');
    expect(body).toContain('<newznab:attr name="hydraIndexerName" value="upstream-name"/>');
    expect(body).toContain('<newznab:response offset="0" total="1"/>');
    expect(body).not.toContain(upstream.origin);
    expect(body).not.toContain(UPSTREAM_KEY);

    expect(upstream.requests).toHaveLength(1);
    const upstreamReq = upstream.requests[0];
    expect(upstreamReq.url.pathname).toBe("/api");
    expect(upstreamReq.url.searchParams.get("q")).toBe("matrix");
    expect(upstreamReq.url.searchParams.get("extended")).toBe("1");
    expect(upstreamReq.url.searchParams.get("limit")).toBe("100");
    expect(upstreamReq.url.searchParams.get("offset")).toBe("0");
    expect(upstreamReq.url.searchParams.get("cat")).toBe(DEFAULT_CATS);
    expect(upstreamReq.url.searchParams.get("apikey")).toBe(UPSTREAM_KEY);
    expect(upstreamReq.url.searchParams.has("foo")).toBe(false);
    expect(upstreamReq.url.href).not.toContain(CLIENT_KEY);
  } finally {
    await upstream.stop();
  }
});

test("auth failures return 401 Newznab code 100; query apikey is authoritative and header key accepted", async () => {
  const harness = createHarness(makeConfig());

  const missing = await harness.app.request("/api?t=caps");
  const missingBody = await missing.text();
  expectXmlError(missing, AUTH_ERROR_STATUS, "100", missingBody);
  expect(missingBody).toContain(`description="${AUTH_ERROR_DESCRIPTION}"`);

  const wrongQueryWithHeader = await harness.app.fetch(
    new Request("http://localhost/api?t=caps&apikey=wrong", {
      headers: { "X-Api-Key": CLIENT_KEY },
    }),
  );
  expectXmlError(wrongQueryWithHeader, 401, "100", await wrongQueryWithHeader.text());

  const invalid = await harness.app.request("/api?t=caps&apikey=nope");
  expectXmlError(invalid, 401, "100", await invalid.text());

  const headerOnly = await harness.app.fetch(
    new Request("http://localhost/api?t=caps", {
      headers: { "X-Api-Key": CLIENT_KEY },
    }),
  );
  expect(headerOnly.status).toBe(200);

  const queryKey = await harness.app.request(`/api?t=caps&apikey=${CLIENT_KEY}`);
  expect(queryKey.status).toBe(200);
  expect(await queryKey.text()).not.toContain("Incorrect user credentials");
});

test("unknown or missing t, malformed pagination, and all-failing upstream return expected errors/empty RSS", async () => {
  const upstream = startFakeUpstream(() => new Response("unavailable", { status: 503 }));
  try {
    const config = makeConfig({ indexers: [makeIndexer(upstream.origin)] });
    const harness = createHarness(config);

    const unknown = await harness.app.request(`/api?t=music&apikey=${CLIENT_KEY}`);
    expectXmlError(unknown, 400, "200", await unknown.text());

    const missing = await harness.app.request(`/api?apikey=${CLIENT_KEY}`);
    expectXmlError(missing, 400, "200", await missing.text());

    const badPagination = await harness.app.request(
      `/api?t=movie&q=matrix&limit=-5&apikey=${CLIENT_KEY}`,
    );
    expectXmlError(badPagination, 400, "200", await badPagination.text());
    expect(upstream.requests).toHaveLength(0);

    const failedUpstream = await harness.app.request(`/api?t=movie&q=matrix&apikey=${CLIENT_KEY}`);
    expect(failedUpstream.status).toBe(200);
    const body = await failedUpstream.text();
    expect(body.startsWith(XML_DECLARATION)).toBe(true);
    expect(body).toContain('<newznab:response offset="0" total="0"/>');
    expect(upstream.requests).toHaveLength(1);
  } finally {
    await upstream.stop();
  }
});

test("t=get routes missing guid, invalid token, and streams NZB bytes via a valid enclosure URL", async () => {
  const nzbBytes = "NZB-DATA";
  const upstream = startFakeUpstream((_request, url) => {
    if (url.pathname === "/api") {
      return new Response(
        rssFeed(
          [
            {
              title: "Release.1",
              guid: "release-guid-1",
              enclosureUrl: `${upstream.origin}/nzb/release`,
            },
          ],
          upstream.origin,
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
  try {
    const config = makeConfig({ indexers: [makeIndexer(upstream.origin)] });
    const harness = createHarness(config);

    const missingGuid = await harness.app.request(`/api?t=get&apikey=${CLIENT_KEY}`);
    expectXmlError(missingGuid, 400, "200", await missingGuid.text());

    const badToken = await harness.app.request(
      `/api?t=get&guid=not-a-valid-token&apikey=${CLIENT_KEY}`,
    );
    expectXmlError(badToken, 400, "900", await badToken.text());

    const search = await harness.app.request(`/api?t=search&q=release&apikey=${CLIENT_KEY}`);
    expect(search.status).toBe(200);
    const enclosureUrl = extractEnclosureUrl(await search.text());

    const grab = await harness.app.fetch(new Request(enclosureUrl));
    expect(grab.status).toBe(200);
    expect(grab.headers.get("content-type")).toBe("application/x-nzb");
    const disposition = grab.headers.get("content-disposition") ?? "";
    expect(disposition.startsWith("attachment;")).toBe(true);
    expect(disposition).toMatch(/filename="[^"]+\.nzb"/u);
    expect(await grab.text()).toBe(nzbBytes);

    const grabRequest = upstream.requests.find((entry) => entry.url.pathname === "/nzb/release");
    expect(grabRequest?.url.searchParams.get("apikey")).toBe(UPSTREAM_KEY);

    // Client-supplied target parameters must be ignored.
    const ignored = await harness.app.fetch(
      new Request(`${enclosureUrl}&url=http://169.254.169.254/latest`),
    );
    expect(ignored.status).toBe(200);
    expect(await ignored.text()).toBe(nzbBytes);
    expect(upstream.requests.some((entry) => entry.url.hostname === "169.254.169.254")).toBe(false);
    expect(upstream.requests.filter((entry) => entry.url.pathname === "/nzb/release")).toHaveLength(
      2,
    );
  } finally {
    await upstream.stop();
  }
});

test("t=get with a valid token but no apikey returns 401 code 100 without contacting upstream", async () => {
  let nzbRequests = 0;
  const upstream = startFakeUpstream((_request, url) => {
    if (url.pathname === "/api") {
      return new Response(
        rssFeed(
          [
            {
              title: "Release.1",
              guid: "release-guid-1",
              enclosureUrl: `${upstream.origin}/nzb/release`,
            },
          ],
          upstream.origin,
        ),
        { status: 200, headers: { "Content-Type": "application/xml" } },
      );
    }
    if (url.pathname === "/nzb/release") {
      nzbRequests += 1;
      return new Response("NZB-DATA", { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });
  try {
    const harness = createHarness(makeConfig({ indexers: [makeIndexer(upstream.origin)] }));
    const search = await harness.app.request(`/api?t=search&q=release&apikey=${CLIENT_KEY}`);
    expect(search.status).toBe(200);
    const enclosureUrl = extractEnclosureUrl(await search.text());
    const before = upstream.requests.length;

    const unauthenticatedUrl = new URL(enclosureUrl);
    unauthenticatedUrl.searchParams.delete("apikey");
    const response = await harness.app.fetch(new Request(unauthenticatedUrl.href));
    expectXmlError(response, 401, "100", await response.text());
    expect(nzbRequests).toBe(0);
    expect(upstream.requests).toHaveLength(before);
  } finally {
    await upstream.stop();
  }
});

test("health, readiness, and metrics require no auth, leak no secrets, and readiness transitions to 503", async () => {
  const harness = createHarness(makeConfig());
  const health = await harness.app.fetch(new Request("http://localhost/healthz"));
  expect(health.status).toBe(200);
  expect(await health.text()).not.toContain(CLIENT_KEY);

  const ready = await harness.app.fetch(new Request("http://localhost/readyz"));
  expect(ready.status).toBe(200);
  expect(await ready.text()).not.toContain(GRAB_SECRET);

  const metrics = await harness.app.fetch(new Request("http://localhost/metrics"));
  expect(metrics.status).toBe(200);
  expect(metrics.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
  const metricsBody = await metrics.text();
  expect(metricsBody).toContain("# HELP aggregator_searches_total");
  expect(metricsBody).toContain("# TYPE aggregator_searches_total counter");
  expect(metricsBody).toContain("aggregator_searches_total 0");
  for (const family of [
    "aggregator_indexer_requests_total",
    "aggregator_indexer_request_duration_seconds",
    "aggregator_indexer_errors_total",
    "aggregator_active_upstream_requests",
    "aggregator_search_results_total",
    "aggregator_grabs_total",
    "aggregator_grab_duration_seconds",
    "aggregator_search_duration_seconds",
  ]) {
    expect(metricsBody).toContain(`# HELP ${family}`);
    expect(metricsBody).toContain(`# TYPE ${family}`);
  }
  expect(metricsBody).not.toContain(CLIENT_KEY);
  expect(metricsBody).not.toContain(GRAB_SECRET);
  expect(metricsBody).not.toContain(UPSTREAM_KEY);

  expect(harness.app.isReady()).toBe(true);
  harness.app.markUnready();
  expect(harness.app.isReady()).toBe(false);
  const unready = await harness.app.fetch(new Request("http://localhost/readyz"));
  expect(unready.status).toBe(503);
  const alive = await harness.app.fetch(new Request("http://localhost/healthz"));
  expect(alive.status).toBe(200);
  expect((await alive.text()).length).toBeGreaterThan(0);

  const initialUnready = createHarness(makeConfig(), { ready: false });
  expect(initialUnready.app.isReady()).toBe(false);
  const initiallyNotReady = await initialUnready.app.request("/readyz");
  expect(initiallyNotReady.status).toBe(503);
});

test("public base URL precedence, normalization, Host fallback, forwarded headers, and malformed Host rejection", async () => {
  const upstream = startFakeUpstream((_request, url) => {
    if (url.pathname === "/api") {
      return new Response(
        rssFeed(
          [{ title: "Matrix", guid: "g1", enclosureUrl: `${upstream.origin}/nzb/1` }],
          upstream.origin,
        ),
        { status: 200, headers: { "Content-Type": "application/xml" } },
      );
    }
    return new Response("not found", { status: 404 });
  });
  try {
    const configured = createHarness(
      makeConfig({
        publicBaseUrl: "https://nzb.example.com/",
        indexers: [makeIndexer(upstream.origin)],
      }),
    );
    const configuredSearch = await configured.app.fetch(
      new Request(`http://internal:8080/api?t=movie&q=matrix&apikey=${CLIENT_KEY}`, {
        headers: { Host: "internal:8080" },
      }),
    );
    expect(configuredSearch.status).toBe(200);
    const configuredEnclosure = extractEnclosureUrl(await configuredSearch.text());
    expect(configuredEnclosure.startsWith("https://nzb.example.com/api?t=get&guid=")).toBe(true);
    expect(configuredEnclosure.startsWith("https://nzb.example.com//")).toBe(false);

    const fallback = createHarness(
      makeConfig({
        publicBaseUrl: null,
        indexers: [makeIndexer(upstream.origin)],
      }),
    );
    const fallbackSearch = await fallback.app.fetch(
      new Request(`http://nzb.local:8080/api?t=movie&q=matrix&apikey=${CLIENT_KEY}`, {
        headers: {
          Host: "nzb.local:8080",
          "X-Forwarded-Host": "spoof.example",
          "X-Forwarded-Proto": "https",
        },
      }),
    );
    expect(fallbackSearch.status).toBe(200);
    const fallbackEnclosure = extractEnclosureUrl(await fallbackSearch.text());
    expect(fallbackEnclosure.startsWith("http://nzb.local:8080/api?t=get&guid=")).toBe(true);
    expect(fallbackEnclosure).not.toContain("spoof.example");
    expect(fallbackEnclosure).not.toContain("https://");

    const requestsBeforeMalformed = upstream.requests.length;
    const malformed = await fallback.app.fetch(
      new Request(`http://localhost/api?t=movie&q=matrix&apikey=${CLIENT_KEY}`, {
        headers: { Host: "evil.example/path" },
      }),
    );
    expectXmlError(malformed, 400, "200", await malformed.text());
    expect(upstream.requests.length).toBe(requestsBeforeMalformed);

    const missingHost = await fallback.app.request(`/api?t=movie&q=matrix&apikey=${CLIENT_KEY}`);
    expectXmlError(missingHost, 400, "200", await missingHost.text());
    expect(upstream.requests.length).toBe(requestsBeforeMalformed);
  } finally {
    await upstream.stop();
  }
});

test("request logging includes required JSON fields, redacts paths/headers/secrets, and honors log levels", async () => {
  const upstream = startFakeUpstream(() => new Response("upstream down", { status: 503 }));
  try {
    const config = makeConfig({
      apiKeys: [CLIENT_KEY, "super-secret-client-key", "header-secret-key"],
      indexers: [makeIndexer(upstream.origin)],
    });
    const harness = createHarness(config, { level: "info" });

    const caps = await harness.app.request("/api?t=caps&apikey=super-secret-client-key");
    expect(caps.status).toBe(200);

    const failingSearch = await harness.app.fetch(
      new Request(
        "http://localhost/api?t=movie&q=matrix&limit=25&offset=5&guid=secret-token&custom=secret-value",
        { headers: { "X-Api-Key": "header-secret-key" } },
      ),
    );
    expect(failingSearch.status).toBe(200);
    await failingSearch.text();

    const unauthorized = await harness.app.request("/api?t=caps");
    expect(unauthorized.status).toBe(401);
    await unauthorized.text();

    const logs = harness.logs();
    expect(logs).not.toContain("super-secret-client-key");
    expect(logs).not.toContain("header-secret-key");
    expect(logs).not.toContain(UPSTREAM_KEY);
    expect(logs).not.toContain("secret-token");
    expect(logs).not.toContain("secret-value");
    expect(logs).not.toContain("matrix");
    expect(logs.toLowerCase()).not.toContain("x-api-key");

    const lines = parseJsonLines(logs);
    expect(lines.length).toBeGreaterThanOrEqual(3);
    for (const line of lines) {
      expect(typeof line.ts).toBe("string");
      expect(typeof line.level).toBe("string");
      expect(typeof line.msg).toBe("string");
    }
    const requestLines = lines.filter(
      (line) => line.msg === "request" && typeof line.status === "number",
    );
    expect(requestLines).toHaveLength(3);

    const capsLog = requestLines.find(
      (line) => line.status === 200 && String(line.path).includes("t=caps"),
    );
    expect(capsLog).toBeDefined();
    expect(capsLog?.method).toBe("GET");
    expect(capsLog?.path).toBe("/api?t=caps");
    expect(capsLog?.level).toBe("info");
    expect(typeof capsLog?.duration_ms).toBe("number");
    expect(Number(capsLog?.duration_ms)).toBeGreaterThanOrEqual(0);
    for (const field of [
      "tvdbid",
      "imdbid",
      "tmdbid",
      "season",
      "ep",
      "year",
      "cat",
      "qHash",
      "q",
      "items",
      "total",
      "indexer",
      "indexers",
    ]) {
      expect(capsLog).not.toHaveProperty(field);
    }

    const searchLog = requestLines.find((line) => String(line.path).includes("limit=25"));
    expect(searchLog).toBeDefined();
    const searchPath = String(searchLog?.path);
    expect(searchPath).toContain("t=movie");
    expect(searchPath).toContain("limit=25");
    expect(searchPath).toContain("offset=5");
    expect(searchPath).not.toContain("guid");
    expect(searchPath).not.toContain("q=");
    expect(searchPath).not.toContain("custom");
    expect(searchLog?.qHash).toBe("6e00cd562cc2");
    expect(searchLog).not.toHaveProperty("q");
    expect(searchLog?.items).toBe(0);
    expect(searchLog?.total).toBe(0);
    expect(searchLog?.indexers).toEqual({
      alpha: { status: "error", reason: "http_status", pages: 0 },
    });

    const failureLog = lines.find(
      (line) => line.indexer === "alpha" && line.reason === "http_status",
    );
    expect(failureLog).toBeDefined();

    const unauthorizedLog = requestLines.find((line) => line.status === 401);
    expect(unauthorizedLog).toBeDefined();
    expect(typeof unauthorizedLog?.duration_ms).toBe("number");

    // Health/metrics log at debug level only.
    expect(
      requestLines.some(
        (line) => String(line.path) === "/healthz" || String(line.path) === "/metrics",
      ),
    ).toBe(false);

    let debugBuffer = "";
    const debugSink: WritableSink = {
      write(chunk: string) {
        debugBuffer += chunk;
        return true;
      },
    };
    const debugLogger = createLogger("debug", debugSink);
    const debugDeps = createRuntimeDeps(config, debugLogger);
    const debugApp = createApp(debugDeps);
    await (await debugApp.request("/healthz")).text();
    await (await debugApp.request("/metrics")).text();
    const debugLines = parseJsonLines(debugBuffer).filter((line) => line.msg === "request");
    expect(debugLines).toHaveLength(2);
    for (const line of debugLines) {
      expect(line.level).toBe("debug");
    }

    let warnBuffer = "";
    const warnSink: WritableSink = {
      write(chunk: string) {
        warnBuffer += chunk;
        return true;
      },
    };
    const warnLogger = createLogger("warn", warnSink);
    const warnDeps = createRuntimeDeps(config, warnLogger);
    const warnApp = createApp(warnDeps);
    await (await warnApp.request(`/api?t=caps&apikey=${CLIENT_KEY}`)).text();
    expect(warnBuffer).toBe("");
    warnLogger.warn("warning event", { detail: "x" });
    const warnLines = parseJsonLines(warnBuffer);
    expect(warnLines).toHaveLength(1);
    expect(warnLines[0].level).toBe("warn");
  } finally {
    await upstream.stop();
  }
});

test("request logs include search identity, title hash, counts, and per-indexer outcomes; raw titles only with logTitles", async () => {
  const alpha = startFakeUpstream((_request, url) => {
    if (url.pathname === "/api") {
      return new Response(
        rssFeed(
          [
            {
              title: "The.Sopranos.S02E09.1080p",
              guid: "sop-1",
              size: "500",
              enclosureUrl: `${alpha.origin}/nzb/sop-1`,
            },
            {
              title: "The.Sopranos.S02E09.720p",
              guid: "sop-2",
              size: "300",
              enclosureUrl: `${alpha.origin}/nzb/sop-2`,
            },
          ],
          alpha.origin,
        ),
        { status: 200, headers: { "Content-Type": "application/xml" } },
      );
    }
    return new Response("nzb-content", {
      status: 200,
      headers: { "Content-Type": "application/x-nzb" },
    });
  });
  const beta = startFakeUpstream(() => new Response("upstream down", { status: 503 }));
  const gamma = startFakeUpstream(async () => {
    await sleep(150);
    return new Response("too late", { status: 200 });
  });
  try {
    const config = makeConfig({
      indexers: [
        makeIndexer(alpha.origin, { name: "alpha" }),
        makeIndexer(beta.origin, { name: "beta" }),
        makeIndexer(gamma.origin, { name: "gamma", timeoutMs: 20 }),
      ],
    });
    const harness = createHarness(config, { level: "info" });
    const response = await harness.app.request(
      `/api?t=tvsearch&tvdbid=75299&imdbid=tt0141842&tmdbid=1398&season=2&ep=9&year=1999&cat=5000&q=The%20Sopranos&limit=100&offset=0&apikey=${CLIENT_KEY}`,
    );
    expect(response.status).toBe(200);
    const xml = await response.text();
    expect(xml).toContain("The.Sopranos.S02E09.1080p");

    const logs = harness.logs();
    expect(logs).not.toContain("Sopranos");
    expect(logs).not.toContain("The%20Sopranos");
    expect(logs).not.toContain(CLIENT_KEY);
    expect(logs).not.toContain(UPSTREAM_KEY);

    const searchLog = parseJsonLines(logs).find(
      (line) =>
        line.msg === "request" && typeof line.path === "string" && line.path.includes("t=tvsearch"),
    );
    expect(searchLog).toBeDefined();
    expect(searchLog).toMatchObject({
      method: "GET",
      status: 200,
      path: "/api?t=tvsearch&limit=100&offset=0",
      tvdbid: "75299",
      imdbid: "tt0141842",
      tmdbid: "1398",
      season: "2",
      ep: "9",
      year: "1999",
      cat: "5000",
      qHash: "5451e7723393",
      items: 2,
      total: 2,
      indexers: {
        alpha: { status: "success", items: 2 },
        beta: { status: "error", reason: "http_status" },
        gamma: { status: "error", reason: "timeout" },
      },
    });
    expect(searchLog).not.toHaveProperty("q");
    expect(searchLog).not.toHaveProperty("guid");
    expect(logs).not.toContain("guid=");

    const rawHarness = createHarness(
      makeConfig({ indexers: [makeIndexer(alpha.origin, { name: "alpha" })], logTitles: true }),
      { level: "info" },
    );
    const rawResponse = await rawHarness.app.request(
      `/api?t=search&q=The%20Sopranos&apikey=${CLIENT_KEY}`,
    );
    expect(rawResponse.status).toBe(200);
    await rawResponse.text();
    const rawLogs = rawHarness.logs();
    expect(rawLogs).toContain("The Sopranos");
    const rawRequestLog = parseJsonLines(rawLogs).find(
      (line) => line.msg === "request" && line.status === 200,
    );
    expect(rawRequestLog).toBeDefined();
    expect(rawRequestLog?.q).toBe("The Sopranos");
    expect(rawRequestLog?.qHash).toBe("5451e7723393");

    const enclosure = extractEnclosureUrl(xml);
    const enclosureUrl = new URL(enclosure);
    const grabResponse = await harness.app.request(
      `${enclosureUrl.pathname}${enclosureUrl.search}`,
    );
    expect(grabResponse.status).toBe(200);
    expect(await grabResponse.text()).toBe("nzb-content");
    const grabLogs = harness.logs();
    const grabLog = parseJsonLines(grabLogs).find(
      (line) => line.msg === "request" && String(line.path).includes("t=get"),
    );
    expect(grabLog).toBeDefined();
    expect(grabLog?.indexer).toBe("alpha");
    expect(grabLog?.path).toBe("/api?t=get");
    expect(grabLog).not.toHaveProperty("guid");
    expect(grabLogs).not.toContain(CLIENT_KEY);
    expect(grabLogs).not.toContain("guid=");
  } finally {
    await alpha.stop();
    await beta.stop();
    await gamma.stop();
  }
});

test("entrypoint honors PORT, logs startup warning, exits cleanly on SIGTERM", async () => {
  const port = await getFreePort();
  const configPort = await getFreePort();
  const files = makeTempFiles(baseExampleConfig(configPort), baseExampleSecrets());
  const spawned = spawnEntrypoint({
    PORT: String(port),
    LOG_LEVEL: "info",
    CONFIG_PATH: files.configPath,
    SECRETS_PATH: files.secretsPath,
  });
  try {
    const health = await waitForHttpStatus(`http://127.0.0.1:${port}/healthz`, 200);
    await health.text();
    const ready = await waitForHttpStatus(`http://127.0.0.1:${port}/readyz`, 200);
    await ready.text();
    expect(await portAcceptsHttp(configPort)).toBe(false);

    spawned.proc.kill("SIGTERM");
    const exitCode = await withTimeout(spawned.proc.exited, 5000, "SIGTERM exit");
    expect(exitCode).toBe(0);
    const [stdout, stderr] = await Promise.all([spawned.stdout, spawned.stderr]);
    expect(stderr).toBe("");

    const lines = parseJsonLines(stdout);
    expect(lines.length).toBeGreaterThan(0);
    const warning = lines.find(
      (line) => line.level === "warn" && String(line.msg).includes("publicBaseUrl is unset"),
    );
    expect(warning).toBeDefined();
    const listening = lines.find((line) => line.msg === "server listening");
    expect(listening).toBeDefined();
    expect(listening?.port).toBe(port);
    expect(stdout).not.toContain(CLIENT_KEY);
    expect(stdout).not.toContain(GRAB_SECRET);
    expect(stdout).not.toContain(UPSTREAM_KEY);
    expect(stdout).not.toContain("/api?t=caps");
  } finally {
    if (spawned.proc.exitCode === null) {
      spawned.proc.kill("SIGKILL");
      await spawned.proc.exited;
    }
    files.cleanup();
  }
});

test("entrypoint exits non-zero before listening on invalid PORT or invalid config/secrets", async () => {
  const configPort = await getFreePort();
  const files = makeTempFiles(baseExampleConfig(configPort), baseExampleSecrets());
  try {
    const invalidPort = spawnEntrypoint({
      PORT: "not-a-port",
      CONFIG_PATH: files.configPath,
      SECRETS_PATH: files.secretsPath,
    });
    const invalidPortExit = await withTimeout(invalidPort.proc.exited, 5000, "invalid PORT exit");
    expect(invalidPortExit).not.toBe(0);
    const [portOut, portErr] = await Promise.all([invalidPort.stdout, invalidPort.stderr]);
    const portLines = parseJsonLines(portOut);
    expect(portLines.some((line) => String(line.error).includes("PORT"))).toBe(true);
    expect(portOut).not.toContain("server listening");
    expect(portOut).not.toContain(CLIENT_KEY);
    expect(portOut).not.toContain(GRAB_SECRET);
    expect(portOut).not.toContain(UPSTREAM_KEY);
    expect(portErr).not.toContain(GRAB_SECRET);
    expect(await portAcceptsHttp(configPort)).toBe(false);

    const scenarios = [
      {
        name: "missing config",
        configPath: join(files.dir, "missing-config.yaml"),
        secretsPath: files.secretsPath,
        expected: "configuration",
      },
      {
        name: "missing secrets",
        configPath: files.configPath,
        secretsPath: join(files.dir, "missing-secrets.yaml"),
        expected: "secrets",
      },
    ];
    for (const scenario of scenarios) {
      const port = await getFreePort();
      const spawned = spawnEntrypoint({
        PORT: String(port),
        CONFIG_PATH: scenario.configPath,
        SECRETS_PATH: scenario.secretsPath,
      });
      const exitCode = await withTimeout(spawned.proc.exited, 5000, `${scenario.name} exit`);
      expect(exitCode).not.toBe(0);
      const [stdout, stderr] = await Promise.all([spawned.stdout, spawned.stderr]);
      const lines = parseJsonLines(stdout);
      expect(
        lines.some((line) => String(line.error).toLowerCase().includes(scenario.expected)),
      ).toBe(true);
      expect(stdout).not.toContain("server listening");
      expect(stdout).not.toContain(GRAB_SECRET);
      expect(stdout).not.toContain(UPSTREAM_KEY);
      expect(stderr).not.toContain(GRAB_SECRET);
      expect(await portAcceptsHttp(port)).toBe(false);
    }
  } finally {
    files.cleanup();
  }
});

test("caps limits max sums each enabled provider's achievable depth", async () => {
  const makeCapsProvider = (indexer: ResolvedIndexer, depth: number): UpstreamProvider => ({
    indexer,
    supportsCategories: false,
    usesNewznabQueryParameters: false,
    achievableDepth: () => depth,
    async search() {
      return { items: [], status: "success", fetchedPages: 0 };
    },
    async grab() {
      return { ok: false, status: 500, errorXml: '<error code="900"/>' };
    },
  });
  const alpha = makeIndexer("https://alpha.example", { name: "alpha", maxUpstreamLimit: 100 });
  const beta = makeIndexer("https://beta.example", { name: "beta", maxUpstreamLimit: 100 });
  const gamma = makeIndexer(EASYNEWS_BASE_URL, {
    name: "gamma",
    provider: "easynews",
    apiKey: "",
  });
  const disabledNewznab = makeIndexer("https://delta.example", {
    name: "delta",
    maxUpstreamLimit: 100,
    enabled: false,
  });
  const disabledEasynews = makeIndexer(EASYNEWS_BASE_URL, {
    name: "epsilon",
    provider: "easynews",
    apiKey: "",
    enabled: false,
  });
  const providerOverrides = new Map<string, UpstreamProvider>([
    ["gamma", makeCapsProvider(gamma, 250)],
    ["epsilon", makeCapsProvider(disabledEasynews, 999)],
  ]);
  const harness = createHarness(
    makeConfig({
      aggregator: { maxResults: 1000, maxUpstreamPages: 2 },
      indexers: [alpha, beta, gamma, disabledNewznab, disabledEasynews],
    }),
    { providerOverrides },
  );
  const response = await harness.app.request(`/api?t=caps&apikey=${CLIENT_KEY}`);
  expect(response.status).toBe(200);
  const body = await response.text();
  // alpha (100 * 2) + beta (100 * 2) + gamma (250) = 650; disabled indexers excluded.
  expect(body).toContain('<limits max="650" default="100"/>');
  expect(body).toContain('<server title="Test Aggregator"');
});

test("entrypoint starts cleanly with provider easynews", async () => {
  const port = await getFreePort();
  const username = "easynews-startup-user";
  const password = "easynews-startup-pass";
  const files = makeTempFiles(
    {
      indexers: [{ name: "easynews", url: EASYNEWS_BASE_URL, provider: "easynews" }],
    },
    {
      auth: { apiKeys: [CLIENT_KEY] },
      grabSecret: GRAB_SECRET,
      indexers: [{ name: "easynews", username, password }],
    },
  );
  const spawned = spawnEntrypoint({
    PORT: String(port),
    CONFIG_PATH: files.configPath,
    SECRETS_PATH: files.secretsPath,
  });
  try {
    const health = await waitForHttpStatus(`http://127.0.0.1:${port}/healthz`, 200);
    await health.text();
    spawned.proc.kill("SIGTERM");
    const exitCode = await withTimeout(spawned.proc.exited, 5000, "easynews shutdown exit");
    expect(exitCode).toBe(0);
    const [stdout, stderr] = await Promise.all([spawned.stdout, spawned.stderr]);
    const lines = parseJsonLines(stdout);
    expect(lines.some((line) => line.msg === "server listening")).toBe(true);
    expect(stdout).not.toContain("not yet available");
    expect(stdout).not.toContain(username);
    expect(stdout).not.toContain(password);
    expect(stdout).not.toContain(GRAB_SECRET);
    expect(stderr).not.toContain(password);
  } finally {
    if (spawned.proc.exitCode === null) {
      spawned.proc.kill("SIGKILL");
      await spawned.proc.exited;
    }
    files.cleanup();
  }
});

test("caps limits max reflects achievable enabled paging depth", async () => {
  const indexers = [
    makeIndexer("https://alpha.example", { name: "alpha", maxUpstreamLimit: 100 }),
    makeIndexer("https://beta.example", { name: "beta", maxUpstreamLimit: 100 }),
    makeIndexer("https://gamma.example", { name: "gamma", maxUpstreamLimit: 100 }),
    makeIndexer("https://delta.example", {
      name: "delta",
      maxUpstreamLimit: 100,
      enabled: false,
    }),
  ];
  const harness = createHarness(
    makeConfig({ aggregator: { maxResults: 1000, maxUpstreamPages: 2 }, indexers }),
  );
  const response = await harness.app.request(`/api?t=caps&apikey=${CLIENT_KEY}`);
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(body).toContain('<limits max="600" default="100"/>');
  expect(body).toContain('<subcat id="2070" name="Movies/DVD"/>');
  expect(body).toContain('<subcat id="5010" name="TV/WEB-DL"/>');
  expect(body).toContain('<subcat id="5020" name="TV/Foreign"/>');
});

test("request log marks partial paging with pages and upstreamTotal", async () => {
  const total = 200;
  const upstream = startFakeUpstream((_request, url) => {
    if (url.pathname !== "/api") {
      return new Response("not found", { status: 404 });
    }
    const offset = Number(url.searchParams.get("offset") ?? "0");
    const limit = Number(url.searchParams.get("limit") ?? "100");
    const count = Math.max(0, Math.min(limit, total - offset));
    const items: FeedItem[] = Array.from({ length: count }, (_, index) => {
      const absoluteIndex = offset + index;
      return {
        title: `Partial.Item.${absoluteIndex}`,
        guid: `partial-guid-${absoluteIndex}`,
        size: String(1000 + absoluteIndex),
        enclosureUrl: `${url.origin}/nzb/partial-${absoluteIndex}`,
      };
    });
    return new Response(
      rssFeed(items, url.origin).replace(
        "</channel>",
        `<newznab:response offset="${offset}" total="${total}"/></channel>`,
      ),
      { status: 200, headers: { "Content-Type": "application/xml" } },
    );
  });
  try {
    const config = makeConfig({
      aggregator: { maxResults: 1000, maxUpstreamPages: 1 },
      indexers: [makeIndexer(upstream.origin, { maxUpstreamLimit: 100 })],
    });
    const harness = createHarness(config, { level: "info" });
    const response = await harness.app.request(`/api?t=tvsearch&limit=1000&apikey=${CLIENT_KEY}`);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('<newznab:response offset="0" total="200"/>');
    const searchLog = parseJsonLines(harness.logs()).find(
      (line) => line.msg === "request" && String(line.path).includes("limit=1000"),
    );
    expect(searchLog?.items).toBe(100);
    expect(searchLog?.total).toBe(200);
    expect(searchLog?.indexers).toEqual({
      alpha: {
        status: "success",
        items: 100,
        pages: 1,
        upstreamTotal: 200,
        partial: true,
      },
    });
  } finally {
    await upstream.stop();
  }
});

test("t=get dispatches a provider reference token to the resolved provider", async () => {
  const indexer = makeIndexer(EASYNEWS_BASE_URL, {
    name: "beta",
    provider: "easynews",
    apiKey: "",
    username: "easy-user",
    password: "easy-pass",
  });
  const calls: ProviderGrabRequest[] = [];
  const provider: UpstreamProvider = {
    indexer,
    supportsCategories: false,
    usesNewznabQueryParameters: false,
    achievableDepth: () => 0,
    async search() {
      return { items: [], status: "success", fetchedPages: 0 };
    },
    async grab(request) {
      calls.push(request);
      return {
        ok: true,
        status: 200,
        headers: {
          "Content-Type": "application/x-nzb",
          "Content-Disposition": 'attachment; filename="provider.nzb"',
        },
        body: new Blob(["PROVIDER-NZB"]).stream(),
      };
    },
  };
  const harness = createHarness(makeConfig({ indexers: [indexer] }), {
    providerOverrides: new Map([["beta", provider]]),
  });
  const token = harness.deps.grab.signReference({
    indexer,
    reference: "v1.provider.reference",
  });
  const response = await harness.app.request(
    `/api?t=get&guid=${encodeURIComponent(token)}&apikey=${CLIENT_KEY}`,
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/x-nzb");
  expect(response.headers.get("content-disposition")).toBe('attachment; filename="provider.nzb"');
  expect(await response.text()).toBe("PROVIDER-NZB");
  expect(calls).toHaveLength(1);
  expect(calls[0].reference).toBe("v1.provider.reference");
});
