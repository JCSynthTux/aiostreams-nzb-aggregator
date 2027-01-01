import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { ResolvedIndexer, RuntimeConfig } from "./config";
import {
  createGrabService,
  type GrabService,
  type GrabServiceDeps,
  GrabTokenError,
  sanitizeFilename,
} from "./grab";
import { createLogger, type Logger, type WritableSink } from "./logger";
import {
  type AggregatorMetrics,
  createAggregatorMetrics,
  createRegistry,
  type MetricsRegistry,
} from "./metrics";
import type { ProviderGrabRequest, ProviderOverrides, UpstreamProvider } from "./provider";
import { createQuotaManager, type QuotaTarget } from "./quota";
import { createMemoryQuotaStore } from "./quota-store";
import { createUpstreamClient, type UpstreamClient, UpstreamError } from "./upstream-client";

const CLIENT_KEY = "client-key";
const GRAB_SECRET = "grab-secret-that-is-at-least-32-characters-long";
const UPSTREAM_KEY = "upstream-secret-key";

function base64Url(input: string | Buffer): string {
  const buffer = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/u, "");
}

function manualToken(secret: string, payload: unknown): string {
  const payloadPart = base64Url(JSON.stringify(payload));
  const signature = createHmac("sha256", secret).update(payloadPart).digest();
  return `${payloadPart}.${base64Url(signature)}`;
}

