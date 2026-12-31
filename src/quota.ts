import type { ResolvedQuota } from "./config";
import type { Logger } from "./logger";
import type { AggregatorMetrics } from "./metrics";
import type { QuotaStatus, QuotaStore } from "./quota-store";
import { dailyWindow, type QuotaUnit, UNLIMITED_LIMIT } from "./quota-window";

export interface QuotaTarget {
  indexer: string;
  unit: QuotaUnit;
  quota: ResolvedQuota;
}

export type QuotaLimitLabel = number | "unlimited";

/** Convert a numeric quota limit to its log/outcome representation (`+Inf` → "unlimited"). */
export function quotaLimitLabel(limit: number): QuotaLimitLabel {
  return Number.isFinite(limit) ? limit : "unlimited";
}

/** Metric-facing limit: `+Inf` for unlimited units. */
export function quotaMetricLimit(quota: ResolvedQuota): number {
  return quota.limit ?? Number.POSITIVE_INFINITY;
}

/** Wire-facing limit passed to the quota store/Lua scripts: sentinel for unlimited units. */
export function quotaWireLimit(quota: ResolvedQuota): number {
  return quota.limit ?? UNLIMITED_LIMIT;
}

export interface QuotaDecision {
  unit: QuotaUnit;
  allowed: boolean;
  used: number;
  limit: number;
  windowStart: number;
  resetsAt: number;
  /** IANA time zone used to format `resetsAt` for user-facing errors. */
  timezone: string;
  storeUp: boolean;
}

export interface QuotaManagerDeps {
  store: QuotaStore;
  metrics: AggregatorMetrics;
  logger: Logger;
  targets: readonly QuotaTarget[];
  /** Returns milliseconds since the Unix epoch. */
  now?: () => number;
  /** Mirror refresh interval in milliseconds. Default: 30000. */
  refreshIntervalMs?: number;
}

export interface QuotaManager {
  readonly targets: readonly QuotaTarget[];
  reserve(indexer: string, unit: QuotaUnit): Promise<QuotaDecision | null>;
  markExhausted(indexer: string, unit: QuotaUnit): Promise<QuotaDecision | null>;
  getStatus(indexer: string, unit: QuotaUnit): Promise<QuotaDecision | null>;
  syncMetrics(): Promise<void>;
  start(): void;
  close(): Promise<void>;
}

function targetKey(indexer: string, unit: QuotaUnit): string {
  return JSON.stringify([indexer, unit]);
}

