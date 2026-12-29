import type { ResolvedIndexer } from "./config";
import type { Logger } from "./logger";
import type { AggregatorMetrics, UpstreamErrorReason, UpstreamStatus } from "./metrics";

export class UpstreamError extends Error {
  readonly reason: UpstreamErrorReason;
  readonly status?: number;
  readonly indexer?: string;
  readonly contentType?: string;
  readonly durationMs?: number;

  constructor(
    reason: UpstreamErrorReason,
    message: string,
    options?: { status?: number; indexer?: string; contentType?: string; durationMs?: number },
  ) {
    super(message);
    this.name = "UpstreamError";
    this.reason = reason;
    this.status = options?.status;
    this.indexer = options?.indexer;
    this.contentType = options?.contentType;
    this.durationMs = options?.durationMs;
  }
}

export class RedirectError extends Error {
  readonly reason = "invalid_response" as const;
  readonly status?: number;
  readonly contentType?: string;
  readonly elapsedMs?: number;

  constructor(
    message = "Redirect rejected",
    options?: { status?: number; contentType?: string; elapsedMs?: number },
  ) {
    super(message);
    this.name = "RedirectError";
    this.status = options?.status;
    this.contentType = options?.contentType;
    this.elapsedMs = options?.elapsedMs;
  }
}

export interface UpstreamResponse {
  ok: boolean;
  status: number;
  body: ReadableStream<Uint8Array> | null;
  headers: Headers;
  durationMs: number;
}

export interface FetchIndexerOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  redirect?: "manual" | "follow";
}

export type FetchIndexerFn = (
  indexer: ResolvedIndexer,
  url: URL,
  opts: FetchIndexerOptions,
) => Promise<UpstreamResponse>;

export interface UpstreamClientDeps {
  metrics: AggregatorMetrics;
  logger: Logger;
}

export interface FollowRedirectsOptions {
  max?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface FollowRedirectsStandaloneOptions extends FollowRedirectsOptions {
  fetchIndexer: FetchIndexerFn;
}

export interface RedirectResult {
  response: UpstreamResponse;
  url: URL;
}

export interface UpstreamClient {
  fetchIndexer(
    indexer: ResolvedIndexer,
    url: URL,
    opts: FetchIndexerOptions,
  ): Promise<UpstreamResponse>;
  followRedirectsSafe(
    start: URL,
    indexer: ResolvedIndexer,
    opts?: FollowRedirectsOptions,
  ): Promise<RedirectResult>;
}

function effectivePort(url: URL): string {
  if (url.port !== "") {
    return url.port;
  }
  if (url.protocol === "http:") {
    return "80";
  }
  if (url.protocol === "https:") {
    return "443";
  }
  return "";
}

export function sameOrigin(a: URL, b: URL): boolean {
  return (
    a.protocol === b.protocol &&
    a.hostname.toLowerCase() === b.hostname.toLowerCase() &&
    effectivePort(a) === effectivePort(b)
  );
}

export function isTrustedUpstreamUrl(
  url: URL,
  configuredOrigin: URL,
  grabHosts: readonly string[] = [],
): boolean {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return false;
  }
  if (sameOrigin(url, configuredOrigin)) {
    return true;
  }
  const hostname = url.hostname.toLowerCase();
  return grabHosts.some((host) => host.toLowerCase() === hostname);
}

export function injectApiKey(url: URL, apiKey: string): URL {
  const copy = new URL(url.href);
  copy.searchParams.set("apikey", apiKey);
  return copy;
}

function cancelResponseBody(response: Response): void {
  if (response.body) {
    response.body.cancel().catch(() => {});
  }
}

function isManualRedirectAllowed(redirect: "manual" | "follow", status: number): boolean {
  return redirect === "manual" && status >= 300 && status < 400;
}