function makeIndexer(url: string, overrides: Partial<ResolvedIndexer> = {}): ResolvedIndexer {
  return {
    name: "alpha",
    url,
    apiPath: "/api",
    enabled: true,
    timeoutMs: 2000,
    userAgent: "GrabAgent/1.0",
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

function makeConfig(
  indexer: ResolvedIndexer,
  overrides: Partial<RuntimeConfig> = {},
): RuntimeConfig {
  return {
    server: { port: 8080, publicBaseUrl: "https://nzb.example.com", name: "Test" },
    aggregator: {
      searchTimeoutMs: 2000,
      maxResults: 1000,
      maxUpstreamPages: 2,
      pagingBudgetMs: 2500,
      grabLinkTtlHours: 24,
      upstreamUserAgent: "GlobalAgent/1.0",
      defaultCats: "2000,5000",
      dedupAcrossIndexers: false,
      languageInference: { enabled: false, minConfidence: "high" },
      titleNormalisation: { enabled: false },
    },
    indexers: [indexer],
    auth: { apiKeys: [CLIENT_KEY] },
    grabSecret: GRAB_SECRET,
    logLevel: "info",
    logTitles: false,
    ...overrides,
  };
}

interface Harness {
  service: GrabService;
  registry: MetricsRegistry;
  metrics: AggregatorMetrics;
  upstream: UpstreamClient;
  logger: Logger;
  rawLogs: () => string;
  config: RuntimeConfig;
}

function createHarness(
  config: RuntimeConfig,
  options: { now?: () => number; providers?: ProviderOverrides } = {},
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
  const metrics = createAggregatorMetrics(registry);
  const upstream = createUpstreamClient({ metrics, logger });
  const deps: GrabServiceDeps = {
    config,
    metrics,
    logger,
    upstream,
    now: options.now,
    ...(options.providers !== undefined ? { providers: options.providers } : {}),
  };
  const service = createGrabService(deps);
  return { service, registry, metrics, upstream, logger, rawLogs: () => buffer, config };
}

function streamOfText(text: string): ReadableStream<Uint8Array> {
  return new Blob([text]).stream();
}

function fakeProvider(
  indexer: ResolvedIndexer,
  calls: ProviderGrabRequest[],
  result: Awaited<ReturnType<UpstreamProvider["grab"]>>,
): UpstreamProvider {
  return {
    indexer,
    supportsCategories: false,
    usesNewznabQueryParameters: false,
    achievableDepth: () => 0,
    async search() {
      return { items: [], status: "success", fetchedPages: 0 };
    },
    async grab(request) {
      calls.push(request);
      return result;
    },
  };
}

async function readBodyBytes(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    chunks.push(value);
    total += value.length;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

function readBodyText(body: ReadableStream<Uint8Array>): Promise<string> {
  return readBodyBytes(body).then((bytes) => new TextDecoder().decode(bytes));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("grab token round-trips across instances sharing grabSecret without stored state", () => {
  const indexer = makeIndexer("https://alpha.example");
  const config = makeConfig(indexer);
  const first = createHarness(config);
  const second = createHarness(config);
  const token = first.service.signTarget({
    indexer,
    url: "https://alpha.example/nzb/1?i=123&r=abc",
  });
  const verified = second.service.verifyToken(token);
  expect(verified).not.toBeInstanceOf(GrabTokenError);
  if (!(verified instanceof GrabTokenError)) {
    expect(verified.kind).toBe("url");
    expect(verified.indexer.name).toBe("alpha");
    if (verified.kind === "url") {
      expect(verified.url.href).toBe("https://alpha.example/nzb/1?i=123&r=abc");
    }
  }
});

test("token payload contains indexer, url, exp and no upstream key or userinfo", () => {
  const nowMs = 1_700_000_000_000;
  const indexer = makeIndexer("https://alpha.example");
  const config = makeConfig(indexer, {
    aggregator: {
      ...makeConfig(indexer).aggregator,
      grabLinkTtlHours: 2,
    },
  });
  const { service } = createHarness(config, { now: () => nowMs });
  const token = service.signTarget({
    indexer,
    url: "https://user:pass@alpha.example/nzb/1?i=123&apikey=upstream-secret-key&r=abc",
  });
  expect(token).not.toContain("=");
  expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  const [payloadPart, signaturePart] = token.split(".");
  expect(signaturePart.length).toBe(43);
  const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;
  expect(Object.keys(payload).sort()).toEqual(["exp", "indexer", "url"]);
  expect(payload).not.toHaveProperty("ref");
  expect(payload.indexer).toBe("alpha");
  expect(payload.exp).toBe(Math.floor(nowMs / 1000) + 2 * 3600);
  const payloadUrl = String(payload.url);
  expect(payloadUrl).not.toContain("upstream-secret-key");
  expect(payloadUrl).not.toContain("apikey");
  expect(payloadUrl).not.toContain("user:pass");
  expect(payloadUrl).toContain("i=123");
  expect(payloadUrl).toContain("r=abc");
  expect(token).not.toContain("upstream-secret-key");
  const decodedToken = Buffer.from(token, "base64url").toString("utf8");
  expect(decodedToken).not.toContain("upstream-secret-key");
});

test("tampered payload or signature and malformed tokens are rejected", () => {
  const indexer = makeIndexer("https://alpha.example");
  const { service } = createHarness(makeConfig(indexer));
  const token = service.signTarget({ indexer, url: "https://alpha.example/nzb/1" });
  const [payloadPart, signaturePart] = token.split(".");

  const tamperedPayload = `${base64Url(
    JSON.stringify({ indexer: "alpha", url: "https://alpha.example/nzb/evil", exp: 9999999999 }),
  )}.${signaturePart}`;
  expect(service.verifyToken(tamperedPayload)).toBeInstanceOf(GrabTokenError);

  const flipped = (signaturePart.startsWith("A") ? "B" : "A") + signaturePart.slice(1);
  expect(service.verifyToken(`${payloadPart}.${flipped}`)).toBeInstanceOf(GrabTokenError);

  const shortSignature = `${payloadPart}.${signaturePart.slice(0, 20)}`;
  const shortResult = service.verifyToken(shortSignature);
  expect(shortResult).toBeInstanceOf(GrabTokenError);
  expect((shortResult as GrabTokenError).reason).toBe("signature");

  const malformedTokens = [
    "",
    "abc",
    "abc.",
    ".abc",
    "a.b.c",
    `${payloadPart}.not%valid`,
    `${payloadPart}.!!!!`,
    "!!!.???",
  ];
  for (const bad of malformedTokens) {
    expect(service.verifyToken(bad)).toBeInstanceOf(GrabTokenError);
  }
});

test("token expires at exp and is rejected at or after expiry", () => {
  const indexer = makeIndexer("https://alpha.example");
  const config = makeConfig(indexer, {
    aggregator: {
      ...makeConfig(indexer).aggregator,
      grabLinkTtlHours: 1,
    },
  });
  let currentNow = 1_700_000_000_000;
  const { service } = createHarness(config, { now: () => currentNow });
  const token = service.signTarget({ indexer, url: "https://alpha.example/nzb/1" });
  const [payloadPart] = token.split(".");
  const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")) as {
    exp: number;
  };
  expect(payload.exp).toBe(Math.floor(currentNow / 1000) + 3600);

  currentNow = (payload.exp - 1) * 1000;
  expect(service.verifyToken(token)).not.toBeInstanceOf(GrabTokenError);

  currentNow = payload.exp * 1000;
  const expired = service.verifyToken(token);
  expect(expired).toBeInstanceOf(GrabTokenError);
  expect((expired as GrabTokenError).reason).toBe("expired");

  currentNow = (payload.exp + 100) * 1000;
  expect(service.verifyToken(token)).toBeInstanceOf(GrabTokenError);
});

test("headers and signature verification reject <32 char secrets at signing only via config", () => {
  const indexer = makeIndexer("https://alpha.example");
  const { service } = createHarness(makeConfig(indexer));
  const token = service.signTarget({ indexer, url: "https://alpha.example/nzb/1" });
  const [payloadPart, signaturePart] = token.split(".");
  // Longer than 32 bytes signature fails length check before timingSafeEqual.
  const longSignature = `${payloadPart}.${signaturePart}AAAA`;
  const result = service.verifyToken(longSignature);
  expect(result).toBeInstanceOf(GrabTokenError);
  expect((result as GrabTokenError).reason).toBe("signature");
});

test("disabled indexer token is rejected", async () => {
  const enabledIndexer = makeIndexer("https://alpha.example");
  const disabledIndexer = makeIndexer("https://alpha.example", { enabled: false });
  const signer = createHarness(makeConfig(enabledIndexer));
  const token = signer.service.signTarget({
    indexer: enabledIndexer,
    url: "https://alpha.example/nzb/1",
  });
  const verifier = createHarness(makeConfig(disabledIndexer));
  const result = verifier.service.verifyToken(token);
  expect(result).toBeInstanceOf(GrabTokenError);
  expect((result as GrabTokenError).reason).toBe("indexer");

  const grabResult = await verifier.service.handleGrab(token);
  expect(grabResult.ok).toBe(false);
  if (!grabResult.ok) {
    expect(grabResult.status).toBe(400);
    expect(grabResult.errorXml).toContain('<error code="900"');
  }
});

test("non-HTTP target and foreign-origin target are rejected during verification", () => {
  const indexer = makeIndexer("https://alpha.example");
  const { service } = createHarness(makeConfig(indexer));
  const exp = Math.floor(Date.now() / 1000) + 3600;

  const ftpToken = manualToken(GRAB_SECRET, {
    indexer: "alpha",
    url: "ftp://alpha.example/nzb/1",
    exp,
  });
  const ftpResult = service.verifyToken(ftpToken);
  expect(ftpResult).toBeInstanceOf(GrabTokenError);
  expect((ftpResult as GrabTokenError).reason).toBe("scheme");

  const foreignToken = manualToken(GRAB_SECRET, {
    indexer: "alpha",
    url: "https://evil.example/nzb/1",
    exp,
  });
  const foreignResult = service.verifyToken(foreignToken);
  expect(foreignResult).toBeInstanceOf(GrabTokenError);
  expect((foreignResult as GrabTokenError).reason).toBe("origin");

  const userinfoToken = manualToken(GRAB_SECRET, {
    indexer: "alpha",
    url: "https://user:pass@alpha.example/nzb/1",
    exp,
  });
  expect(service.verifyToken(userinfoToken)).toBeInstanceOf(GrabTokenError);

  const unknownIndexerToken = manualToken(GRAB_SECRET, {
    indexer: "unknown",
    url: "https://alpha.example/nzb/1",
    exp,
  });
  expect(service.verifyToken(unknownIndexerToken)).toBeInstanceOf(GrabTokenError);

  const wrongSignatureToken = manualToken("different-secret-that-is-at-least-32-chars", {
    indexer: "alpha",
    url: "https://alpha.example/nzb/1",
    exp,
  });
  expect(service.verifyToken(wrongSignatureToken)).toBeInstanceOf(GrabTokenError);
});

test("signTarget rejects non-HTTP and foreign-origin targets", () => {
  const indexer = makeIndexer("https://alpha.example");
  const { service } = createHarness(makeConfig(indexer));
  expect(() => service.signTarget({ indexer, url: "ftp://alpha.example/nzb" })).toThrow(
    GrabTokenError,
  );
  expect(() => service.signTarget({ indexer, url: "https://evil.example/nzb" })).toThrow(
    GrabTokenError,
  );
});

test("grabHosts allows signing, verifying, and fetching grab targets on configured hosts", async () => {
  const received: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      received.push(req.url);
      return new Response("ALT-NZB", {
        status: 200,
        headers: { "Content-Type": "application/x-nzb" },
      });
    },
  });
  try {
    const origin = `http://127.0.0.1:${server.port}`;
    const targetUrl = `http://localhost:${server.port}/nzb/alt`;
    const strictIndexer = makeIndexer(origin);
    const strict = createHarness(makeConfig(strictIndexer));
    expect(() => strict.service.signTarget({ indexer: strictIndexer, url: targetUrl })).toThrow(
      GrabTokenError,
    );

    const indexer = makeIndexer(origin, { grabHosts: ["localhost"] });
    const harness = createHarness(makeConfig(indexer));
    const token = harness.service.signTarget({ indexer, url: targetUrl });
    const verified = harness.service.verifyToken(token);
    expect(verified).not.toBeInstanceOf(GrabTokenError);
    if (!(verified instanceof GrabTokenError)) {
      expect(verified.kind).toBe("url");
      if (verified.kind === "url") {
        expect(verified.url.hostname).toBe("localhost");
      }
    }
    const result = await harness.service.handleGrab(token);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(await readBodyText(result.body)).toBe("ALT-NZB");
    }
    expect(received).toHaveLength(1);
    expect(new URL(received[0]).hostname).toBe("localhost");
  } finally {
    server.stop(true);
  }
});