export function createQuotaManager(deps: QuotaManagerDeps): QuotaManager {
  const { store, metrics, logger, targets } = deps;
  const nowMs = deps.now ?? Date.now;
  const refreshIntervalMs = deps.refreshIntervalMs ?? 30_000;
  const targetByKey = new Map<string, QuotaTarget>();
  for (const target of targets) {
    targetByKey.set(targetKey(target.indexer, target.unit), target);
  }

  const nowSeconds = (): number => Math.floor(nowMs() / 1000);

  interface TargetState {
    exhausted: boolean;
    windowStart: number;
  }
  const states = new Map<string, TargetState>();

  const windowFor = (target: QuotaTarget): { windowStart: number; resetsAt: number } =>
    dailyWindow(nowSeconds(), target.quota.resetTime, target.quota.timezone);

  const applyStatus = (target: QuotaTarget, status: QuotaStatus): void => {
    const key = targetKey(target.indexer, target.unit);
    const previous = states.get(key);
    const wasExhausted = previous?.exhausted ?? false;
    const unlimited = target.quota.limit === null;
    const metricLimit = quotaMetricLimit(target.quota);
    metrics.indexerQuotaLimit.set(target.indexer, target.unit, metricLimit);
    metrics.indexerQuotaUsed.set(target.indexer, target.unit, status.used);
    metrics.indexerQuotaExhausted.set(target.indexer, target.unit, status.exhausted ? 1 : 0);
    metrics.indexerQuotaResetsAtSeconds.set(target.indexer, target.unit, status.resetsAt);

    if (!wasExhausted && status.exhausted) {
      logger.warn("indexer quota exhausted", {
        indexer: target.indexer,
        unit: target.unit,
        used: status.used,
        limit: quotaLimitLabel(metricLimit),
        ...(unlimited ? { configured: "unlimited" } : {}),
        resetsAt: status.resetsAt,
      });
    } else if (wasExhausted && !status.exhausted) {
      logger.info("indexer quota available", {
        indexer: target.indexer,
        unit: target.unit,
        used: status.used,
        limit: quotaLimitLabel(metricLimit),
        ...(unlimited ? { configured: "unlimited" } : {}),
        resetsAt: status.resetsAt,
      });
    }
    states.set(key, { exhausted: status.exhausted, windowStart: status.windowStart });
  };

  const defaultStatus = (target: QuotaTarget, used = 0): QuotaStatus => {
    const window = windowFor(target);
    const unlimited = target.quota.limit === null;
    const limit = quotaMetricLimit(target.quota);
    return {
      limit,
      used,
      exhausted: unlimited ? false : used >= limit,
      resetsAt: window.resetsAt,
      windowStart: window.windowStart,
      unit: target.unit,
    };
  };

  const normaliseStatus = (target: QuotaTarget, raw: QuotaStatus | undefined): QuotaStatus => {
    const window = windowFor(target);
    const unlimited = target.quota.limit === null;
    const limit = quotaMetricLimit(target.quota);
    if (
      !raw ||
      raw.windowStart !== window.windowStart ||
      nowSeconds() >= window.resetsAt ||
      raw.unit !== target.unit
    ) {
      return defaultStatus(target);
    }
    const used = Math.max(0, raw.used);
    return {
      limit,
      used,
      exhausted: unlimited ? raw.exhausted : used >= limit,
      resetsAt: window.resetsAt,
      windowStart: window.windowStart,
      unit: target.unit,
    };
  };

  // Seed gauges from configuration so a fresh process shows limits and the
  // current reset instant before the first store refresh completes.
  for (const target of targets) {
    applyStatus(target, defaultStatus(target));
  }

  const refreshAndSync = async (): Promise<void> => {
    await store.refresh();
    await syncMetrics();
  };

  let timer: ReturnType<typeof setInterval> | undefined;
  let started = false;

  const syncMetrics = async (): Promise<void> => {
    for (const target of targets) {
      const raw = await store.getStatus(target.indexer, target.unit);
      applyStatus(target, normaliseStatus(target, raw));
    }
  };

  return {
    targets,
    async reserve(indexer: string, unit: QuotaUnit): Promise<QuotaDecision | null> {
      const target = targetByKey.get(targetKey(indexer, unit));
      if (!target) {
        return null;
      }
      const window = windowFor(target);
      const unlimited = target.quota.limit === null;
      const limit = quotaMetricLimit(target.quota);
      const result = await store.reserve(indexer, {
        unit,
        limit: quotaWireLimit(target.quota),
        windowStart: window.windowStart,
        resetsAt: window.resetsAt,
      });
      if (!result.storeUp) {
        // Fail open: the request proceeds uncounted and last known metrics stay.
        const raw = await store.getStatus(indexer, unit);
        const used =
          raw && raw.windowStart === window.windowStart && raw.unit === unit ? raw.used : 0;
        return {
          unit,
          allowed: true,
          used,
          limit,
          windowStart: window.windowStart,
          resetsAt: window.resetsAt,
          timezone: target.quota.timezone,
          storeUp: false,
        };
      }
      const used = Math.max(0, result.used);
      const status: QuotaStatus = {
        limit,
        used,
        exhausted: unlimited ? !result.ok : used >= limit,
        resetsAt: window.resetsAt,
        windowStart: window.windowStart,
        unit,
      };
      applyStatus(target, status);
      return {
        unit,
        allowed: result.ok,
        used,
        limit,
        windowStart: window.windowStart,
        resetsAt: window.resetsAt,
        timezone: target.quota.timezone,
        storeUp: true,
      };
    },
    async markExhausted(indexer: string, unit: QuotaUnit): Promise<QuotaDecision | null> {
      const target = targetByKey.get(targetKey(indexer, unit));
      if (!target) {
        return null;
      }
      const window = windowFor(target);
      const unlimited = target.quota.limit === null;
      const limit = quotaMetricLimit(target.quota);
      if (unlimited) {
        logger.warn("upstream reported quota limit for unlimited unit", {
          indexer,
          unit,
          configured: "unlimited",
          hint: "configure a numeric limit for this unit to track or enforce it locally",
        });
      }
      await store.markExhausted(indexer, {
        unit,
        limit: quotaWireLimit(target.quota),
        windowStart: window.windowStart,
        resetsAt: window.resetsAt,
      });
      const raw = await store.getStatus(indexer, unit);
      let status: QuotaStatus;
      if (raw && raw.windowStart === window.windowStart && raw.unit === unit && store.up) {
        status = normaliseStatus(target, raw);
      } else {
        status = {
          limit,
          used: unlimited ? 0 : limit,
          exhausted: true,
          resetsAt: window.resetsAt,
          windowStart: window.windowStart,
          unit,
        };
      }
      applyStatus(target, status);
      return {
        unit,
        allowed: false,
        used: status.used,
        limit,
        windowStart: window.windowStart,
        resetsAt: window.resetsAt,
        timezone: target.quota.timezone,
        storeUp: store.up,
      };
    },
    async getStatus(indexer: string, unit: QuotaUnit): Promise<QuotaDecision | null> {
      const target = targetByKey.get(targetKey(indexer, unit));
      if (!target) {
        return null;
      }
      const raw = await store.getStatus(indexer, unit);
      const status = normaliseStatus(target, raw);
      return {
        unit,
        allowed: !status.exhausted,
        used: status.used,
        limit: quotaMetricLimit(target.quota),
        windowStart: status.windowStart,
        resetsAt: status.resetsAt,
        timezone: target.quota.timezone,
        storeUp: store.up,
      };
    },
    syncMetrics,
    start(): void {
      if (started) {
        return;
      }
      started = true;
      void refreshAndSync();
      timer = setInterval(() => {
        void refreshAndSync();
      }, refreshIntervalMs);
      timer.unref?.();
    },
    async close(): Promise<void> {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      started = false;
      await store.close();
    },
  };
}
