import type { Authenticator } from "./auth";
import { createAuthenticator, invalidCredentialsXml } from "./auth";
import type { RuntimeConfig } from "./config";
import { capsMaxResults, validateHost } from "./config";
import { createGrabService, type GrabService, GrabTokenError } from "./grab";
import type { SearchKind } from "./language";
import type { LanguageInferenceLogSummary, Logger, RequestLogContext } from "./logger";
import { hashSearchTitle, logRequest } from "./logger";
import {
  type AggregatorMetrics,
  createAggregatorMetrics,
  createRegistry,
  type MetricsRegistry,
} from "./metrics";
import { capsXml, errorXml, rssXml } from "./newznab";
import {
  assertSupportedProviders,
  capsMaxResultsForProviders,
  type ProviderOverrides,
  type ProviderRegistry,
  resolveProviders,
} from "./provider";
import {
  createQuotaManager,
  type QuotaManager,
  type QuotaTarget,
  quotaMetricLimit,
  quotaWireLimit,
} from "./quota";
import { createRedisQuotaStore, type QuotaStore } from "./quota-store";
import { dailyWindow } from "./quota-window";
import {
  createSearchService,
  type IndexerOutcome,
  SearchParamError,
  type SearchParams,
  type SearchService,
} from "./search";
import { createUpstreamClient, type UpstreamClient } from "./upstream-client";

const KNOWN_PATHS = new Set(["/api", "/metrics", "/healthz", "/readyz"]);
const HEALTH_DEBUG_PATHS = new Set(["/healthz", "/readyz", "/metrics"]);
const DEFAULT_DRAIN_TIMEOUT_MS = 10_000;
const XML_CONTENT_TYPE = "application/xml; charset=utf-8";
const TEXT_CONTENT_TYPE = "text/plain; charset=utf-8";
const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

export interface AppDeps {
  config: RuntimeConfig;
  logger: Logger;
  registry: MetricsRegistry;
  metrics: AggregatorMetrics;
  upstream: UpstreamClient;
  search: SearchService;
  grab: GrabService;
  authenticator: Authenticator;
  providers?: ProviderRegistry;
  quotas?: QuotaManager;
  now?: () => number;
  /** Initial readiness state; defaults to true. */
  ready?: boolean;
  drainTimeoutMs?: number;
}

export interface App {
  fetch(request: Request): Promise<Response>;
  request(path: string, init?: RequestInit): Promise<Response>;
  stop(): Promise<void>;
  markUnready(): void;
  isReady(): boolean;
}

export interface RuntimeAppOptions {
  now?: () => number;
  ready?: boolean;
  drainTimeoutMs?: number;
  /** Override the quota store (tests use the memory store). */
  quotaStore?: QuotaStore;
  /** Override resolved providers keyed by indexer name (tests). */
  providerOverrides?: ProviderOverrides;
}

/**
 * Construct the default production dependency graph for a loaded config.
 * Tests may override individual services before passing deps to `createApp`.
 */