test("grab failure warnings include sanitized diagnostics and detail", async () => {
  const htmlBody =
    "<html><body>upstream failure apikey=upstream-secret-key https://alpha.example/get?t=get&apikey=upstream-secret-key</body></html>";
  const server = Bun.serve({
    port: 0,
    fetch() {
      return new Response(htmlBody, {
        status: 503,
        headers: { "Content-Type": "text/html" },
      });
    },
  });
  try {
    const origin = `http://127.0.0.1:${server.port}`;
    const indexer = makeIndexer(origin);
    const harness = createHarness(makeConfig(indexer));
    const token = harness.service.signTarget({ indexer, url: `${origin}/nzb/1` });
    const result = await harness.service.handleGrab(token);
    expect(result.ok).toBe(false);
    const lines = harness
      .rawLogs()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const warning = lines.find((line) => line.msg === "grab failed");
    expect(warning).toBeDefined();
    expect(warning?.indexer).toBe("alpha");
    expect(warning?.reason).toBe("http_status");
    expect(warning?.status).toBe(503);
    expect(warning?.contentType).toBe("text/html");
    expect(typeof warning?.bodyBytes).toBe("number");
    expect(typeof warning?.elapsedMs).toBe("number");
    expect(String(warning?.detail)).toContain("HTTP 503");
    const logs = harness.rawLogs();
    expect(logs).not.toContain(UPSTREAM_KEY);
    expect(logs).not.toContain("?t=get");
    expect(logs).not.toContain("apikey");
  } finally {
    server.stop(true);
  }
});

test("missing guid returns HTTP 400 Newznab error code 200", async () => {
  const indexer = makeIndexer("https://alpha.example");
  const harness = createHarness(makeConfig(indexer));
  for (const token of [undefined, null, ""]) {
    const result = await harness.service.handleGrab(token);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(400);
      expect(result.errorXml).toContain('<error code="200"');
      expect(result.errorXml.toLowerCase()).toContain("guid");
    }
  }
});

test("invalid and expired tokens return HTTP 400 Newznab error code 900 without upstream fetch", async () => {
  let requests = 0;
  const server = Bun.serve({
    port: 0,
    fetch() {
      requests += 1;
      return new Response("NZB-DATA");
    },
  });
  try {
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`);
    let currentNow = 1_700_000_000_000;
    const harness = createHarness(makeConfig(indexer), { now: () => currentNow });
    const token = harness.service.signTarget({
      indexer,
      url: `http://127.0.0.1:${server.port}/nzb/1`,
    });

    const tampered = `${token.split(".")[0]}.${"A".repeat(43)}`;
    const tamperedResult = await harness.service.handleGrab(tampered);
    expect(tamperedResult.ok).toBe(false);
    if (!tamperedResult.ok) {
      expect(tamperedResult.status).toBe(400);
      expect(tamperedResult.errorXml).toContain('<error code="900"');
    }

    const foreignToken = manualToken(GRAB_SECRET, {
      indexer: "alpha",
      url: "https://evil.example/nzb/1",
      exp: Math.floor(currentNow / 1000) + 3600,
    });
    const foreignResult = await harness.service.handleGrab(foreignToken);
    expect(foreignResult.ok).toBe(false);
    if (!foreignResult.ok) {
      expect(foreignResult.status).toBe(400);
      expect(foreignResult.errorXml).toContain('<error code="900"');
    }

    currentNow += (24 * 3600 + 10) * 1000;
    const expiredResult = await harness.service.handleGrab(token);
    expect(expiredResult.ok).toBe(false);
    if (!expiredResult.ok) {
      expect(expiredResult.status).toBe(400);
      expect(expiredResult.errorXml).toContain('<error code="900"');
    }
    expect(requests).toBe(0);
    expect(harness.rawLogs()).not.toContain(token);
    expect(harness.rawLogs()).not.toContain("evil.example");
  } finally {
    server.stop(true);
  }
});

test("handleGrab streams NZB bytes, sends headers, injects indexer key, and records metrics", async () => {
  const received: Array<{ url: string; headers: Headers }> = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      received.push({ url: req.url, headers: req.headers });
      return new Response("NZB-DATA", {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": 'attachment; filename="release.nzb"',
        },
      });
    },
  });
  try {
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`);
    const harness = createHarness(makeConfig(indexer));
    const token = harness.service.signTarget({
      indexer,
      url: `http://127.0.0.1:${server.port}/nzb/1?i=123&r=abc&apikey=${UPSTREAM_KEY}`,
    });

    const result = await harness.service.handleGrab(token);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.status).toBe(200);
    expect(result.headers["Content-Type"]).toBe("application/x-nzb");
    expect(result.headers["Content-Disposition"]).toBe('attachment; filename="release.nzb"');
    expect(await readBodyText(result.body)).toBe("NZB-DATA");

    expect(received).toHaveLength(1);
    const requestUrl = new URL(received[0].url);
    expect(requestUrl.pathname).toBe("/nzb/1");
    expect(requestUrl.searchParams.get("apikey")).toBe(UPSTREAM_KEY);
    expect(requestUrl.searchParams.get("i")).toBe("123");
    expect(requestUrl.searchParams.get("r")).toBe("abc");
    expect(received[0].headers.get("user-agent")).toBe("GrabAgent/1.0");

    expect(harness.registry.get("aggregator_grabs_total", ["alpha"])).toBe(1);
    expect(harness.registry.get("aggregator_grab_duration_seconds", ["alpha"])).toBe(1);
    expect(harness.registry.get("aggregator_indexer_requests_total", ["alpha", "success"])).toBe(1);
    expect(harness.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
    expect(harness.rawLogs()).not.toContain(UPSTREAM_KEY);
    expect(harness.rawLogs()).not.toContain("127.0.0.1");
  } finally {
    server.stop(true);
  }
});

