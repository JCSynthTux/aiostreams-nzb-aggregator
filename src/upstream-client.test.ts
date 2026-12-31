import { expect, test } from "bun:test";
import type { ResolvedIndexer } from "./config";
import { createLogger, type WritableSink } from "./logger";
import { createAggregatorMetrics, createRegistry, type MetricsRegistry } from "./metrics";
import {
  createUpstreamClient,
  followRedirectsSafe,
  injectApiKey,
  RedirectError,
  sameOrigin,
  type UpstreamClient,
  UpstreamError,
} from "./upstream-client";

const UPSTREAM_KEY = "upstream-secret-key";

interface TestDeps {
  client: UpstreamClient;
  registry: MetricsRegistry;
  rawLogs: () => string;
}

function makeDeps(): TestDeps {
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
  const client = createUpstreamClient({ metrics, logger });
  return { client, registry, rawLogs: () => buffer };
}

function makeIndexer(url: string, overrides: Partial<ResolvedIndexer> = {}): ResolvedIndexer {
  return {
    name: "alpha",
    url,
    apiPath: "/api",
    enabled: true,
    timeoutMs: 2000,
    userAgent: "UpstreamAgent/1.0",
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

async function readText(body: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!body) {
    return "";
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return text;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withProxyEnv<T>(run: () => Promise<T>): Promise<T> {
  const oldNoProxy = process.env.NO_PROXY;
  const oldLower = process.env.no_proxy;
  process.env.NO_PROXY = "";
  process.env.no_proxy = "";
  return run().finally(() => {
    if (oldNoProxy === undefined) {
      delete process.env.NO_PROXY;
    } else {
      process.env.NO_PROXY = oldNoProxy;
    }
    if (oldLower === undefined) {
      delete process.env.no_proxy;
    } else {
      process.env.no_proxy = oldLower;
    }
  });
}

test("injectApiKey sets URL-encoded apikey without mutating input", () => {
  const original = new URL("https://alpha.example/api?q=test&apikey=caller-key");
  const injected = injectApiKey(original, "k+1&2");
  expect(original.searchParams.get("apikey")).toBe("caller-key");
  expect(injected.searchParams.get("apikey")).toBe("k+1&2");
  expect(injected.toString()).toContain("apikey=k%2B1%262");
  expect(injected.searchParams.get("q")).toBe("test");
});

test("sameOrigin compares scheme, host, and effective port", () => {
  expect(sameOrigin(new URL("https://alpha.example/a"), new URL("https://alpha.example/b"))).toBe(
    true,
  );
  expect(
    sameOrigin(new URL("https://alpha.example:443/a"), new URL("https://alpha.example/b")),
  ).toBe(true);
  expect(sameOrigin(new URL("http://alpha.example:80"), new URL("http://alpha.example"))).toBe(
    true,
  );
  expect(sameOrigin(new URL("https://alpha.example"), new URL("http://alpha.example"))).toBe(false);
  expect(sameOrigin(new URL("https://alpha.example:8443"), new URL("https://alpha.example"))).toBe(
    false,
  );
  expect(sameOrigin(new URL("https://alpha.example"), new URL("https://ALPHA.example"))).toBe(true);
  expect(sameOrigin(new URL("https://alpha.example"), new URL("https://beta.example"))).toBe(false);
});

test("fetchIndexer sends configured User-Agent, injects indexer key, and records success metrics", async () => {
  const received: Array<{ url: string; headers: Headers }> = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      received.push({ url: req.url, headers: req.headers });
      return new Response("CHANNEL-BODY", { status: 200 });
    },
  });
  try {
    const deps = makeDeps();
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`);
    const url = new URL(`http://127.0.0.1:${server.port}/api?q=test&apikey=caller-key&extended=1`);
    const response = await deps.client.fetchIndexer(indexer, url, { timeoutMs: 2000 });
    expect(response.ok).toBe(true);
    expect(response.status).toBe(200);
    expect(response.headers).toBeInstanceOf(Headers);
    expect(await readText(response.body)).toBe("CHANNEL-BODY");

    expect(received).toHaveLength(1);
    const parsed = new URL(received[0].url);
    expect(parsed.pathname).toBe("/api");
    expect(parsed.searchParams.get("q")).toBe("test");
    expect(parsed.searchParams.get("apikey")).toBe(UPSTREAM_KEY);
    expect(received[0].headers.get("user-agent")).toBe("UpstreamAgent/1.0");
    expect(received[0].headers.get("accept")).toContain("rss");
    expect(deps.rawLogs()).not.toContain("caller-key");
    expect(deps.rawLogs()).not.toContain(UPSTREAM_KEY);

    expect(deps.registry.get("aggregator_indexer_requests_total", ["alpha", "success"])).toBe(1);
    expect(deps.registry.get("aggregator_indexer_request_duration_seconds", ["alpha"])).toBe(1);
    expect(deps.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
    expect(
      deps.registry.get("aggregator_indexer_errors_total", ["alpha", "http_status"]),
    ).toBeUndefined();
  } finally {
    server.stop(true);
  }
});

test("per-indexer User-Agent is not replaced by any inbound header", async () => {
  const seen: { userAgent: string | null; headers: string[] } = {
    userAgent: null,
    headers: [],
  };
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      seen.userAgent = req.headers.get("user-agent");
      seen.headers = Array.from(req.headers.keys());
      return new Response("ok");
    },
  });
  try {
    const deps = makeDeps();
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`, {
      userAgent: "IndexerAgent/9.9",
    });
    const response = await deps.client.fetchIndexer(
      indexer,
      new URL(`http://127.0.0.1:${server.port}/api`),
      { timeoutMs: 2000 },
    );
    await readText(response.body);
    expect(seen.userAgent).toBe("IndexerAgent/9.9");
    expect(seen.headers).not.toContain("x-api-key");
  } finally {
    server.stop(true);
  }
});