async function executeFetch(
  deps: UpstreamClientDeps,
  indexer: ResolvedIndexer,
  url: URL,
  opts: FetchIndexerOptions,
): Promise<UpstreamResponse> {
  const { metrics, logger } = deps;
  const startTime = Date.now();
  const timeoutMs = opts.timeoutMs;
  const redirectMode = opts.redirect ?? "follow";

  metrics.activeUpstreamRequests.inc(indexer.name);

  const controller = new AbortController();
  let timedOut = false;
  let callerAborted = false;
  let finished = false;
  let streamAbortReason: UpstreamErrorReason | null = null;
  let resolveAbortRace: (() => void) | null = null;
  const abortRace = new Promise<"aborted">((resolve) => {
    resolveAbortRace = () => resolve("aborted");
  });
  const cleanups: Array<() => void> = [];

  const onCallerAbort = (): void => {
    callerAborted = true;
    controller.abort();
  };

  // Caller-initiated aborts are not upstream indexer failures. The metrics
  // spec only permits success|error|timeout, so they are counted once in
  // requests_total{status="error"} but must not increment errors_total.
  const finish = (
    status: UpstreamStatus,
    errorReason?: UpstreamErrorReason,
    skipErrorMetric = false,
  ): void => {
    if (finished) {
      return;
    }
    finished = true;
    for (const cleanup of cleanups.splice(0)) {
      cleanup();
    }
    const elapsedSeconds = (Date.now() - startTime) / 1000;
    metrics.activeUpstreamRequests.dec(indexer.name);
    metrics.indexerRequestDurationSeconds.observe(indexer.name, Math.max(0, elapsedSeconds));
    metrics.indexerRequestsTotal.inc(indexer.name, status);
    if (errorReason && !skipErrorMetric) {
      metrics.indexerErrorsTotal.inc(indexer.name, errorReason);
    }
  };

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  cleanups.push(() => clearTimeout(timer));

  if (opts.signal) {
    if (opts.signal.aborted) {
      onCallerAbort();
    } else {
      opts.signal.addEventListener("abort", onCallerAbort, { once: true });
      cleanups.push(() => opts.signal?.removeEventListener("abort", onCallerAbort));
    }
  }

  const requestUrl = injectApiKey(url, indexer.apiKey);
  const headers: Record<string, string> = {
    "User-Agent": indexer.userAgent,
    Accept: "application/rss+xml, application/xml, text/xml, */*",
  };
  const init: RequestInit & { proxy?: string } = {
    method: "GET",
    headers,
    signal: controller.signal,
    redirect: redirectMode,
  };
  if (indexer.proxyUrl !== undefined) {
    init.proxy = indexer.proxyUrl;
  }

  let response: Response;
  try {
    response = await fetch(requestUrl, init);
  } catch {
    const timedOutNow = timedOut;
    const reason: UpstreamErrorReason = timedOutNow ? "timeout" : "network";
    const callerCancelled = !timedOutNow && callerAborted;
    finish(timedOutNow ? "timeout" : "error", reason, callerCancelled);
    logger.warn("upstream request failed", {
      indexer: indexer.name,
      reason,
    });
    throw new UpstreamError(
      reason,
      `Upstream request failed for indexer "${indexer.name}": ${reason}`,
      { indexer: indexer.name },
    );
  }

  const status = response.status;
  const ok = status >= 200 && status < 300;
  const manualRedirect = isManualRedirectAllowed(redirectMode, status);

  if (!ok && !manualRedirect) {
    const headerDurationMs = Date.now() - startTime;
    const contentType = response.headers.get("content-type") ?? undefined;
    cancelResponseBody(response);
    finish("error", "http_status");
    logger.warn("upstream request failed", {
      indexer: indexer.name,
      reason: "http_status",
      status,
      contentType: contentType ?? null,
      elapsedMs: headerDurationMs,
    });
    throw new UpstreamError(
      "http_status",
      `Upstream indexer "${indexer.name}" returned HTTP ${status}`,
      { indexer: indexer.name, status, contentType, durationMs: headerDurationMs },
    );
  }

  if (ok && response.body === null) {
    const headerDurationMs = Date.now() - startTime;
    const contentType = response.headers.get("content-type") ?? undefined;
    finish("error", "invalid_response");
    logger.warn("upstream request failed", {
      indexer: indexer.name,
      reason: "invalid_response",
      status,
      contentType: contentType ?? null,
      elapsedMs: headerDurationMs,
    });
    throw new UpstreamError(
      "invalid_response",
      `Upstream indexer "${indexer.name}" returned an empty response body`,
      { indexer: indexer.name, status, contentType, durationMs: headerDurationMs },
    );
  }

  const durationMs = Date.now() - startTime;
  const headersSnapshot = response.headers;

  if (response.body === null) {
    // Manual redirect responses can legitimately have no body. A redirect hop
    // is not a successful upstream fetch; record it as status="error" (no
    // errors_total reason because the redirect handler classifies rejection).
    finish(manualRedirect ? "error" : "success");
    return {
      ok,
      status,
      body: null,
      headers: headersSnapshot,
      durationMs,
    };
  }

  const reader = response.body.getReader();

  const onStreamAbort = (): void => {
    if (finished) {
      return;
    }
    const timedOutNow = timedOut;
    const reason: UpstreamErrorReason = timedOutNow ? "timeout" : "network";
    const callerCancelled = !timedOutNow && callerAborted;
    streamAbortReason = reason;
    resolveAbortRace?.();
    finish(timedOutNow ? "timeout" : "error", reason, callerCancelled);
    logger.warn("upstream response body aborted", {
      indexer: indexer.name,
      reason,
    });
    reader.cancel().catch(() => {});
  };
  if (controller.signal.aborted) {
    onStreamAbort();
  } else {
    controller.signal.addEventListener("abort", onStreamAbort, { once: true });
    cleanups.push(() => controller.signal.removeEventListener("abort", onStreamAbort));
  }

  const body = new ReadableStream<Uint8Array>({
    async pull(streamController): Promise<void> {
      try {
        const result = await Promise.race([reader.read(), abortRace]);
        if (result === "aborted") {
          const timedOutNow = timedOut;
          const reason: UpstreamErrorReason =
            streamAbortReason ?? (timedOutNow ? "timeout" : "network");
          const callerCancelled = !timedOutNow && callerAborted;
          finish(timedOutNow ? "timeout" : "error", reason, callerCancelled);
          streamController.error(
            new UpstreamError(
              reason,
              `Upstream response body failed for indexer "${indexer.name}": ${reason}`,
              { indexer: indexer.name },
            ),
          );
          return;
        }
        if (result.done) {
          finish(manualRedirect ? "error" : "success");
          streamController.close();
          return;
        }
        streamController.enqueue(result.value);
      } catch {
        const timedOutNow = timedOut;
        const reason: UpstreamErrorReason = timedOutNow ? "timeout" : "network";
        const callerCancelled = !timedOutNow && callerAborted;
        streamAbortReason = reason;
        finish(timedOutNow ? "timeout" : "error", reason, callerCancelled);
        logger.warn("upstream response body failed", {
          indexer: indexer.name,
          reason,
        });
        reader.cancel().catch(() => {});
        streamController.error(
          new UpstreamError(
            reason,
            `Upstream response body failed for indexer "${indexer.name}": ${reason}`,
            { indexer: indexer.name },
          ),
        );
      }
    },
    async cancel(cancelReason): Promise<void> {
      try {
        await reader.cancel(cancelReason);
      } catch {
        // Ignore cancel errors.
      }
      finish(manualRedirect ? "error" : "success");
    },
  });

  return {
    ok,
    status,
    body,
    headers: headersSnapshot,
    durationMs,
  };
}