test("filename is derived from upstream Content-Disposition or URL path and sanitized", async () => {
  let mode: "header" | "noheader" = "header";
  const server = Bun.serve({
    port: 0,
    fetch() {
      if (mode === "header") {
        return new Response("NZB", {
          status: 200,
          headers: {
            "Content-Disposition": 'attachment; filename="../../evil\\name\\"quoted\\".nzb"',
          },
        });
      }
      return new Response("NZB", { status: 200 });
    },
  });
  try {
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`);
    const harness = createHarness(makeConfig(indexer));
    const headerToken = harness.service.signTarget({
      indexer,
      url: `http://127.0.0.1:${server.port}/nzb/1`,
    });
    const headerResult = await harness.service.handleGrab(headerToken);
    expect(headerResult.ok).toBe(true);
    if (headerResult.ok) {
      const disposition = headerResult.headers["Content-Disposition"];
      expect(disposition).toMatch(/^attachment; filename="[^"/\\]+\.nzb"$/);
      expect(disposition).not.toContain("..");
      expect(disposition).not.toContain("evil/");
      expect(disposition).toContain('filename="evilnamequoted.nzb"');
      await readBodyBytes(headerResult.body);
    }

    mode = "noheader";
    const noHeaderToken = harness.service.signTarget({
      indexer,
      url: `http://127.0.0.1:${server.port}/nzb/My%20Release%20File`,
    });
    const noHeaderResult = await harness.service.handleGrab(noHeaderToken);
    expect(noHeaderResult.ok).toBe(true);
    if (noHeaderResult.ok) {
      expect(noHeaderResult.headers["Content-Disposition"]).toBe(
        'attachment; filename="My Release File.nzb"',
      );
      await readBodyBytes(noHeaderResult.body);
    }
  } finally {
    server.stop(true);
  }
});

test("sanitizeFilename enforces basename, no quotes/path/control chars, ASCII, and .nzb suffix", () => {
  expect(sanitizeFilename("release.nzb")).toBe("release.nzb");
  expect(sanitizeFilename("release.NZB")).toBe("release.nzb");
  expect(sanitizeFilename("release")).toBe("release.nzb");
  expect(sanitizeFilename("../../etc/passwd")).toBe("passwd.nzb");
  expect(sanitizeFilename("a\\b\\c")).toBe("c.nzb");
  expect(sanitizeFilename('bad\r\n"name".nzb')).toBe("badname.nzb");
  expect(sanitizeFilename("Café Réléase")).toBe("Caf_ R_l_ase.nzb");
  expect(sanitizeFilename(undefined)).toBe("download.nzb");
  expect(sanitizeFilename("")).toBe("download.nzb");
  expect(sanitizeFilename("..")).toBe("download.nzb");
});

test("non-ASCII upstream filename is sanitized to printable ASCII", async () => {
  const server = Bun.serve({
    port: 0,
    fetch() {
      return new Response("NZB", {
        status: 200,
        headers: {
          "Content-Disposition": "attachment; filename*=UTF-8''Caf%C3%A9%20R%C3%A9lease.nzb",
        },
      });
    },
  });
  try {
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`);
    const harness = createHarness(makeConfig(indexer));
    const token = harness.service.signTarget({
      indexer,
      url: `http://127.0.0.1:${server.port}/nzb/caf%C3%A9`,
    });
    const result = await harness.service.handleGrab(token);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const disposition = result.headers["Content-Disposition"];
    expect(disposition).toBe('attachment; filename="Caf_ R_lease.nzb"');
    expect(disposition).toMatch(/^[\x20-\x7e]+$/u);
    await readBodyBytes(result.body);
  } finally {
    server.stop(true);
  }
});

test("same-origin redirect is followed with apikey re-injected", async () => {
  const requests: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      requests.push(req.url);
      const url = new URL(req.url);
      if (url.pathname === "/start") {
        return new Response(null, { status: 302, headers: { Location: "/nzb/redirected.nzb" } });
      }
      return new Response("REDIRECTED-NZB", { status: 200 });
    },
  });
  try {
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`);
    const harness = createHarness(makeConfig(indexer));
    const token = harness.service.signTarget({
      indexer,
      url: `http://127.0.0.1:${server.port}/start`,
    });
    const result = await harness.service.handleGrab(token);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.status).toBe(200);
    expect(result.headers["Content-Type"]).toBe("application/x-nzb");
    expect(await readBodyText(result.body)).toBe("REDIRECTED-NZB");
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(new URL(request).searchParams.get("apikey")).toBe(UPSTREAM_KEY);
    }
    expect(harness.registry.get("aggregator_grabs_total", ["alpha"])).toBe(1);
    expect(harness.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
  } finally {
    server.stop(true);
  }
});

test("cross-origin redirect is rejected with HTTP 500 code 900, no apikey leak, and invalid_response metric", async () => {
  let foreignRequests = 0;
  const foreign = Bun.serve({
    port: 0,
    fetch(req) {
      foreignRequests += 1;
      return new Response(`FOREIGN-${req.headers.get("host")}`);
    },
  });
  const alpha = Bun.serve({
    port: 0,
    fetch() {
      return new Response(null, {
        status: 302,
        headers: { Location: `http://127.0.0.1:${foreign.port}/nzb` },
      });
    },
  });
  try {
    const indexer = makeIndexer(`http://127.0.0.1:${alpha.port}`);
    const harness = createHarness(makeConfig(indexer));
    const token = harness.service.signTarget({
      indexer,
      url: `http://127.0.0.1:${alpha.port}/start`,
    });
    const result = await harness.service.handleGrab(token);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.errorXml).toContain('<error code="900"');
      expect(result.errorXml).not.toContain("FOREIGN");
    }
    expect(foreignRequests).toBe(0);
    expect(
      harness.registry.get("aggregator_indexer_errors_total", ["alpha", "invalid_response"]),
    ).toBe(1);
    expect(harness.registry.get("aggregator_grabs_total", ["alpha"]) ?? 0).toBe(0);
    expect(harness.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
    expect(harness.rawLogs()).not.toContain("127.0.0.1");
    expect(harness.rawLogs()).not.toContain(UPSTREAM_KEY);
  } finally {
    alpha.stop(true);
    foreign.stop(true);
  }
});

test("redirect to a configured grabHost is followed with apikey re-injected", async () => {
  const downloads: string[] = [];
  const download = Bun.serve({
    port: 0,
    fetch(req) {
      downloads.push(req.url);
      return new Response("GRABHOST-NZB", { status: 200 });
    },
  });
  const alpha = Bun.serve({
    port: 0,
    fetch() {
      return new Response(null, {
        status: 302,
        headers: { Location: `http://127.0.0.1:${download.port}/nzb/alt.nzb` },
      });
    },
  });
  try {
    const origin = `http://127.0.0.1:${alpha.port}`;
    const strictIndexer = makeIndexer(origin);
    const strict = createHarness(makeConfig(strictIndexer));
    const strictToken = strict.service.signTarget({
      indexer: strictIndexer,
      url: `${origin}/start`,
    });
    const rejected = await strict.service.handleGrab(strictToken);
    expect(rejected.ok).toBe(false);
    expect(downloads).toHaveLength(0);

    const indexer = makeIndexer(origin, { grabHosts: ["127.0.0.1"] });
    const harness = createHarness(makeConfig(indexer));
    const token = harness.service.signTarget({ indexer, url: `${origin}/start` });
    const result = await harness.service.handleGrab(token);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(await readBodyText(result.body)).toBe("GRABHOST-NZB");
    }
    expect(downloads).toHaveLength(1);
    expect(new URL(downloads[0]).searchParams.get("apikey")).toBe(UPSTREAM_KEY);
  } finally {
    alpha.stop(true);
    download.stop(true);
  }
});