export function createRuntimeDeps(
  config: RuntimeConfig,
  logger: Logger,
  options: RuntimeAppOptions = {},
): AppDeps {
  assertSupportedProviders(config, options.providerOverrides);
  const registry = createRegistry();
  const quotaTargets: QuotaTarget[] = [];
  for (const indexer of config.indexers) {
    if (!indexer.enabled || indexer.quotas === undefined) {
      continue;
    }
    for (const unit of ["api", "nzb"] as const) {
      const quota = indexer.quotas[unit];
      if (quota !== undefined) {
        quotaTargets.push({ indexer: indexer.name, unit, quota });
      }
    }
  }
  const quotaStoreConfigured =
    quotaTargets.length > 0 && (options.quotaStore !== undefined || config.redisUrl !== undefined);
  const metrics = createAggregatorMetrics(registry, {
    indexers: config.indexers.map((indexer) => indexer.name),
    quotas: quotaTargets.map((target) => ({
      indexer: target.indexer,
      unit: target.unit,
      counted: quotaStoreConfigured,
    })),
    quotaStore: quotaStoreConfigured,
  });
  let quotas: QuotaManager | undefined;
  if (quotaTargets.length > 0 && quotaStoreConfigured) {
    const store =
      options.quotaStore ??
      (config.redisUrl !== undefined
        ? createRedisQuotaStore(config.redisUrl, {
            logger,
            timeoutMs: config.aggregator.quotaStoreTimeoutMs,
            now: options.now,
            targets: quotaTargets.map((target) => ({
              indexer: target.indexer,
              unit: target.unit,
              limit: quotaWireLimit(target.quota),
              resetTime: target.quota.resetTime,
              timezone: target.quota.timezone,
            })),
            onError: (op) => metrics.quotaStoreErrorsTotal.inc(op),
            onUpChange: (isUp) => metrics.quotaStoreUp.set(isUp ? 1 : 0),
          })
        : undefined);
    if (store !== undefined) {
      quotas = createQuotaManager({
        store,
        metrics,
        logger,
        targets: quotaTargets,
        now: options.now,
      });
      metrics.quotaStoreUp.set(store.up ? 1 : 0);
      quotas.start();
    }
  } else if (quotaTargets.length > 0) {
    // Unlimited-only configuration without Redis: stay stateless, export
    // limit=+Inf with no `used` series, and seed exhausted/resets_at.
    const nowSeconds = Math.floor((options.now ?? Date.now)() / 1000);
    for (const target of quotaTargets) {
      const window = dailyWindow(nowSeconds, target.quota.resetTime, target.quota.timezone);
      metrics.indexerQuotaLimit.set(target.indexer, target.unit, quotaMetricLimit(target.quota));
      metrics.indexerQuotaExhausted.set(target.indexer, target.unit, 0);
      metrics.indexerQuotaResetsAtSeconds.set(target.indexer, target.unit, window.resetsAt);
    }
  }
  const upstream = createUpstreamClient({ metrics, logger });
  const providers = resolveProviders(
    { config, metrics, logger, upstream, quotas, now: options.now },
    options.providerOverrides,
  );
  const search = createSearchService({
    config,
    metrics,
    logger,
    upstream,
    quotas,
    now: options.now,
    providers,
  });
  const grab = createGrabService({
    config,
    metrics,
    logger,
    upstream,
    quotas,
    providers,
    now: options.now,
  });
  const authenticator = createAuthenticator(config.auth.apiKeys);
  return {
    config,
    logger,
    registry,
    metrics,
    upstream,
    search,
    grab,
    authenticator,
    providers,
    quotas,
    now: options.now,
    ready: options.ready,
    drainTimeoutMs: options.drainTimeoutMs,
  };
}

function textResponse(
  status: number,
  body: string,
  headers: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": TEXT_CONTENT_TYPE, ...headers },
  });
}

function xmlResponse(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": XML_CONTENT_TYPE },
  });
}

function normalizeBaseUrl(value: string): string {
  return value.replace(/\/+$/u, "");
}

const SEARCH_IDENTITY_PARAMS = [
  "tvdbid",
  "imdbid",
  "tmdbid",
  "season",
  "ep",
  "year",
  "cat",
] as const;

/**
 * Copy search identity parameters from the query into the request log context.
 * Free-text titles are hashed (`qHash`) unless `logging.logTitles` is enabled;
 * `apikey`, `guid`, and all other parameters are never copied.
 */
function populateSearchLogContext(url: URL, context: RequestLogContext, logTitles: boolean): void {
  for (const key of SEARCH_IDENTITY_PARAMS) {
    const value = url.searchParams.get(key);
    if (value !== null) {
      context[key] = value;
    }
  }
  const q = url.searchParams.get("q");
  if (q !== null) {
    context.qHash = hashSearchTitle(q);
    if (logTitles) {
      context.q = q;
    }
  }
}

