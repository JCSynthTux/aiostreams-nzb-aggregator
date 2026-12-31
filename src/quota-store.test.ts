import { afterAll, beforeAll, expect, test } from "bun:test";
import { createLogger, type WritableSink } from "./logger";
import {
  createMemoryQuotaStore,
  createRedisQuotaStore,
  type QuotaStore,
  type QuotaStoreTarget,
  quotaKey,
} from "./quota-store";
import { dailyWindow, UNLIMITED_LIMIT } from "./quota-window";

function captureLogger(): {
  logger: ReturnType<typeof createLogger>;
  logs: () => string;
} {
  let buffer = "";
  const sink: WritableSink = {
    write(chunk: string) {
      buffer += chunk;
      return true;
    },
  };
  return { logger: createLogger("debug", sink), logs: () => buffer };
}

const TARGET: QuotaStoreTarget = {
  indexer: "alpha",
  unit: "api",
  limit: 2,
  resetTime: "00:00",
  timezone: "UTC",
};

test("memory store reserves up to the limit then denies without exceeding it", async () => {
  const now = Date.parse("2026-06-15T10:00:00Z");
  const store = createMemoryQuotaStore({ now: () => now });
  const window = {
    unit: "api" as const,
    limit: 2,
    ...dailyWindow(Math.floor(now / 1000), "00:00", "UTC"),
  };

  expect(await store.reserve("alpha", window)).toEqual({ ok: true, used: 1, storeUp: true });
  expect(await store.reserve("alpha", window)).toEqual({ ok: true, used: 2, storeUp: true });
  expect(await store.reserve("alpha", window)).toEqual({ ok: false, used: 2, storeUp: true });
  expect(await store.reserve("alpha", window)).toEqual({ ok: false, used: 2, storeUp: true });

  expect(store.up).toBe(true);
  const status = await store.getStatus("alpha", "api");
  expect(status).toMatchObject({ limit: 2, used: 2, exhausted: true, unit: "api" });
  expect(await store.getStatus("alpha", "nzb")).toBeUndefined();
});

test("memory store markExhausted sets used to the limit and expires with the window", async () => {
  let now = Date.parse("2026-06-15T10:00:00Z");
  const store = createMemoryQuotaStore({ now: () => now });
  const window = {
    unit: "nzb" as const,
    limit: 5,
    ...dailyWindow(Math.floor(now / 1000), "00:00", "UTC"),
  };

  expect(await store.reserve("alpha", window)).toEqual({ ok: true, used: 1, storeUp: true });
  await store.markExhausted("alpha", window);
  expect(await store.getStatus("alpha", "nzb")).toMatchObject({
    limit: 5,
    used: 5,
    exhausted: true,
  });
  expect(await store.reserve("alpha", window)).toEqual({ ok: false, used: 5, storeUp: true });

  // Advance past resetsAt: the old window expires and a new reservation starts at 1.
  now = (window.resetsAt + 60) * 1000;
  expect(await store.getStatus("alpha", "nzb")).toBeUndefined();
  const nextWindow = {
    unit: "nzb" as const,
    limit: 5,
    ...dailyWindow(Math.floor(now / 1000), "00:00", "UTC"),
  };
  expect(nextWindow.windowStart).toBeGreaterThan(window.windowStart);
  expect(await store.reserve("alpha", nextWindow)).toEqual({ ok: true, used: 1, storeUp: true });
});

test("redis store fails open quickly on an unreachable port and logs one transition warning", async () => {
  const { logger, logs } = captureLogger();
  const errors: string[] = [];
  const upChanges: boolean[] = [];
  const store = createRedisQuotaStore("redis://127.0.0.1:1/0", {
    logger,
    timeoutMs: 500,
    targets: [TARGET],
    onError: (op) => errors.push(op),
    onUpChange: (up) => upChanges.push(up),
  });
  const nowSec = Math.floor(Date.now() / 1000);
  const window = {
    unit: "api" as const,
    limit: 2,
    ...dailyWindow(nowSec, "00:00", "UTC"),
  };

  const started = performance.now();
  const first = await store.reserve("alpha", window);
  const elapsed = performance.now() - started;
  expect(first).toEqual({ ok: true, storeUp: false });
  expect(elapsed).toBeLessThan(900);
  expect(store.up).toBe(false);
  expect(errors).toEqual(["reserve"]);
  expect(upChanges).toEqual([false]);
  expect(logs()).toContain("quota store unavailable; failing open");
  expect(logs()).not.toContain("redis://127.0.0.1:1");

  const second = await store.reserve("alpha", window);
  expect(second).toEqual({ ok: true, storeUp: false });
  expect(errors).toEqual(["reserve", "reserve"]);
  expect(upChanges).toEqual([false]);
  expect(logs().match(/quota store unavailable; failing open/g)?.length).toBe(1);

  const refresh = await store.refresh();
  expect(refresh).toBeUndefined();
  expect(errors).toEqual(["reserve", "reserve", "refresh"]);
  await store.close();
});

const REDIS_URL = process.env.REDIS_TEST_URL;
const REDIS_BIN = Bun.which("redis-server");
const CAN_RUN_REDIS = REDIS_URL !== undefined || REDIS_BIN !== null;

