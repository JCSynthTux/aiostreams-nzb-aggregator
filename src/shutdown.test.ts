import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLIENT_KEY = "client-key";
const GRAB_SECRET = "grab-secret-that-is-at-least-32-characters-long";
const UPSTREAM_KEY = "upstream-secret-key";
const REPO_ROOT = join(import.meta.dir, "..");
const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>';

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

async function waitForStatus(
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
    await sleep(25);
  }
  throw new Error(`Timed out waiting for ${url} -> ${expectedStatus}: ${String(lastError)}`);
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
      // Ignore non-JSON noise.
    }
  }
  return lines;
}

function writeTempConfigSecrets(
  config: unknown,
  secrets: unknown,
): { dir: string; configPath: string; secretsPath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "nzb-shutdown-test-"));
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

function slowFeed(origin: string, path = "/nzb/1"): string {
  return `${XML_DECLARATION}<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><title>Upstream</title><item><title>Slow.Result</title><guid isPermaLink="false">slow-1</guid><enclosure url="${origin}${path}" length="10" type="application/x-nzb"/></item></channel></rss>`;
}

test("SIGTERM marks readiness 503 while draining, lets the in-flight search finish, and exits 0", async () => {
  let startedResolve: (() => void) | undefined;
  const upstreamStarted = new Promise<void>((resolve) => {
    startedResolve = resolve;
  });
  let releaseResolve: (() => void) | undefined;
  const releaseUpstream = new Promise<void>((resolve) => {
    releaseResolve = resolve;
  });
  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/api") {
        startedResolve?.();
        await releaseUpstream;
        return new Response(slowFeed(new URL(request.url).origin), {
          status: 200,
          headers: { "Content-Type": "application/xml" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const port = await getFreePort();
  const files = writeTempConfigSecrets(
    {
      server: { port, publicBaseUrl: `http://127.0.0.1:${port}` },
      aggregator: { searchTimeoutMs: 5000, maxResults: 500 },
      indexers: [{ name: "alpha", url: `http://127.0.0.1:${upstream.port}` }],
    },
    {
      auth: { apiKeys: [CLIENT_KEY] },
      grabSecret: GRAB_SECRET,
      indexers: [{ name: "alpha", apiKey: UPSTREAM_KEY }],
    },
  );
  const spawned = spawnEntrypoint({
    PORT: String(port),
    LOG_LEVEL: "info",
    CONFIG_PATH: files.configPath,
    SECRETS_PATH: files.secretsPath,
  });
  try {
    await (await waitForStatus(`http://127.0.0.1:${port}/healthz`, 200)).text();
    await (await waitForStatus(`http://127.0.0.1:${port}/readyz`, 200)).text();

    const searchPromise = fetch(`http://127.0.0.1:${port}/api?t=movie&q=slow&apikey=${CLIENT_KEY}`);
    await withTimeout(upstreamStarted, 5000, "upstream search start");

    spawned.proc.kill("SIGTERM");

    const drainingReady = await waitForStatus(`http://127.0.0.1:${port}/readyz`, 503, 3000);
    await drainingReady.text();
    expect(spawned.proc.exitCode).toBeNull();

    const denied = await fetch(`http://127.0.0.1:${port}/api?t=caps&apikey=${CLIENT_KEY}`);
    expect(denied.status).toBe(503);
    await denied.text();
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(health.status).toBe(200);
    await health.text();

    releaseResolve?.();
    const searchResponse = await withTimeout(searchPromise, 5000, "in-flight search response");
    expect(searchResponse.status).toBe(200);
    const searchBody = await searchResponse.text();
    expect(searchBody).toContain("<title>Slow.Result</title>");

    const exitCode = await withTimeout(spawned.proc.exited, 6000, "graceful shutdown exit");
    expect(exitCode).toBe(0);
    const [stdout, stderr] = await Promise.all([spawned.stdout, spawned.stderr]);
    const lines = parseJsonLines(stdout);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.some((line) => line.msg === "shutdown started")).toBe(true);
    expect(lines.some((line) => line.msg === "shutdown complete")).toBe(true);
    expect(stdout).not.toContain(CLIENT_KEY);
    expect(stdout).not.toContain(GRAB_SECRET);
    expect(stdout).not.toContain(UPSTREAM_KEY);
    expect(stderr).toBe("");
  } finally {
    releaseResolve?.();
    if (spawned.proc.exitCode === null) {
      spawned.proc.kill("SIGKILL");
      await spawned.proc.exited;
    }
    await upstream.stop(true);
    files.cleanup();
  }
});

test("SIGTERM lets an in-flight streaming grab finish and exits 0", async () => {
  const encoder = new TextEncoder();
  const chunks = Array.from({ length: 10 }, (_, index) => `NZB-CHUNK-${index}|`);
  const expectedBody = chunks.join("");
  let nzbStartedResolve: (() => void) | undefined;
  const nzbStarted = new Promise<void>((resolve) => {
    nzbStartedResolve = resolve;
  });
  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/api") {
        return new Response(slowFeed(url.origin, "/nzb/stream"), {
          status: 200,
          headers: { "Content-Type": "application/xml" },
        });
      }
      if (url.pathname === "/nzb/stream") {
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              nzbStartedResolve?.();
              for (let index = 0; index < chunks.length; index += 1) {
                if (index > 0) {
                  await sleep(100);
                }
                controller.enqueue(encoder.encode(chunks[index]));
              }
              controller.close();
            },
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/x-nzb",
              "Content-Disposition": 'attachment; filename="stream.nzb"',
            },
          },
        );
      }
      return new Response("not found", { status: 404 });
    },
  });
  const port = await getFreePort();
  const files = writeTempConfigSecrets(
    {
      server: { port, publicBaseUrl: `http://127.0.0.1:${port}` },
      aggregator: { searchTimeoutMs: 5000, maxResults: 500 },
      indexers: [{ name: "alpha", url: `http://127.0.0.1:${upstream.port}` }],
    },
    {
      auth: { apiKeys: [CLIENT_KEY] },
      grabSecret: GRAB_SECRET,
      indexers: [{ name: "alpha", apiKey: UPSTREAM_KEY }],
    },
  );
  const spawned = spawnEntrypoint({
    PORT: String(port),
    LOG_LEVEL: "info",
    CONFIG_PATH: files.configPath,
    SECRETS_PATH: files.secretsPath,
  });
  try {
    await (await waitForStatus(`http://127.0.0.1:${port}/healthz`, 200)).text();
    await (await waitForStatus(`http://127.0.0.1:${port}/readyz`, 200)).text();

    const searchResponse = await fetch(
      `http://127.0.0.1:${port}/api?t=search&q=slow&apikey=${CLIENT_KEY}`,
    );
    expect(searchResponse.status).toBe(200);
    const searchBody = await searchResponse.text();
    const match = /<enclosure url="([^"]+)"/u.exec(searchBody);
    expect(match).not.toBeNull();
    const enclosureUrl = (match?.[1] ?? "").replace(/&amp;/gu, "&");

    const grabResponsePromise = fetch(enclosureUrl);
    await withTimeout(nzbStarted, 5000, "grab stream start");
    const grabResponse = await withTimeout(grabResponsePromise, 5000, "grab response headers");
    expect(grabResponse.status).toBe(200);
    const grabBody = grabResponse.body;
    if (grabBody === null) {
      throw new Error("Grab response had no body");
    }
    const reader = grabBody.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);

    spawned.proc.kill("SIGTERM");

    const decoder = new TextDecoder();
    let received = first.value ? decoder.decode(first.value, { stream: true }) : "";
    while (true) {
      const next = await withTimeout(reader.read(), 5000, "next grab chunk");
      if (next.done) {
        break;
      }
      received += decoder.decode(next.value, { stream: true });
    }
    received += decoder.decode();
    expect(received).toBe(expectedBody);

    const exitCode = await withTimeout(spawned.proc.exited, 8000, "streaming shutdown exit");
    expect(exitCode).toBe(0);
    const [stdout, stderr] = await Promise.all([spawned.stdout, spawned.stderr]);
    const lines = parseJsonLines(stdout);
    expect(lines.some((line) => line.msg === "shutdown complete")).toBe(true);
    expect(stderr).toBe("");
  } finally {
    if (spawned.proc.exitCode === null) {
      spawned.proc.kill("SIGKILL");
      await spawned.proc.exited;
    }
    await upstream.stop(true);
    files.cleanup();
  }
});