test("redirect limit is enforced as HTTP 500 code 900 invalid_response", async () => {
  let requests = 0;
  const server = Bun.serve({
    port: 0,
    fetch() {
      requests += 1;
      return new Response(null, { status: 302, headers: { Location: "/loop" } });
    },
  });
  try {
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`);
    const harness = createHarness(makeConfig(indexer));
    const token = harness.service.signTarget({
      indexer,
      url: `http://127.0.0.1:${server.port}/loop`,
    });
    const result = await harness.service.handleGrab(token);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.errorXml).toContain('<error code="900"');
    }
    expect(requests).toBe(4);
    expect(
      harness.registry.get("aggregator_indexer_errors_total", ["alpha", "invalid_response"]),
    ).toBe(1);
    expect(harness.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
  } finally {
    server.stop(true);
  }
});

test("upstream non-2xx returns HTTP 500 code 900 with no upstream body and no grab increment", async () => {
  const server = Bun.serve({
    port: 0,
    fetch() {
      return new Response("<html>upstream secret 503 page</html>", { status: 503 });
    },
  });
  try {
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`);
    const harness = createHarness(makeConfig(indexer));
    const token = harness.service.signTarget({
      indexer,
      url: `http://127.0.0.1:${server.port}/nzb/1`,
    });
    const result = await harness.service.handleGrab(token);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.errorXml).toContain('<error code="900"');
      expect(result.errorXml).not.toContain("upstream secret");
      expect(result.errorXml).not.toContain("503 page");
      expect(result.errorXml).not.toContain("<html");
    }
    expect(harness.registry.get("aggregator_grabs_total", ["alpha"]) ?? 0).toBe(0);
    expect(harness.registry.get("aggregator_grab_duration_seconds", ["alpha"])).toBeUndefined();
    expect(harness.registry.get("aggregator_indexer_errors_total", ["alpha", "http_status"])).toBe(
      1,
    );
    expect(harness.registry.get("aggregator_indexer_requests_total", ["alpha", "error"])).toBe(1);
    expect(harness.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
  } finally {
    server.stop(true);
  }
});

test("upstream network failure returns HTTP 500 code 900 and records metrics", async () => {
  const temp = Bun.serve({ port: 0, fetch: () => new Response("x") });
  const deadPort = temp.port;
  temp.stop(true);
  const indexer = makeIndexer(`http://127.0.0.1:${deadPort}`, { timeoutMs: 1000 });
  const harness = createHarness(makeConfig(indexer));
  const token = harness.service.signTarget({
    indexer,
    url: `http://127.0.0.1:${deadPort}/nzb/1`,
  });
  const result = await harness.service.handleGrab(token);
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.status).toBe(500);
    expect(result.errorXml).toContain('<error code="900"');
  }
  expect(harness.registry.get("aggregator_grabs_total", ["alpha"]) ?? 0).toBe(0);
  expect(harness.registry.get("aggregator_indexer_errors_total", ["alpha", "network"])).toBe(1);
  expect(harness.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
  expect(harness.rawLogs()).not.toContain("127.0.0.1");
  expect(harness.rawLogs()).not.toContain(UPSTREAM_KEY);
});

test("grab timeout before response returns HTTP 500 code 900 with timeout metrics", async () => {
  const server = Bun.serve({
    port: 0,
    fetch() {
      return new Promise<Response>(() => {});
    },
  });
  try {
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`, { timeoutMs: 80 });
    const harness = createHarness(makeConfig(indexer));
    const token = harness.service.signTarget({
      indexer,
      url: `http://127.0.0.1:${server.port}/nzb/1`,
    });
    const started = Date.now();
    const result = await harness.service.handleGrab(token);
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.errorXml).toContain('<error code="900"');
    }
    expect(harness.registry.get("aggregator_grabs_total", ["alpha"]) ?? 0).toBe(0);
    expect(harness.registry.get("aggregator_indexer_errors_total", ["alpha", "timeout"])).toBe(1);
    expect(harness.registry.get("aggregator_indexer_requests_total", ["alpha", "timeout"])).toBe(1);
    expect(harness.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
  } finally {
    server.stop(true);
  }
});

test("grab timeout remains armed during body read and terminates the stream", async () => {
  const encoder = new TextEncoder();
  const server = Bun.serve({
    port: 0,
    fetch() {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("NZB-PARTIAL"));
        },
      });
      return new Response(stream, { status: 200 });
    },
  });
  try {
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`, { timeoutMs: 90 });
    const harness = createHarness(makeConfig(indexer));
    const token = harness.service.signTarget({
      indexer,
      url: `http://127.0.0.1:${server.port}/nzb/1`,
    });
    const result = await harness.service.handleGrab(token);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const reader = result.body.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("NZB-PARTIAL");
    let caught: unknown;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) {
          break;
        }
      }
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(UpstreamError);
    expect((caught as UpstreamError).reason).toBe("timeout");
    expect(harness.registry.get("aggregator_indexer_errors_total", ["alpha", "timeout"])).toBe(1);
    expect(harness.registry.get("aggregator_indexer_requests_total", ["alpha", "timeout"])).toBe(1);
    expect(harness.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
  } finally {
    server.stop(true);
  }
});

test("client disconnect aborts upstream grab fetch and resets active gauge", async () => {
  const encoder = new TextEncoder();
  const server = Bun.serve({
    port: 0,
    fetch() {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("STREAM-START"));
        },
      });
      return new Response(stream, { status: 200 });
    },
  });
  try {
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`, { timeoutMs: 5000 });
    const harness = createHarness(makeConfig(indexer));
    const token = harness.service.signTarget({
      indexer,
      url: `http://127.0.0.1:${server.port}/nzb/1`,
    });
    const controller = new AbortController();
    const result = await harness.service.handleGrab(token, { signal: controller.signal });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const reader = result.body.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("STREAM-START");
    expect(harness.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(1);
    controller.abort();
    let caught: unknown;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) {
          break;
        }
      }
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(UpstreamError);
    expect((caught as UpstreamError).reason).toBe("network");
    await sleep(30);
    expect(harness.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
    expect(harness.registry.get("aggregator_indexer_requests_total", ["alpha", "error"])).toBe(1);
    expect(
      harness.registry.get("aggregator_indexer_errors_total", ["alpha", "network"]),
    ).toBeUndefined();
  } finally {
    server.stop(true);
  }
});

test("handleGrab ignores no extra target parameters because only the token determines the URL", async () => {
  const requestedPaths: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      requestedPaths.push(new URL(req.url).pathname);
      return new Response("SAFE-NZB", { status: 200 });
    },
  });
  try {
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`);
    const harness = createHarness(makeConfig(indexer));
    const token = harness.service.signTarget({
      indexer,
      url: `http://127.0.0.1:${server.port}/signed/target.nzb`,
    });
    const result = await harness.service.handleGrab(token);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(await readBodyText(result.body)).toBe("SAFE-NZB");
    }
    expect(requestedPaths).toEqual(["/signed/target.nzb"]);
  } finally {
    server.stop(true);
  }
});