let redisUrl = REDIS_URL ?? "";
let spawned: ReturnType<typeof Bun.spawn> | undefined;

async function waitForPort(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const client = new Bun.RedisClient(url, {
        autoReconnect: false,
        connectionTimeout: 200,
        enableOfflineQueue: false,
        enableAutoPipelining: false,
      });
      await client.connect();
      await client.send("PING", []);
      client.close();
      return;
    } catch (error) {
      lastError = error;
      await Bun.sleep(50);
    }
  }
  throw new Error(`redis did not start: ${String(lastError)}`);
}

beforeAll(async () => {
  if (!CAN_RUN_REDIS || REDIS_URL !== undefined) {
    return;
  }
  const port = 20000 + Math.floor(Math.random() * 20000);
  spawned = Bun.spawn(
    [
      REDIS_BIN as string,
      "--port",
      String(port),
      "--bind",
      "127.0.0.1",
      "--save",
      "",
      "--appendonly",
      "no",
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  redisUrl = `redis://127.0.0.1:${port}/0`;
  await waitForPort(redisUrl, 5000);
});

afterAll(async () => {
  if (spawned) {
    spawned.kill();
    await spawned.exited;
  }
});

function uniqueIndexer(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;
}

test.skipIf(!CAN_RUN_REDIS)(
  "redis store reserves atomically under concurrent load and sets the key TTL",
  async () => {
    const { logger } = captureLogger();
    const indexer = uniqueIndexer("atomic");
    const nowMs = Date.parse("2026-06-15T10:00:00Z");
    const limit = 5;
    const store = createRedisQuotaStore(redisUrl, {
      logger,
      timeoutMs: 500,
      now: () => nowMs,
      targets: [{ ...TARGET, indexer, limit }],
    });
    const window = {
      unit: "api" as const,
      limit,
      ...dailyWindow(Math.floor(nowMs / 1000), "00:00", "UTC"),
    };

    const results = await Promise.all(
      Array.from({ length: 20 }, () => store.reserve(indexer, window)),
    );
    const allowed = results.filter((result) => result.storeUp && result.ok);
    const denied = results.filter((result) => result.storeUp && !result.ok);
    expect(allowed).toHaveLength(limit);
    expect(denied).toHaveLength(15);
    for (const result of results) {
      expect(result.storeUp).toBe(true);
      if (result.storeUp) {
        expect(result.used).toBeLessThanOrEqual(limit);
      }
    }
    const status = await store.getStatus(indexer, "api");
    expect(status).toMatchObject({ used: limit, exhausted: true, limit });

    const raw = new Bun.RedisClient(redisUrl, {
      autoReconnect: false,
      connectionTimeout: 500,
      enableOfflineQueue: false,
      enableAutoPipelining: false,
    });
    await raw.connect();
    const key = quotaKey(indexer, "api", window.windowStart);
    const value = await raw.send("GET", [key]);
    const ttl = await raw.send("TTL", [key]);
    raw.close();
    expect(Number(value)).toBe(limit);
    const expectedTtl = window.resetsAt - Math.floor(nowMs / 1000) + 3600;
    expect(Number(ttl)).toBeGreaterThan(0);
    expect(Number(ttl)).toBeLessThanOrEqual(expectedTtl);
    expect(Number(ttl)).toBeGreaterThan(expectedTtl - 60);
    await store.close();
  },
);

test.skipIf(!CAN_RUN_REDIS)(
  "redis store markExhausted persists the limit and refresh mirrors status",
  async () => {
    const { logger } = captureLogger();
    const indexer = uniqueIndexer("mark");
    const nowMs = Date.parse("2026-06-15T10:00:00Z");
    const target: QuotaStoreTarget = { ...TARGET, indexer, limit: 7, unit: "nzb" };
    const store = createRedisQuotaStore(redisUrl, {
      logger,
      timeoutMs: 500,
      now: () => nowMs,
      targets: [target],
    });
    const window = {
      unit: "nzb" as const,
      limit: 7,
      ...dailyWindow(Math.floor(nowMs / 1000), "00:00", "UTC"),
    };
    expect(await store.reserve(indexer, window)).toEqual({ ok: true, used: 1, storeUp: true });
    await store.markExhausted(indexer, window);
    expect(await store.getStatus(indexer, "nzb")).toMatchObject({
      used: 7,
      exhausted: true,
      limit: 7,
    });

    const fresh = createRedisQuotaStore(redisUrl, {
      logger,
      timeoutMs: 500,
      now: () => nowMs,
      targets: [target],
    });
    expect(await fresh.getStatus(indexer, "nzb")).toBeUndefined();
    await fresh.refresh();
    expect(await fresh.getStatus(indexer, "nzb")).toMatchObject({
      used: 7,
      exhausted: true,
      limit: 7,
      resetsAt: window.resetsAt,
    });
    await fresh.close();
    await store.close();
  },
);

test.skipIf(!CAN_RUN_REDIS)(
  "redis store fails open on timeout and recovers with a logged up transition",
  async () => {
    const { logger, logs } = captureLogger();
    const errors: string[] = [];
    const upChanges: boolean[] = [];
    const indexer = uniqueIndexer("recover");
    const store: QuotaStore = createRedisQuotaStore(redisUrl, {
      logger,
      timeoutMs: 150,
      targets: [{ ...TARGET, indexer }],
      onError: (op) => errors.push(op),
      onUpChange: (up) => upChanges.push(up),
    });
    const window = {
      unit: "api" as const,
      limit: 2,
      ...dailyWindow(Math.floor(Date.now() / 1000), "00:00", "UTC"),
    };
    // Warm the connection.
    expect(await store.reserve(indexer, window)).toEqual({ ok: true, used: 1, storeUp: true });

    const raw = new Bun.RedisClient(redisUrl, {
      autoReconnect: false,
      connectionTimeout: 500,
      enableOfflineQueue: false,
      enableAutoPipelining: false,
    });
    await raw.connect();
    await raw.send("CLIENT", ["PAUSE", "700", "ALL"]);
    const failed = await store.reserve(indexer, window);
    expect(failed).toEqual({ ok: true, storeUp: false });
    expect(store.up).toBe(false);
    expect(errors).toContain("reserve");
    expect(upChanges).toEqual([false]);
    expect(logs()).toContain("quota store unavailable; failing open");

    await Bun.sleep(850);
    const recovered = await store.reserve(indexer, window);
    expect(recovered.storeUp).toBe(true);
    expect(store.up).toBe(true);
    expect(upChanges).toEqual([false, true]);
    expect(logs()).toContain("quota store recovered");
    raw.close();
    await store.close();
  },
);

test("memory store counts unlimited units without denying and markExhausted preserves usage", async () => {
  let now = Date.parse("2026-06-15T10:00:00Z");
  const store = createMemoryQuotaStore({ now: () => now });
  const window = {
    unit: "api" as const,
    limit: UNLIMITED_LIMIT,
    ...dailyWindow(Math.floor(now / 1000), "00:00", "UTC"),
  };

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    expect(await store.reserve("alpha", window)).toEqual({
      ok: true,
      used: attempt,
      storeUp: true,
    });
  }
  expect(await store.getStatus("alpha", "api")).toMatchObject({
    limit: UNLIMITED_LIMIT,
    used: 5,
    exhausted: false,
  });

  await store.markExhausted("alpha", window);
  expect(await store.getStatus("alpha", "api")).toMatchObject({
    limit: UNLIMITED_LIMIT,
    used: 5,
    exhausted: true,
  });
  expect(await store.reserve("alpha", window)).toEqual({ ok: false, used: 5, storeUp: true });

  now = (window.resetsAt + 60) * 1000;
  const nextWindow = {
    unit: "api" as const,
    limit: UNLIMITED_LIMIT,
    ...dailyWindow(Math.floor(now / 1000), "00:00", "UTC"),
  };
  expect(await store.reserve("alpha", nextWindow)).toEqual({ ok: true, used: 1, storeUp: true });
  expect(await store.getStatus("alpha", "api")).toMatchObject({ used: 1, exhausted: false });
});

test.skipIf(!CAN_RUN_REDIS)(
  "redis store counts unlimited units without denying and markExhausted keeps usage",
  async () => {
    const { logger } = captureLogger();
    const indexer = uniqueIndexer("unlimited");
    const nowMs = Date.parse("2026-06-15T10:00:00Z");
    const target: QuotaStoreTarget = {
      ...TARGET,
      indexer,
      limit: UNLIMITED_LIMIT,
      unit: "api",
    };
    const store = createRedisQuotaStore(redisUrl, {
      logger,
      timeoutMs: 500,
      now: () => nowMs,
      targets: [target],
    });
    const window = {
      unit: "api" as const,
      limit: UNLIMITED_LIMIT,
      ...dailyWindow(Math.floor(nowMs / 1000), "00:00", "UTC"),
    };
    expect(await store.reserve(indexer, window)).toEqual({ ok: true, used: 1, storeUp: true });
    expect(await store.reserve(indexer, window)).toEqual({ ok: true, used: 2, storeUp: true });
    expect(await store.reserve(indexer, window)).toEqual({ ok: true, used: 3, storeUp: true });
    expect(await store.getStatus(indexer, "api")).toMatchObject({
      limit: UNLIMITED_LIMIT,
      used: 3,
      exhausted: false,
    });

    await store.markExhausted(indexer, window);
    expect(await store.getStatus(indexer, "api")).toMatchObject({
      limit: UNLIMITED_LIMIT,
      used: 3,
      exhausted: true,
    });
    expect(await store.reserve(indexer, window)).toEqual({ ok: false, used: 3, storeUp: true });

    const fresh = createRedisQuotaStore(redisUrl, {
      logger,
      timeoutMs: 500,
      now: () => nowMs,
      targets: [target],
    });
    await fresh.refresh();
    expect(await fresh.getStatus(indexer, "api")).toMatchObject({
      limit: UNLIMITED_LIMIT,
      exhausted: true,
    });
    await fresh.close();
    await store.close();
  },
);
