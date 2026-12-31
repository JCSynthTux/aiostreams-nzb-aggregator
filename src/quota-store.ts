import { type Logger, sanitizeUpstreamDetail } from "./logger";
import { dailyWindow, type QuotaUnit, UNLIMITED_LIMIT } from "./quota-window";

export type QuotaStoreOp = "reserve" | "mark" | "refresh";

export interface QuotaWindow {
  unit: QuotaUnit;
  /** Effective cap; `UNLIMITED_LIMIT` for unlimited units (count-only, never denied). */
  limit: number;
  /** Unix seconds of the current window start. */
  windowStart: number;
  /** Unix seconds of the next reset boundary. */
  resetsAt: number;
}

export type QuotaReserveResult =
  { ok: boolean; used: number; storeUp: true } | { ok: true; used?: number; storeUp: false };

export interface QuotaStatus {
  limit: number;
  used: number;
  exhausted: boolean;
  resetsAt: number;
  windowStart: number;
  unit: QuotaUnit;
}

export interface QuotaStoreTarget {
  indexer: string;
  unit: QuotaUnit;
  limit: number;
  resetTime: string;
  timezone: string;
}

export interface QuotaStore {
  /** Reserve one unit; `ok: true` means the caller is allowed to proceed. */
  reserve(indexer: string, window: QuotaWindow): Promise<QuotaReserveResult>;
  markExhausted(indexer: string, window: QuotaWindow): Promise<void>;
  /** Status from the in-memory mirror; never performs I/O. */
  getStatus(indexer: string, unit: QuotaUnit): Promise<QuotaStatus | undefined>;
  /** Re-hydrate the in-memory mirror from the backing store. */
  refresh(): Promise<void>;
  close(): Promise<void>;
  readonly up: boolean;
}

export interface MemoryQuotaStoreOptions {
  /** Returns milliseconds since the Unix epoch. */
  now?: () => number;
}

export interface MemoryQuotaStore extends QuotaStore {
  /** Update the window expiry check; exposed for tests that inject a clock. */
  readonly up: true;
}

function statusKey(indexer: string, unit: QuotaUnit): string {
  return JSON.stringify([indexer, unit]);
}

function isUnlimitedLimit(limit: number): boolean {
  return limit === UNLIMITED_LIMIT;
}

export function quotaKey(indexer: string, unit: QuotaUnit, windowStart: number): string {
  return `agg:quota:${indexer}:${unit}:${windowStart}`;
}

export function createMemoryQuotaStore(options: MemoryQuotaStoreOptions = {}): QuotaStore {
  const nowMs = options.now ?? Date.now;
  const entries = new Map<string, QuotaStatus>();

  const nowSeconds = (): number => Math.floor(nowMs() / 1000);

  const getLive = (indexer: string, unit: QuotaUnit): QuotaStatus | undefined => {
    const key = statusKey(indexer, unit);
    const entry = entries.get(key);
    if (!entry) {
      return undefined;
    }
    if (nowSeconds() >= entry.resetsAt) {
      entries.delete(key);
      return undefined;
    }
    return entry;
  };

  const normaliseEntry = (entry: QuotaStatus | undefined, window: QuotaWindow): QuotaStatus => {
    if (!entry || entry.windowStart !== window.windowStart) {
      return {
        limit: window.limit,
        used: 0,
        exhausted: false,
        resetsAt: window.resetsAt,
        windowStart: window.windowStart,
        unit: window.unit,
      };
    }
    return {
      ...entry,
      limit: window.limit,
      resetsAt: window.resetsAt,
    };
  };

  return {
    up: true,
    async reserve(indexer: string, window: QuotaWindow): Promise<QuotaReserveResult> {
      const existing = getLive(indexer, window.unit);
      const entry = normaliseEntry(existing, window);
      const unlimited = isUnlimitedLimit(window.limit);
      const exhausted = unlimited ? entry.exhausted : entry.used >= window.limit;
      if (exhausted) {
        entries.set(statusKey(indexer, window.unit), { ...entry, exhausted: true });
        return { ok: false, used: entry.used, storeUp: true };
      }
      entry.used += 1;
      entry.exhausted = unlimited ? false : entry.used >= window.limit;
      entries.set(statusKey(indexer, window.unit), entry);
      return { ok: true, used: entry.used, storeUp: true };
    },
    async markExhausted(indexer: string, window: QuotaWindow): Promise<void> {
      const existing = getLive(indexer, window.unit);
      const entry = normaliseEntry(existing, window);
      if (!isUnlimitedLimit(window.limit)) {
        entry.used = Math.max(entry.used, window.limit);
      }
      entry.exhausted = true;
      entries.set(statusKey(indexer, window.unit), entry);
    },
    async getStatus(indexer: string, unit: QuotaUnit): Promise<QuotaStatus | undefined> {
      const entry = getLive(indexer, unit);
      return entry ? { ...entry } : undefined;
    },
    async refresh(): Promise<void> {
      // The memory store has no backing store to re-hydrate from.
    },
    async close(): Promise<void> {
      entries.clear();
    },
  };
}