interface QuotaGrabHarness extends Harness {
  quotas: ReturnType<typeof createQuotaManager>;
}

function createQuotaGrabHarness(
  config: RuntimeConfig,
  indexer: ResolvedIndexer,
  targets: QuotaTarget[],
  now: () => number,
): QuotaGrabHarness {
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
    indexers: config.indexers.map((entry) => entry.name),
    quotas: targets.map((target) => ({ indexer: target.indexer, unit: target.unit })),
    quotaStore: true,
  });
  const store = createMemoryQuotaStore({ now });
  const quotas = createQuotaManager({ store, metrics, logger, targets, now });
  const upstream = createUpstreamClient({ metrics, logger });
  const service = createGrabService({ config, metrics, logger, upstream, quotas, now });
  void indexer;
  return {
    service,
    registry,
    metrics,
    upstream,
    logger,
    rawLogs: () => buffer,
    config,
    quotas,
  };
}

test("grab denial returns HTTP 200 Newznab XML error with resetsAt in quota timezone", async () => {
  const nowMs = Date.parse("2026-12-31T10:00:00Z");
  const hits: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      hits.push(req.url);
      return new Response("NZB-DATA", {
        status: 200,
        headers: { "Content-Type": "application/x-nzb" },
      });
    },
  });
  try {
    const quota = {
      limit: 1,
      reset: "daily" as const,
      resetTime: "00:00",
      timezone: "Africa/Johannesburg",
    };
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`, { quotas: { nzb: quota } });
    const config = makeConfig(indexer);
    const harness = createQuotaGrabHarness(
      config,
      indexer,
      [{ indexer: "alpha", unit: "nzb", quota }],
      () => nowMs,
    );
    const token = harness.service.signTarget({
      indexer,
      url: `http://127.0.0.1:${server.port}/nzb/1`,
    });

    const first = await harness.service.handleGrab(token);
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(await readBodyText(first.body)).toBe("NZB-DATA");
    }
    expect(hits).toHaveLength(1);
    expect(harness.registry.get("aggregator_grabs_total", ["alpha"])).toBe(1);
    expect(harness.registry.get("aggregator_indexer_quota_used", ["alpha", "nzb"])).toBe(1);
    expect(harness.registry.get("aggregator_indexer_quota_exhausted", ["alpha", "nzb"])).toBe(1);
    expect(
      harness.registry.get("aggregator_indexer_quota_resets_at_seconds", ["alpha", "nzb"]),
    ).toBe(Math.floor(Date.parse("2026-12-31T22:00:00Z") / 1000));

    const second = await harness.service.handleGrab(token);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.status).toBe(200);
      expect(second.errorXml).toContain('<error code="900"');
      expect(second.errorXml).toContain(
        "Indexer quota exceeded (nzb); resets at 2027-01-01T00:00:00+02:00",
      );
    }
    expect(hits).toHaveLength(1);
    expect(harness.registry.get("aggregator_grabs_total", ["alpha"])).toBe(1);
    expect(harness.rawLogs()).toContain("indexer quota exceeded");
  } finally {
    await server.stop(true);
  }
});

test("in-band grab Newznab download-limit error marks nzb exhausted and returns 200 XML error", async () => {
  const nowMs = Date.parse("2026-06-15T10:00:00Z");
  let hits = 0;
  const server = Bun.serve({
    port: 0,
    fetch() {
      hits += 1;
      return new Response(
        '<?xml version="1.0" encoding="UTF-8"?>\n<error code="500" description="NZB download limit reached"/>',
        { status: 200, headers: { "Content-Type": "application/xml" } },
      );
    },
  });
  try {
    const apiQuota = { limit: 5, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
    const nzbQuota = { limit: 7, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`, {
      quotas: { api: apiQuota, nzb: nzbQuota },
    });
    const config = makeConfig(indexer);
    const harness = createQuotaGrabHarness(
      config,
      indexer,
      [
        { indexer: "alpha", unit: "api", quota: apiQuota },
        { indexer: "alpha", unit: "nzb", quota: nzbQuota },
      ],
      () => nowMs,
    );
    const token = harness.service.signTarget({
      indexer,
      url: `http://127.0.0.1:${server.port}/nzb/1`,
    });

    const result = await harness.service.handleGrab(token);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(200);
      expect(result.errorXml).toContain('<error code="900"');
      expect(result.errorXml).toContain(
        "Indexer quota exceeded (nzb); resets at 2026-06-16T00:00:00+00:00",
      );
    }
    expect(hits).toBe(1);
    expect(harness.registry.get("aggregator_grabs_total", ["alpha"])).toBe(0);
    expect(
      harness.registry.get("aggregator_indexer_errors_total", ["alpha", "quota_exhausted"]),
    ).toBe(1);
    expect(
      harness.registry.get("aggregator_indexer_errors_total", ["alpha", "invalid_response"]),
    ).toBe(0);
    expect(harness.registry.get("aggregator_indexer_quota_used", ["alpha", "nzb"])).toBe(7);
    expect(harness.registry.get("aggregator_indexer_quota_exhausted", ["alpha", "nzb"])).toBe(1);
    expect(harness.registry.get("aggregator_indexer_quota_exhausted", ["alpha", "api"])).toBe(0);
    expect(harness.rawLogs()).toContain("upstream quota exhausted");

    const second = await harness.service.handleGrab(token);
    expect(second.ok).toBe(false);
    expect(hits).toBe(1);
    if (!second.ok) {
      expect(second.status).toBe(200);
      expect(second.errorXml).toContain("Indexer quota exceeded (nzb)");
    }
  } finally {
    await server.stop(true);
  }
});

test("in-band grab quota error without nzb wording defaults to the api unit", async () => {
  const nowMs = Date.parse("2026-06-15T10:00:00Z");
  const server = Bun.serve({
    port: 0,
    fetch() {
      return new Response(
        '<?xml version="1.0" encoding="UTF-8"?><error code="500" description="Daily API limit reached"/>',
        { status: 200, headers: { "Content-Type": "application/xml" } },
      );
    },
  });
  try {
    const apiQuota = { limit: 3, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
    const nzbQuota = { limit: 7, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`, {
      quotas: { api: apiQuota, nzb: nzbQuota },
    });
    const config = makeConfig(indexer);
    const harness = createQuotaGrabHarness(
      config,
      indexer,
      [
        { indexer: "alpha", unit: "api", quota: apiQuota },
        { indexer: "alpha", unit: "nzb", quota: nzbQuota },
      ],
      () => nowMs,
    );
    const token = harness.service.signTarget({
      indexer,
      url: `http://127.0.0.1:${server.port}/nzb/1`,
    });
    const result = await harness.service.handleGrab(token);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(200);
      expect(result.errorXml).toContain("Indexer quota exceeded (api)");
      expect(result.errorXml).toContain("2026-06-16T00:00:00+00:00");
    }
    expect(harness.registry.get("aggregator_indexer_quota_exhausted", ["alpha", "api"])).toBe(1);
    expect(harness.registry.get("aggregator_indexer_quota_exhausted", ["alpha", "nzb"])).toBe(0);
  } finally {
    await server.stop(true);
  }
});