function summarizeOutcomes(outcomes: IndexerOutcome[]): NonNullable<RequestLogContext["indexers"]> {
  const summary: NonNullable<RequestLogContext["indexers"]> = {};
  for (const outcome of outcomes) {
    const quota =
      outcome.quota !== undefined
        ? {
            quota: {
              unit: outcome.quota.unit,
              used: outcome.quota.used,
              limit: outcome.quota.limit,
            },
          }
        : {};
    if (outcome.status === "success") {
      summary[outcome.indexer] = {
        status: "success",
        items: outcome.items,
        pages: outcome.fetchedPages,
        ...(outcome.partial ? { partial: true } : {}),
        ...(outcome.upstreamTotal !== undefined ? { upstreamTotal: outcome.upstreamTotal } : {}),
      };
    } else if (outcome.status === "partial") {
      summary[outcome.indexer] = {
        status: "partial",
        items: outcome.items,
        pages: outcome.fetchedPages,
        partial: true,
        ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
        ...(outcome.upstreamTotal !== undefined ? { upstreamTotal: outcome.upstreamTotal } : {}),
        ...quota,
      };
    } else if (outcome.status === "skipped") {
      summary[outcome.indexer] = {
        status: "skipped",
        pages: outcome.fetchedPages,
        ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
        ...quota,
      };
    } else {
      summary[outcome.indexer] = {
        status: "error",
        pages: outcome.fetchedPages,
        ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
        ...quota,
      };
    }
  }
  return summary;
}

function searchKindForType(t: string): SearchKind {
  if (t === "movie") {
    return "movie";
  }
  if (t === "tvsearch") {
    return "tv";
  }
  return "auto";
}

function summarizeLanguageInference(
  items: ReadonlyArray<{ attrs: ReadonlyArray<{ name: string; value: string }> }>,
): LanguageInferenceLogSummary {
  let high = 0;
  let medium = 0;
  for (const item of items) {
    const confidence = item.attrs.find(
      (attr) => attr.name === "aggregatorLanguageConfidence",
    )?.value;
    if (confidence === "high") {
      high += 1;
    } else if (confidence === "medium") {
      medium += 1;
    }
  }
  const inferred = high + medium;
  return { inferred, high, medium, abstained: items.length - inferred };
}

function countTitleRewrites(
  items: ReadonlyArray<{ attrs: ReadonlyArray<{ name: string; value: string }> }>,
): number {
  let count = 0;
  for (const item of items) {
    if (
      item.attrs.some((attr) => attr.name === "aggregatorTitleNormalised" && attr.value === "true")
    ) {
      count += 1;
    }
  }
  return count;
}

function extractSearchParams(url: URL): SearchParams {
  const params: SearchParams = {};
  for (const key of [
    "t",
    "q",
    "imdbid",
    "tmdbid",
    "tvdbid",
    "season",
    "ep",
    "year",
    "cat",
    "limit",
    "offset",
    "extended",
  ] as const) {
    if (url.searchParams.has(key)) {
      const value = url.searchParams.get(key);
      if (value !== null) {
        params[key] = value;
      }
    }
  }
  return params;
}