test("active gauge reflects in-flight requests and returns to zero after completion", async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const server = Bun.serve({
    port: 0,
    async fetch() {
      await gate;
      return new Response("done");
    },
  });
  try {
    const deps = makeDeps();
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`);
    const promise = deps.client.fetchIndexer(
      indexer,
      new URL(`http://127.0.0.1:${server.port}/api`),
      { timeoutMs: 2000 },
    );
    await sleep(20);
    expect(deps.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(1);
    release?.();
    const response = await promise;
    // Still in flight until the body is consumed.
    expect(deps.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(1);
    expect(await readText(response.body)).toBe("done");
    expect(deps.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
  } finally {
    server.stop(true);
  }
});

test("active gauge reads at least 1 during a 300ms delayed upstream request", async () => {
  const server = Bun.serve({
    port: 0,
    async fetch() {
      await sleep(300);
      return new Response("SLOW-BODY");
    },
  });
  try {
    const deps = makeDeps();
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`, { timeoutMs: 2000 });
    const pending = deps.client.fetchIndexer(
      indexer,
      new URL(`http://127.0.0.1:${server.port}/api`),
      { timeoutMs: 2000 },
    );
    await sleep(100);
    const inFlight = deps.registry.get("aggregator_active_upstream_requests", ["alpha"]);
    expect(inFlight).toBeGreaterThanOrEqual(1);
    const response = await pending;
    expect(await readText(response.body)).toBe("SLOW-BODY");
    expect(deps.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
  } finally {
    server.stop(true);
  }
});

test("headers timeout throws UpstreamError timeout and records timeout metrics", async () => {
  const server = Bun.serve({
    port: 0,
    fetch() {
      return new Promise<Response>(() => {});
    },
  });
  try {
    const deps = makeDeps();
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`, { timeoutMs: 80 });
    const started = Date.now();
    let caught: unknown;
    try {
      await deps.client.fetchIndexer(
        indexer,
        new URL(`http://127.0.0.1:${server.port}/api?apikey=${UPSTREAM_KEY}`),
        { timeoutMs: 80 },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(UpstreamError);
    const error = caught as UpstreamError;
    expect(error.reason).toBe("timeout");
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
    expect(error.message).not.toContain("127.0.0.1");
    expect(error.message).not.toContain(UPSTREAM_KEY);

    expect(deps.registry.get("aggregator_indexer_requests_total", ["alpha", "timeout"])).toBe(1);
    expect(deps.registry.get("aggregator_indexer_errors_total", ["alpha", "timeout"])).toBe(1);
    expect(deps.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
    expect(deps.rawLogs()).toContain('"indexer":"alpha"');
    expect(deps.rawLogs()).toContain('"reason":"timeout"');
    expect(deps.rawLogs()).not.toContain("127.0.0.1");
    expect(deps.rawLogs()).not.toContain(UPSTREAM_KEY);
  } finally {
    server.stop(true);
  }
});

test("timeout stays armed while reading a stalled response body", async () => {
  const encoder = new TextEncoder();
  const server = Bun.serve({
    port: 0,
    fetch() {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("PARTIAL"));
        },
      });
      return new Response(stream, { status: 200 });
    },
  });
  try {
    const deps = makeDeps();
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`, { timeoutMs: 90 });
    const response = await deps.client.fetchIndexer(
      indexer,
      new URL(`http://127.0.0.1:${server.port}/api`),
      { timeoutMs: 90 },
    );
    expect(response.ok).toBe(true);
    const started = Date.now();
    let caught: unknown;
    try {
      await readText(response.body);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(UpstreamError);
    expect((caught as UpstreamError).reason).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(1000);

    expect(deps.registry.get("aggregator_indexer_requests_total", ["alpha", "timeout"])).toBe(1);
    expect(deps.registry.get("aggregator_indexer_errors_total", ["alpha", "timeout"])).toBe(1);
    expect(deps.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
    expect(deps.rawLogs()).not.toContain(UPSTREAM_KEY);
  } finally {
    server.stop(true);
  }
});