export interface RedisQuotaStoreOptions {
  logger: Logger;
  /** Per-operation timeout in milliseconds. Default: 500. */
  timeoutMs?: number;
  /** Returns milliseconds since the Unix epoch. */
  now?: () => number;
  /** Configured (indexer, unit) combinations to mirror for metrics. */
  targets?: readonly QuotaStoreTarget[];
  onError?: (op: QuotaStoreOp) => void;
  onUpChange?: (up: boolean) => void;
}

const RESERVE_SCRIPT = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local limit = tonumber(ARGV[1])
if current >= limit then
  return {0, current}
end
local nextValue = redis.call('INCR', KEYS[1])
if redis.call('TTL', KEYS[1]) < 0 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]))
end
return {1, nextValue}
`;

const MARK_SCRIPT = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local limit = tonumber(ARGV[1])
if current < limit then
  redis.call('SET', KEYS[1], limit)
  current = limit
end
if redis.call('TTL', KEYS[1]) < 0 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]))
end
return current
`;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

export function createRedisQuotaStore(
  redisUrl: string,
  options: RedisQuotaStoreOptions,
): QuotaStore {
  const { logger } = options;
  const timeoutMs = options.timeoutMs ?? 500;
  const nowMs = options.now ?? Date.now;
  const targets = options.targets ?? [];
  const mirror = new Map<string, QuotaStatus>();

  let up = true;
  let closed = false;
  let connecting: Promise<void> | null = null;

  const client = new Bun.RedisClient(redisUrl, {
    autoReconnect: false,
    connectionTimeout: timeoutMs,
    enableOfflineQueue: false,
    enableAutoPipelining: false,
  });

  const nowSeconds = (): number => Math.floor(nowMs() / 1000);

  const resetClient = (): void => {
    try {
      client.close();
    } catch {
      // Ignore close errors while resetting an unhealthy connection.
    }
  };

  const markDown = (op: QuotaStoreOp, error: unknown): void => {
    options.onError?.(op);
    if (!up) {
      return;
    }
    up = false;
    options.onUpChange?.(false);
    logger.warn("quota store unavailable; failing open", {
      op,
      detail: sanitizeUpstreamDetail(errorMessage(error), [redisUrl], 200),
    });
    resetClient();
  };

  const markUp = (): void => {
    if (up || closed) {
      return;
    }
    up = true;
    options.onUpChange?.(true);
    logger.info("quota store recovered");
  };

  const ensureConnected = async (): Promise<void> => {
    if (closed) {
      throw new Error("quota store is closed");
    }
    if (client.connected) {
      return;
    }
    if (!connecting) {
      connecting = withTimeout(client.connect(), timeoutMs, "redis connect").finally(() => {
        connecting = null;
      });
    }
    await connecting;
  };

  const send = async (command: string, args: readonly (string | number)[]): Promise<unknown> => {
    await ensureConnected();
    return withTimeout(client.send(command, args), timeoutMs, `redis ${command}`);
  };

  const refresh = async (): Promise<void> => {
    if (closed || targets.length === 0) {
      return;
    }
    const nowSec = nowSeconds();
    const windows = targets.map((target) => ({
      target,
      window: dailyWindow(nowSec, target.resetTime, target.timezone),
    }));
    const keys = windows.map(({ target, window }) =>
      quotaKey(target.indexer, target.unit, window.windowStart),
    );
    try {
      const reply = await send("MGET", keys);
      markUp();
      const values = Array.isArray(reply) ? reply : [];
      windows.forEach(({ target, window }, index) => {
        const raw = values[index];
        const parsed =
          raw === null || raw === undefined ? 0 : Number.parseInt(String(raw), 10) || 0;
        const unlimited = isUnlimitedLimit(target.limit);
        const markedExhausted = unlimited && parsed >= UNLIMITED_LIMIT;
        let used = Math.max(0, parsed);
        if (markedExhausted) {
          const previous = mirror.get(statusKey(target.indexer, target.unit));
          used =
            previous &&
            previous.windowStart === window.windowStart &&
            previous.used < UNLIMITED_LIMIT
              ? previous.used
              : 0;
        }
        mirror.set(statusKey(target.indexer, target.unit), {
          limit: target.limit,
          used,
          exhausted: unlimited ? markedExhausted : used >= target.limit,
          resetsAt: window.resetsAt,
          windowStart: window.windowStart,
          unit: target.unit,
        });
      });
    } catch (error) {
      markDown("refresh", error);
    }
  };

  return {
    get up(): boolean {
      return up;
    },
    async reserve(indexer: string, window: QuotaWindow): Promise<QuotaReserveResult> {
      if (closed) {
        return { ok: true, storeUp: false };
      }
      const key = quotaKey(indexer, window.unit, window.windowStart);
      const ttl = Math.max(1, window.resetsAt - nowSeconds() + 3600);
      try {
        const reply = await send("EVAL", [
          RESERVE_SCRIPT,
          "1",
          key,
          String(window.limit),
          String(ttl),
        ]);
        const values = Array.isArray(reply) ? reply : [];
        const allowed = Number(values[0]) === 1;
        const unlimited = isUnlimitedLimit(window.limit);
        let used = Math.max(0, Number(values[1]) || 0);
        if (unlimited && used >= UNLIMITED_LIMIT) {
          const previous = mirror.get(statusKey(indexer, window.unit));
          used =
            previous &&
            previous.windowStart === window.windowStart &&
            previous.used < UNLIMITED_LIMIT
              ? previous.used
              : 0;
        }
        markUp();
        mirror.set(statusKey(indexer, window.unit), {
          limit: window.limit,
          used,
          exhausted: unlimited ? !allowed : used >= window.limit,
          resetsAt: window.resetsAt,
          windowStart: window.windowStart,
          unit: window.unit,
        });
        return { ok: allowed, used, storeUp: true };
      } catch (error) {
        markDown("reserve", error);
        return { ok: true, storeUp: false };
      }
    },
    async markExhausted(indexer: string, window: QuotaWindow): Promise<void> {
      if (closed) {
        return;
      }
      const key = quotaKey(indexer, window.unit, window.windowStart);
      const ttl = Math.max(1, window.resetsAt - nowSeconds() + 3600);
      try {
        const reply = await send("EVAL", [
          MARK_SCRIPT,
          "1",
          key,
          String(window.limit),
          String(ttl),
        ]);
        let used: number;
        if (isUnlimitedLimit(window.limit)) {
          const previous = mirror.get(statusKey(indexer, window.unit));
          used =
            previous &&
            previous.windowStart === window.windowStart &&
            previous.used < UNLIMITED_LIMIT
              ? previous.used
              : 0;
        } else {
          used = Math.max(window.limit, Number(reply) || 0);
        }
        markUp();
        mirror.set(statusKey(indexer, window.unit), {
          limit: window.limit,
          used,
          exhausted: true,
          resetsAt: window.resetsAt,
          windowStart: window.windowStart,
          unit: window.unit,
        });
      } catch (error) {
        markDown("mark", error);
      }
    },
    async getStatus(indexer: string, unit: QuotaUnit): Promise<QuotaStatus | undefined> {
      const entry = mirror.get(statusKey(indexer, unit));
      return entry ? { ...entry } : undefined;
    },
    refresh,
    async close(): Promise<void> {
      closed = true;
      connecting = null;
      resetClient();
    },
  };
}