test("invalid PORT exits non-zero without listening", async () => {
  const configPort = await getFreePort();
  const files = writeTempConfigSecrets(
    {
      server: { port: configPort },
      indexers: [{ name: "alpha", url: "https://alpha.example" }],
    },
    {
      auth: { apiKeys: [CLIENT_KEY] },
      grabSecret: GRAB_SECRET,
      indexers: [{ name: "alpha", apiKey: UPSTREAM_KEY }],
    },
  );
  try {
    const spawned = spawnEntrypoint({
      PORT: "not-a-port",
      CONFIG_PATH: files.configPath,
      SECRETS_PATH: files.secretsPath,
    });
    const exitCode = await withTimeout(spawned.proc.exited, 5000, "invalid PORT exit");
    expect(exitCode).not.toBe(0);
    const [stdout, stderr] = await Promise.all([spawned.stdout, spawned.stderr]);
    const lines = parseJsonLines(stdout);
    expect(lines.some((line) => String(line.error).includes("PORT"))).toBe(true);
    expect(stdout).not.toContain("server listening");
    expect(stdout).not.toContain(GRAB_SECRET);
    expect(stderr).not.toContain(GRAB_SECRET);
    expect(await portAcceptsHttp(configPort)).toBe(false);
  } finally {
    files.cleanup();
  }
});