test("client signal abort propagates during headers and body read", async () => {
  const server = Bun.serve({
    port: 0,
    fetch() {
      return new Promise<Response>(() => {});
    },
  });
  const streamServer = Bun.serve({
    port: 0,
    fetch() {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("START"));
        },
      });
      return new Response(stream, { status: 200 });
    },
  });
  try {
    const deps = makeDeps();
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`, { timeoutMs: 5000 });
    const controller = new AbortController();
    const pending = deps.client.fetchIndexer(
      indexer,
      new URL(`http://127.0.0.1:${server.port}/api`),
      { timeoutMs: 5000, signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 30);
    let caught: unknown;
    try {
      await pending;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(UpstreamError);
    expect((caught as UpstreamError).reason).toBe("network");
    expect(deps.registry.get("aggregator_indexer_requests_total", ["alpha", "error"])).toBe(1);
    expect(
      deps.registry.get("aggregator_indexer_errors_total", ["alpha", "network"]),
    ).toBeUndefined();
    expect(deps.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);

    const secondController = new AbortController();
    const streamResponse = await deps.client.fetchIndexer(
      indexer,
      new URL(`http://127.0.0.1:${streamServer.port}/api`),
      { timeoutMs: 5000, signal: secondController.signal },
    );
    const reader = streamResponse.body?.getReader();
    const first = await reader?.read();
    expect(new TextDecoder().decode(first?.value)).toBe("START");
    secondController.abort();
    let bodyCaught: unknown;
    try {
      while (true) {
        const chunk = await reader?.read();
        if (chunk?.done) {
          break;
        }
      }
    } catch (error) {
      bodyCaught = error;
    }
    expect(bodyCaught).toBeInstanceOf(UpstreamError);
    expect((bodyCaught as UpstreamError).reason).toBe("network");
    expect(deps.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
    expect(deps.registry.get("aggregator_indexer_requests_total", ["alpha", "error"])).toBe(2);
    expect(
      deps.registry.get("aggregator_indexer_errors_total", ["alpha", "network"]),
    ).toBeUndefined();
  } finally {
    server.stop(true);
    streamServer.stop(true);
  }
});