export function createApp(deps: AppDeps): App {
  const { config, logger, registry, search, grab, authenticator, providers, quotas } = deps;
  const nowMs = deps.now ?? Date.now;
  const drainTimeoutMs = deps.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  const configuredBaseUrl =
    config.server.publicBaseUrl !== undefined
      ? normalizeBaseUrl(config.server.publicBaseUrl)
      : undefined;

  let ready = deps.ready ?? true;
  let draining = false;
  let inFlight = 0;
  let drainWaiters: Array<() => void> = [];

  const resolvePublicOrigin = (request: Request): string | null => {
    if (configuredBaseUrl !== undefined && configuredBaseUrl.length > 0) {
      return configuredBaseUrl;
    }
    const host = validateHost(request.headers.get("host"));
    if (host === null) {
      return null;
    }
    let protocol: string;
    try {
      protocol = new URL(request.url).protocol;
    } catch {
      return null;
    }
    if (protocol !== "http:" && protocol !== "https:") {
      return null;
    }
    return `${protocol}//${host}`;
  };

  const handleApi = async (
    request: Request,
    url: URL,
    logContext: RequestLogContext,
  ): Promise<Response> => {
    if (!authenticator.authenticate(request)) {
      return xmlResponse(401, invalidCredentialsXml());
    }

    const publicOrigin = resolvePublicOrigin(request);
    if (publicOrigin === null) {
      logger.warn("request rejected: invalid or missing Host header");
      return xmlResponse(400, errorXml(200, "Invalid or missing Host header"));
    }

    const t = url.searchParams.get("t");
    if (t === "caps") {
      const body = capsXml({
        name: config.server.name,
        maxResults:
          providers !== undefined
            ? capsMaxResultsForProviders(config, providers)
            : capsMaxResults(config),
        defaultLimit: 100,
        defaultCats: config.aggregator.defaultCats,
      });
      return xmlResponse(200, body);
    }

    if (t === "movie" || t === "tvsearch" || t === "search") {
      populateSearchLogContext(url, logContext, config.logTitles);
      const callerKey = authenticator.extractKey(request) ?? "";
      try {
        const params = extractSearchParams(url);
        params.kind = searchKindForType(t);
        const result = await search.search(params, {
          publicOrigin,
          callerKey,
          signal: request.signal,
        });
        logContext.items = result.items.length;
        logContext.total = result.total;
        logContext.indexers = summarizeOutcomes(result.outcomes);
        logContext.languages = summarizeLanguageInference(result.items);
        logContext.titleRewrites = countTitleRewrites(result.items);
        const body = rssXml({
          title: config.server.name,
          link: publicOrigin,
          items: result.items,
          offset: result.offset,
          total: result.total,
        });
        return xmlResponse(200, body);
      } catch (error) {
        if (error instanceof SearchParamError) {
          return xmlResponse(400, errorXml(200, error.message));
        }
        logger.error("search request failed", {
          error: error instanceof Error ? error.name : "unknown",
        });
        return xmlResponse(500, errorXml(900, "Search failed"));
      }
    }

    if (t === "get") {
      const guid = url.searchParams.get("guid");
      if (guid !== null && guid.length > 0) {
        const verified = grab.verifyToken(guid);
        if (!(verified instanceof GrabTokenError)) {
          logContext.indexer = verified.indexer.name;
        }
      }
      try {
        const result = await grab.handleGrab(guid, { signal: request.signal });
        if (!result.ok) {
          return xmlResponse(result.status, result.errorXml);
        }
        return new Response(result.body, {
          status: result.status,
          headers: result.headers,
        });
      } catch (error) {
        logger.error("grab request failed", {
          error: error instanceof Error ? error.name : "unknown",
        });
        return xmlResponse(500, errorXml(900, "Upstream grab failed"));
      }
    }

    if (t === null || t.trim().length === 0) {
      return xmlResponse(400, errorXml(200, "Missing parameter: t"));
    }
    return xmlResponse(400, errorXml(200, "Unsupported function"));
  };

  const routeRequest = async (
    request: Request,
    url: URL,
    logContext: RequestLogContext,
  ): Promise<Response> => {
    switch (url.pathname) {
      case "/healthz":
        return textResponse(200, "ok\n");
      case "/readyz":
        return ready ? textResponse(200, "ready\n") : textResponse(503, "not ready\n");
      case "/metrics":
        return new Response(registry.render(), {
          status: 200,
          headers: { "Content-Type": PROMETHEUS_CONTENT_TYPE },
        });
      case "/api":
        return handleApi(request, url, logContext);
      default:
        return textResponse(404, "Not Found\n");
    }
  };

  const acquireInFlight = (): (() => void) => {
    inFlight += 1;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      inFlight -= 1;
      if (inFlight === 0 && drainWaiters.length > 0) {
        const waiters = drainWaiters;
        drainWaiters = [];
        for (const waiter of waiters) {
          waiter();
        }
      }
    };
  };

  const wrapTrackedBody = (response: Response, release: () => void): Response => {
    const source = response.body;
    if (source === null) {
      release();
      return response;
    }
    const reader = source.getReader();
    const tracked = new ReadableStream<Uint8Array>({
      async pull(controller): Promise<void> {
        try {
          const { done, value } = await reader.read();
          if (done) {
            release();
            controller.close();
            return;
          }
          controller.enqueue(value);
        } catch (error) {
          release();
          controller.error(error);
        }
      },
      async cancel(reason): Promise<void> {
        try {
          await reader.cancel(reason);
        } catch {
          // Ignore cancellation errors from the upstream stream.
        } finally {
          release();
        }
      },
    });
    return new Response(tracked, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };

  const isStreamedGrabResponse = (url: URL, response: Response): boolean =>
    url.pathname === "/api" &&
    url.searchParams.get("t") === "get" &&
    response.status === 200 &&
    response.body !== null;

  const fetchHandler = async (request: Request): Promise<Response> => {
    const startedAt = nowMs();
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      url = new URL("http://invalid.invalid/");
    }
    const pathWithQuery = `${url.pathname}${url.search}`;
    const logLevel = HEALTH_DEBUG_PATHS.has(url.pathname) ? "debug" : "info";
    const logContext: RequestLogContext = {};

    let response: Response;
    try {
      if (draining) {
        if (url.pathname === "/healthz" && request.method === "GET") {
          response = textResponse(200, "ok\n");
        } else {
          response = textResponse(503, "Service Unavailable\n");
        }
      } else if (!KNOWN_PATHS.has(url.pathname)) {
        response = textResponse(404, "Not Found\n");
      } else if (request.method !== "GET") {
        response = textResponse(405, "Method Not Allowed\n", { Allow: "GET" });
      } else {
        const release = acquireInFlight();
        try {
          response = await routeRequest(request, url, logContext);
        } catch (error) {
          release();
          throw error;
        }
        if (isStreamedGrabResponse(url, response)) {
          response = wrapTrackedBody(response, release);
        } else {
          release();
        }
      }
    } catch (error) {
      logger.error("request failed", {
        error: error instanceof Error ? error.name : "unknown",
      });
      response = textResponse(500, "Internal Server Error\n");
    }

    logRequest(logger, {
      method: request.method,
      path: pathWithQuery,
      status: response.status,
      durationMs: Math.max(0, nowMs() - startedAt),
      level: logLevel,
      context: logContext,
    });
    return response;
  };

  const stop = async (): Promise<void> => {
    draining = true;
    ready = false;
    if (inFlight > 0) {
      await new Promise<void>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const done = (): void => {
          if (settled) {
            return;
          }
          settled = true;
          if (timer !== undefined) {
            clearTimeout(timer);
          }
          const index = drainWaiters.indexOf(done);
          if (index >= 0) {
            drainWaiters.splice(index, 1);
          }
          resolve();
        };
        timer = setTimeout(done, drainTimeoutMs);
        drainWaiters.push(done);
      });
    }
    try {
      await quotas?.close();
    } catch {
      // Quota store shutdown failures must not block process exit.
    }
  };

  const request = (path: string, init?: RequestInit): Promise<Response> => {
    let target: string;
    if (/^https?:\/\//iu.test(path)) {
      target = path;
    } else if (path.startsWith("/")) {
      target = `http://localhost${path}`;
    } else {
      target = `http://localhost/${path}`;
    }
    return fetchHandler(new Request(target, init));
  };

  return {
    fetch: fetchHandler,
    request,
    stop,
    markUnready() {
      ready = false;
    },
    isReady() {
      return ready && !draining;
    },
  };
}