test("in-band HTTP 429 on grab marks quotas exhausted and returns 200 XML error", async () => {
  const nowMs = Date.parse("2026-06-15T10:00:00Z");
  const server = Bun.serve({
    port: 0,
    fetch() {
      return new Response("Too Many Requests", { status: 429 });
    },
  });
  try {
    const apiQuota = { limit: 3, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`, { quotas: { api: apiQuota } });
    const config = makeConfig(indexer);
    const harness = createQuotaGrabHarness(
      config,
      indexer,
      [{ indexer: "alpha", unit: "api", quota: apiQuota }],
      () => nowMs,
    );
    const token = harness.service.signTarget({
      indexer,
      url: `http://127.0.0.1:${server.port}/nzb/1`,
    });
    const result = await harness.service.handleGrab(token);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(200);
      expect(result.errorXml).toContain('<error code="900"');
      expect(result.errorXml).toContain("Indexer quota exceeded (api)");
    }
    expect(harness.registry.get("aggregator_indexer_requests_total", ["alpha", "error"])).toBe(1);
    expect(harness.registry.get("aggregator_indexer_errors_total", ["alpha", "http_status"])).toBe(
      1,
    );
    expect(harness.registry.get("aggregator_indexer_quota_exhausted", ["alpha", "api"])).toBe(1);
  } finally {
    await server.stop(true);
  }
});

test("non-quota Newznab XML error on grab stays a 500 upstream failure", async () => {
  const server = Bun.serve({
    port: 0,
    fetch() {
      return new Response(
        '<?xml version="1.0" encoding="UTF-8"?><error code="100" description="Incorrect user credentials"/>',
        { status: 200, headers: { "Content-Type": "application/xml" } },
      );
    },
  });
  try {
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`);
    const config = makeConfig(indexer);
    const harness = createHarness(config);
    const token = harness.service.signTarget({
      indexer,
      url: `http://127.0.0.1:${server.port}/nzb/1`,
    });
    const result = await harness.service.handleGrab(token);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.errorXml).toContain('<error code="900"');
      expect(result.errorXml).toContain("Upstream grab failed");
      expect(result.errorXml).not.toContain("Incorrect user credentials");
    }
    expect(
      harness.registry.get("aggregator_indexer_errors_total", ["alpha", "invalid_response"]),
    ).toBe(1);
    expect(harness.registry.get("aggregator_grabs_total", ["alpha"]) ?? 0).toBe(0);
  } finally {
    await server.stop(true);
  }
});

test("NZB XML responses still stream through the grab body classifier unchanged", async () => {
  const nzb =
    '<?xml version="1.0" encoding="UTF-8"?>\n<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file/></nzb>';
  const server = Bun.serve({
    port: 0,
    fetch() {
      return new Response(nzb, { status: 200, headers: { "Content-Type": "application/x-nzb" } });
    },
  });
  try {
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`);
    const config = makeConfig(indexer);
    const harness = createHarness(config);
    const token = harness.service.signTarget({
      indexer,
      url: `http://127.0.0.1:${server.port}/nzb/1`,
    });
    const result = await harness.service.handleGrab(token);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(await readBodyText(result.body)).toBe(nzb);
    }
    expect(harness.registry.get("aggregator_grabs_total", ["alpha"])).toBe(1);
  } finally {
    await server.stop(true);
  }
});

test("exhausted finite api quota does not block unlimited nzb grabs", async () => {
  const nowMs = Date.parse("2026-06-15T10:00:00Z");
  let hits = 0;
  const server = Bun.serve({
    port: 0,
    fetch() {
      hits += 1;
      return new Response("NZB-DATA", {
        status: 200,
        headers: { "Content-Type": "application/x-nzb" },
      });
    },
  });
  try {
    const apiQuota = { limit: 1, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
    const nzbQuota = { limit: null, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`, {
      quotas: { api: apiQuota, nzb: nzbQuota },
    });
    const config = makeConfig(indexer);
    const harness = createQuotaGrabHarness(
      config,
      indexer,
      [
        { indexer: "alpha", unit: "api", quota: apiQuota },
        { indexer: "alpha", unit: "nzb", quota: nzbQuota },
      ],
      () => nowMs,
    );

    const apiAllowed = await harness.quotas.reserve("alpha", "api");
    expect(apiAllowed?.allowed).toBe(true);
    const apiDenied = await harness.quotas.reserve("alpha", "api");
    expect(apiDenied?.allowed).toBe(false);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const token = harness.service.signTarget({
        indexer,
        url: `http://127.0.0.1:${server.port}/nzb/${attempt}`,
      });
      const result = await harness.service.handleGrab(token);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(await readBodyText(result.body)).toBe("NZB-DATA");
      }
    }
    expect(hits).toBe(3);
    expect(harness.registry.get("aggregator_indexer_quota_limit", ["alpha", "nzb"])).toBe(
      Number.POSITIVE_INFINITY,
    );
    expect(harness.registry.get("aggregator_indexer_quota_used", ["alpha", "nzb"])).toBe(3);
    expect(harness.registry.get("aggregator_indexer_quota_exhausted", ["alpha", "nzb"])).toBe(0);
    expect(harness.registry.get("aggregator_indexer_quota_exhausted", ["alpha", "api"])).toBe(1);
    expect(harness.registry.render()).toContain(
      'aggregator_indexer_quota_limit{indexer="alpha",unit="nzb"} +Inf',
    );
  } finally {
    await server.stop(true);
  }
});

test("in-band grab quota error on an unlimited nzb unit is honoured with configured unlimited warning", async () => {
  const nowMs = Date.parse("2026-06-15T10:00:00Z");
  let hits = 0;
  const server = Bun.serve({
    port: 0,
    fetch() {
      hits += 1;
      return new Response(
        '<?xml version="1.0" encoding="UTF-8"?>\n<error code="500" description="NZB download limit reached"/>',
        { status: 200, headers: { "Content-Type": "application/xml" } },
      );
    },
  });
  try {
    const nzbQuota = { limit: null, reset: "daily" as const, resetTime: "00:00", timezone: "UTC" };
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`, {
      quotas: { nzb: nzbQuota },
    });
    const config = makeConfig(indexer);
    const harness = createQuotaGrabHarness(
      config,
      indexer,
      [{ indexer: "alpha", unit: "nzb", quota: nzbQuota }],
      () => nowMs,
    );
    const token = harness.service.signTarget({
      indexer,
      url: `http://127.0.0.1:${server.port}/nzb/1`,
    });

    const first = await harness.service.handleGrab(token);
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.status).toBe(200);
      expect(first.errorXml).toContain('<error code="900"');
      expect(first.errorXml).toContain("Indexer quota exceeded (nzb)");
      expect(first.errorXml).toContain("2026-06-16T00:00:00+00:00");
    }
    expect(hits).toBe(1);
    expect(harness.registry.get("aggregator_indexer_quota_limit", ["alpha", "nzb"])).toBe(
      Number.POSITIVE_INFINITY,
    );
    expect(harness.registry.get("aggregator_indexer_quota_used", ["alpha", "nzb"])).toBe(1);
    expect(harness.registry.get("aggregator_indexer_quota_exhausted", ["alpha", "nzb"])).toBe(1);
    const logs = harness.rawLogs();
    expect(logs).toContain("upstream reported quota limit for unlimited unit");
    expect(logs).toContain('"configured":"unlimited"');
    expect(logs).toContain('"limit":"unlimited"');

    const second = await harness.service.handleGrab(token);
    expect(second.ok).toBe(false);
    expect(hits).toBe(1);
  } finally {
    await server.stop(true);
  }
});