test("already aborted client signal rejects without leaking a request", async () => {
  let requests = 0;
  const server = Bun.serve({
    port: 0,
    fetch() {
      requests += 1;
      return new Response("should not happen");
    },
  });
  try {
    const deps = makeDeps();
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`);
    const controller = new AbortController();
    controller.abort();
    await expect(
      deps.client.fetchIndexer(indexer, new URL(`http://127.0.0.1:${server.port}/api`), {
        timeoutMs: 2000,
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(UpstreamError);
    await sleep(20);
    expect(requests).toBe(0);
    expect(deps.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
  } finally {
    server.stop(true);
  }
});

test("non-2xx response throws http_status without leaking URL, key, or body", async () => {
  const server = Bun.serve({
    port: 0,
    fetch() {
      return new Response("<html>upstream secret failure</html>", { status: 503 });
    },
  });
  try {
    const deps = makeDeps();
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`);
    let caught: unknown;
    try {
      await deps.client.fetchIndexer(
        indexer,
        new URL(`http://127.0.0.1:${server.port}/api?apikey=${UPSTREAM_KEY}`),
        { timeoutMs: 2000 },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(UpstreamError);
    const error = caught as UpstreamError;
    expect(error.reason).toBe("http_status");
    expect(error.status).toBe(503);
    expect(error.message).not.toContain("127.0.0.1");
    expect(error.message).not.toContain(UPSTREAM_KEY);
    expect(error.message).not.toContain("upstream secret failure");

    expect(deps.registry.get("aggregator_indexer_requests_total", ["alpha", "error"])).toBe(1);
    expect(deps.registry.get("aggregator_indexer_errors_total", ["alpha", "http_status"])).toBe(1);
    expect(deps.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
    expect(deps.rawLogs()).toContain('"indexer":"alpha"');
    expect(deps.rawLogs()).toContain('"reason":"http_status"');
    expect(deps.rawLogs()).not.toContain("127.0.0.1");
    expect(deps.rawLogs()).not.toContain(UPSTREAM_KEY);
  } finally {
    server.stop(true);
  }
});

test("network failure throws network reason and records metrics", async () => {
  const tempServer = Bun.serve({ port: 0, fetch: () => new Response("x") });
  const deadPort = tempServer.port;
  tempServer.stop(true);
  const deps = makeDeps();
  const indexer = makeIndexer(`http://127.0.0.1:${deadPort}`, { timeoutMs: 1000 });
  let caught: unknown;
  try {
    await deps.client.fetchIndexer(
      indexer,
      new URL(`http://127.0.0.1:${deadPort}/api?apikey=${UPSTREAM_KEY}`),
      { timeoutMs: 1000 },
    );
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(UpstreamError);
  const error = caught as UpstreamError;
  expect(error.reason).toBe("network");
  expect(error.message).not.toContain("127.0.0.1");
  expect(error.message).not.toContain(UPSTREAM_KEY);
  expect(deps.registry.get("aggregator_indexer_requests_total", ["alpha", "error"])).toBe(1);
  expect(deps.registry.get("aggregator_indexer_errors_total", ["alpha", "network"])).toBe(1);
  expect(deps.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
  expect(deps.rawLogs()).not.toContain("127.0.0.1");
  expect(deps.rawLogs()).not.toContain(UPSTREAM_KEY);
});

test("proxy option is applied with credentials supported and never logged", async () => {
  await withProxyEnv(async () => {
    const proxyRequests: Array<{ url: string; proxyAuth: string | null; ua: string | null }> = [];
    let targetRequests = 0;
    const proxy = Bun.serve({
      port: 0,
      fetch(req) {
        proxyRequests.push({
          url: req.url,
          proxyAuth: req.headers.get("proxy-authorization"),
          ua: req.headers.get("user-agent"),
        });
        return new Response("VIA-PROXY", { status: 200 });
      },
    });
    const target = Bun.serve({
      port: 0,
      fetch() {
        targetRequests += 1;
        return new Response("DIRECT");
      },
    });
    const proxyUrl = `http://proxy-user:proxy-pass@127.0.0.1:${proxy.port}`;
    try {
      const deps = makeDeps();
      const indexer = makeIndexer(`http://127.0.0.1:${target.port}`, { proxyUrl });
      const response = await deps.client.fetchIndexer(
        indexer,
        new URL(`http://127.0.0.1:${target.port}/api?x=1`),
        { timeoutMs: 2000 },
      );
      expect(await readText(response.body)).toBe("VIA-PROXY");
      expect(targetRequests).toBe(0);
      expect(proxyRequests).toHaveLength(1);
      expect(new URL(proxyRequests[0].url).pathname).toBe("/api");
      expect(new URL(proxyRequests[0].url).searchParams.get("apikey")).toBe(UPSTREAM_KEY);
      expect(proxyRequests[0].ua).toBe("UpstreamAgent/1.0");
      expect(proxyRequests[0].proxyAuth).toStartWith("Basic ");
      expect(deps.rawLogs()).not.toContain(proxyUrl);
      expect(deps.rawLogs()).not.toContain("proxy-pass");
      expect(deps.rawLogs()).not.toContain("proxy-user");
    } finally {
      proxy.stop(true);
      target.stop(true);
    }
  });
});

test("proxy failure message and logs omit proxy URL and credentials", async () => {
  await withProxyEnv(async () => {
    const proxy = Bun.serve({
      port: 0,
      fetch() {
        return new Response("proxy error body", { status: 502 });
      },
    });
    const proxyUrl = `http://puser:ppass@127.0.0.1:${proxy.port}`;
    try {
      const deps = makeDeps();
      const indexer = makeIndexer("http://127.0.0.1:1", { proxyUrl });
      let caught: unknown;
      try {
        await deps.client.fetchIndexer(indexer, new URL("http://127.0.0.1:1/api"), {
          timeoutMs: 2000,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(UpstreamError);
      const error = caught as UpstreamError;
      expect(error.reason).toBe("http_status");
      expect(error.message).not.toContain("puser");
      expect(error.message).not.toContain("ppass");
      expect(error.message).not.toContain("127.0.0.1");
      expect(deps.rawLogs()).not.toContain("puser");
      expect(deps.rawLogs()).not.toContain("ppass");
      expect(deps.rawLogs()).not.toContain(proxyUrl);
    } finally {
      proxy.stop(true);
    }
  });
});

test("fetchIndexer manual redirect returns 3xx response and records request completion on cancel", async () => {
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === "/start") {
        return new Response(null, { status: 302, headers: { Location: "/final" } });
      }
      return new Response("FINAL", { status: 200 });
    },
  });
  try {
    const deps = makeDeps();
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`);
    const response = await deps.client.fetchIndexer(
      indexer,
      new URL(`http://127.0.0.1:${server.port}/start`),
      { timeoutMs: 2000, redirect: "manual" },
    );
    expect(response.status).toBe(302);
    expect(response.ok).toBe(false);
    expect(response.headers.get("location")).toBe("/final");
    await response.body?.cancel();
    expect(deps.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
  } finally {
    server.stop(true);
  }
});

test("followRedirectsSafe follows same-origin redirects and re-injects apikey per hop", async () => {
  const requests: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      requests.push(req.url);
      const url = new URL(req.url);
      if (url.pathname === "/start") {
        return new Response(null, { status: 302, headers: { Location: "/nested/final" } });
      }
      return new Response("REDIRECTED-NZB", { status: 200 });
    },
  });
  try {
    const deps = makeDeps();
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`);
    const start = new URL(`http://127.0.0.1:${server.port}/start?i=1`);
    const result = await followRedirectsSafe(start, indexer, {
      max: 3,
      fetchIndexer: deps.client.fetchIndexer,
    });
    expect(result.url.pathname).toBe("/nested/final");
    expect(await readText(result.response.body)).toBe("REDIRECTED-NZB");
    expect(requests).toHaveLength(2);
    expect(new URL(requests[0]).searchParams.get("apikey")).toBe(UPSTREAM_KEY);
    expect(new URL(requests[1]).searchParams.get("apikey")).toBe(UPSTREAM_KEY);
    expect(new URL(requests[0]).searchParams.get("i")).toBe("1");
    expect(deps.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
    expect(deps.registry.get("aggregator_indexer_requests_total", ["alpha", "success"])).toBe(1);
    expect(deps.registry.get("aggregator_indexer_requests_total", ["alpha", "error"])).toBe(1);
  } finally {
    server.stop(true);
  }
});

test("followRedirectsSafe rejects cross-origin redirects without contacting the foreign host", async () => {
  let foreignRequests = 0;
  const foreign = Bun.serve({
    port: 0,
    fetch() {
      foreignRequests += 1;
      return new Response("EVIL-NZB", { status: 200 });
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
    const deps = makeDeps();
    const indexer = makeIndexer(`http://127.0.0.1:${alpha.port}`);
    let caught: unknown;
    try {
      await followRedirectsSafe(new URL(`http://127.0.0.1:${alpha.port}/nzb`), indexer, {
        max: 3,
        fetchIndexer: deps.client.fetchIndexer,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RedirectError);
    expect((caught as RedirectError).reason).toBe("invalid_response");
    expect(foreignRequests).toBe(0);
    expect(deps.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
    expect(deps.registry.get("aggregator_indexer_requests_total", ["alpha", "error"])).toBe(1);
    expect(
      deps.registry.get("aggregator_indexer_requests_total", ["alpha", "success"]),
    ).toBeUndefined();
  } finally {
    alpha.stop(true);
    foreign.stop(true);
  }
});

test("followRedirectsSafe rejects non-http redirect schemes and exceeding max redirects", async () => {
  let requests = 0;
  let mode: "ftp" | "loop" = "ftp";
  const server = Bun.serve({
    port: 0,
    fetch() {
      requests += 1;
      if (mode === "ftp") {
        return new Response(null, { status: 302, headers: { Location: "ftp://alpha/file" } });
      }
      return new Response(null, { status: 302, headers: { Location: "/loop" } });
    },
  });
  try {
    const deps = makeDeps();
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`);
    await expect(
      followRedirectsSafe(new URL(`http://127.0.0.1:${server.port}/loop`), indexer, {
        max: 3,
        fetchIndexer: deps.client.fetchIndexer,
      }),
    ).rejects.toBeInstanceOf(RedirectError);
    expect(requests).toBe(1);

    mode = "loop";
    requests = 0;
    await expect(
      followRedirectsSafe(new URL(`http://127.0.0.1:${server.port}/loop`), indexer, {
        max: 2,
        fetchIndexer: deps.client.fetchIndexer,
      }),
    ).rejects.toBeInstanceOf(RedirectError);
    expect(requests).toBe(3);
    expect(deps.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
  } finally {
    server.stop(true);
  }
});

test("followRedirectsSafe propagates upstream failures", async () => {
  const server = Bun.serve({
    port: 0,
    fetch() {
      return new Response("fail body", { status: 503 });
    },
  });
  try {
    const deps = makeDeps();
    const indexer = makeIndexer(`http://127.0.0.1:${server.port}`);
    let caught: unknown;
    try {
      await deps.client.followRedirectsSafe(
        new URL(`http://127.0.0.1:${server.port}/nzb`),
        indexer,
        { max: 3 },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(UpstreamError);
    expect((caught as UpstreamError).reason).toBe("http_status");
    expect(deps.registry.get("aggregator_indexer_errors_total", ["alpha", "http_status"])).toBe(1);
    expect(deps.registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
  } finally {
    server.stop(true);
  }
});