export async function followRedirectsSafe(
  start: URL,
  indexer: ResolvedIndexer,
  opts: FollowRedirectsStandaloneOptions,
): Promise<RedirectResult> {
  const configuredOrigin = new URL(indexer.url);
  const maxRedirects = opts.max ?? 3;
  const timeoutMs = opts.timeoutMs ?? indexer.timeoutMs;

  const validateHop = (candidate: URL, response?: UpstreamResponse): void => {
    const context =
      response === undefined
        ? undefined
        : {
            status: response.status,
            contentType: response.headers.get("content-type") ?? undefined,
            elapsedMs: response.durationMs,
          };
    if (candidate.protocol !== "http:" && candidate.protocol !== "https:") {
      throw new RedirectError("Non-HTTP(S) redirect target rejected", context);
    }
    if (!isTrustedUpstreamUrl(candidate, configuredOrigin, indexer.grabHosts)) {
      throw new RedirectError("Cross-origin redirect target rejected", context);
    }
  };

  let current = new URL(start.href);
  validateHop(current);

  let redirects = 0;
  while (true) {
    const response = await opts.fetchIndexer(indexer, current, {
      timeoutMs,
      signal: opts.signal,
      redirect: "manual",
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (response.body) {
        await response.body.cancel().catch(() => {});
      }
      const context = {
        status: response.status,
        contentType: response.headers.get("content-type") ?? undefined,
        elapsedMs: response.durationMs,
      };
      if (!location) {
        throw new RedirectError("Redirect response missing Location header", context);
      }
      redirects += 1;
      if (redirects > maxRedirects) {
        throw new RedirectError("Too many redirects", context);
      }
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw new RedirectError("Invalid redirect location", context);
      }
      validateHop(next, response);
      current = next;
      continue;
    }

    if (!response.ok) {
      if (response.body) {
        await response.body.cancel().catch(() => {});
      }
      throw new UpstreamError(
        "http_status",
        `Upstream indexer "${indexer.name}" returned HTTP ${response.status}`,
        {
          indexer: indexer.name,
          status: response.status,
          contentType: response.headers.get("content-type") ?? undefined,
          durationMs: response.durationMs,
        },
      );
    }

    return { response, url: current };
  }
}

export function createUpstreamClient(deps: UpstreamClientDeps): UpstreamClient {
  return {
    fetchIndexer(indexer, url, opts) {
      return executeFetch(deps, indexer, url, opts);
    },
    followRedirectsSafe(start, indexer, opts = {}) {
      return followRedirectsSafe(start, indexer, {
        ...opts,
        fetchIndexer: (targetIndexer, url, fetchOpts) =>
          executeFetch(deps, targetIndexer, url, fetchOpts),
      });
    },
  };
}