test("provider reference token carries ref and no url, round-trips statelessly, and stays bounded", () => {
  const nowMs = 1_700_000_000_000;
  const indexer = makeIndexer("https://members.easynews.com", {
    name: "beta",
    provider: "easynews",
    apiKey: "",
    username: "easy-user-secret",
    password: "easy-pass-secret",
  });
  const config = makeConfig(indexer, {
    aggregator: {
      ...makeConfig(indexer).aggregator,
      grabLinkTtlHours: 2,
    },
  });
  const first = createHarness(config, { now: () => nowMs });
  const second = createHarness(config, { now: () => nowMs });
  const reference = "v1.fakehash.aGVsbG8.bWt2.c2ln";
  const token = first.service.signReference({ indexer, reference });

  expect(token.length).toBeLessThanOrEqual(2048);
  expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u);
  const [payloadPart] = token.split(".");
  const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;
  expect(Object.keys(payload).sort()).toEqual(["exp", "indexer", "ref"]);
  expect(payload).not.toHaveProperty("url");
  expect(payload.indexer).toBe("beta");
  expect(payload.ref).toBe(reference);
  expect(payload.exp).toBe(Math.floor(nowMs / 1000) + 2 * 3600);
  const serializedPayload = JSON.stringify(payload);
  expect(serializedPayload).not.toContain("easy-user-secret");
  expect(serializedPayload).not.toContain("easy-pass-secret");
  expect(token).not.toContain("easy-user-secret");
  expect(token).not.toContain("easy-pass-secret");

  const verified = second.service.verifyToken(token);
  expect(verified).not.toBeInstanceOf(GrabTokenError);
  if (!(verified instanceof GrabTokenError)) {
    expect(verified.kind).toBe("reference");
    if (verified.kind === "reference") {
      expect(verified.indexer.name).toBe("beta");
      expect(verified.reference).toBe(reference);
    }
  }
  expect(() => first.service.signReference({ indexer, reference: "x".repeat(3000) })).toThrow(
    GrabTokenError,
  );
});

test("provider reference token for disabled or unknown indexer is rejected without a provider call", async () => {
  const enabledIndexer = makeIndexer("https://members.easynews.com", {
    name: "beta",
    provider: "easynews",
    apiKey: "",
    username: "u",
    password: "p",
  });
  const disabledIndexer: ResolvedIndexer = { ...enabledIndexer, enabled: false };
  const calls: ProviderGrabRequest[] = [];
  const provider = fakeProvider(enabledIndexer, calls, {
    ok: true,
    status: 200,
    headers: {
      "Content-Type": "application/x-nzb",
      "Content-Disposition": 'attachment; filename="should-not-arrive.nzb"',
    },
    body: streamOfText("SHOULD-NOT-ARRIVE"),
  });
  const signer = createHarness(makeConfig(enabledIndexer));
  const token = signer.service.signReference({ indexer: enabledIndexer, reference: "v1.ref" });
  const verifier = createHarness(makeConfig(disabledIndexer), {
    providers: new Map([["beta", provider]]),
  });

  const disabledResult = await verifier.service.handleGrab(token);
  expect(disabledResult.ok).toBe(false);
  if (!disabledResult.ok) {
    expect(disabledResult.status).toBe(400);
    expect(disabledResult.errorXml).toContain('<error code="900"');
  }
  expect(calls).toHaveLength(0);

  const unknownToken = manualToken(GRAB_SECRET, {
    indexer: "unknown",
    ref: "v1.ref",
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const unknownResult = await verifier.service.handleGrab(unknownToken);
  expect(unknownResult.ok).toBe(false);
  if (!unknownResult.ok) {
    expect(unknownResult.status).toBe(400);
    expect(unknownResult.errorXml).toContain('<error code="900"');
  }
  expect(calls).toHaveLength(0);
});

test("provider grab dispatches the decoded reference to the resolved provider and streams its bytes", async () => {
  const indexer = makeIndexer("https://members.easynews.com", {
    name: "beta",
    provider: "easynews",
    apiKey: "",
    username: "u",
    password: "p",
  });
  const calls: ProviderGrabRequest[] = [];
  const provider = fakeProvider(indexer, calls, {
    ok: true,
    status: 200,
    headers: {
      "Content-Type": "application/x-nzb",
      "Content-Disposition": 'attachment; filename="provider.nzb"',
    },
    body: streamOfText("PROVIDER-NZB"),
  });
  const harness = createHarness(makeConfig(indexer), {
    providers: new Map([["beta", provider]]),
  });
  const token = harness.service.signReference({ indexer, reference: "v1.ref.payload" });

  const result = await harness.service.handleGrab(token);
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.status).toBe(200);
    expect(result.headers["Content-Type"]).toBe("application/x-nzb");
    expect(result.headers["Content-Disposition"]).toBe('attachment; filename="provider.nzb"');
    expect(await readBodyText(result.body)).toBe("PROVIDER-NZB");
  }
  expect(calls).toHaveLength(1);
  expect(calls[0].reference).toBe("v1.ref.payload");
  expect(calls[0].token).toBeUndefined();
});

test("grab dispatches URL targets to the resolved provider with the signed token", async () => {
  const indexer = makeIndexer("https://alpha.example");
  const calls: ProviderGrabRequest[] = [];
  const provider = fakeProvider(indexer, calls, {
    ok: true,
    status: 200,
    headers: {
      "Content-Type": "application/x-nzb",
      "Content-Disposition": 'attachment; filename="url.nzb"',
    },
    body: streamOfText("URL-NZB"),
  });
  const harness = createHarness(makeConfig(indexer), {
    providers: new Map([["alpha", provider]]),
  });
  const token = harness.service.signTarget({ indexer, url: "https://alpha.example/nzb/1" });

  const result = await harness.service.handleGrab(token);
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(await readBodyText(result.body)).toBe("URL-NZB");
  }
  expect(calls).toHaveLength(1);
  expect(calls[0].token).toBe(token);
});
