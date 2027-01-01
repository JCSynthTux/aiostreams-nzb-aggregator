import type { ResolvedIndexer } from "./config";
import {
  buildEasynewsQuery,
  createEasynewsClient,
  decodeEasynewsReference,
  EASYNEWS_SERVICE_ORIGIN,
  type EasynewsEpisodeFilter,
  EasynewsError,
  type EasynewsFetch,
  type EasynewsNzbItem,
  type EasynewsSearchResponse,
  easynewsItemTitle,
  encodeEasynewsReference,
  parseEasynewsEpisodeFilter,
  titleMatchesEpisode,
} from "./easynews";
import { createGrabService, quotaExceededDescription, sanitizeFilename } from "./grab";
import { sanitizeUpstreamDetail } from "./logger";
import type { UpstreamErrorReason } from "./metrics";
import {
  errorXml,
  type MappedItem,
  mapItemWithOutcome,
  type ParsedItem,
  type ReferenceGrabUrlBuilder,
} from "./newznab";
import type {
  IndexerOutcomeQuota,
  IndexerOutcomeReason,
  IndexerOutcomeStatus,
  ProviderGrabRequest,
  ProviderGrabResult,
  ProviderRuntimeDeps,
  ProviderSearchContext,
  ProviderSearchRequest,
  ProviderSearchResult,
  UpstreamProvider,
} from "./provider";
import { type QuotaDecision, quotaLimitLabel } from "./quota";

const DEFAULT_EASYNEWS_SETTINGS = {
  pageSize: 1000,
  maxPages: 3,
  concurrency: 1,
  maxConsecutiveFailures: 3,
} as const;

const STOPPED_OUTCOME_REASON = "provider_stopped" satisfies IndexerOutcomeReason;

class EasynewsStoppedError extends Error {
  readonly reason = STOPPED_OUTCOME_REASON;

  constructor() {
    super("EasyNews provider is stopped after repeated authentication or allowance failures");
    this.name = "EasynewsStoppedError";
  }
}

export interface EasynewsProviderOptions {
  fetch?: EasynewsFetch;
}

interface AccountSlotWaiter {
  settled: boolean;
  grant: () => void;
}

interface AccountLimiter {
  limit: number;
  active: number;
  waiters: AccountSlotWaiter[];
}

// The semaphore is per process and keyed by the EasyNews account credentials
// so two indexers sharing one account share its concurrency limit.
const accountLimiters = new Map<string, AccountLimiter>();

// The effective concurrency limit for one EasyNews account is the HIGHEST
// concurrency configured among the indexers sharing that account, so the
// operator's highest setting is honoured and a shared account is never
// silently clamped to a sibling indexer's lower value. The limit only rises.
function accountLimiterFor(accountKey: string, limit: number): AccountLimiter {
  let limiter = accountLimiters.get(accountKey);
  if (limiter === undefined) {
    limiter = { limit, active: 0, waiters: [] };
    accountLimiters.set(accountKey, limiter);
  } else if (limit > limiter.limit) {
    limiter.limit = limit;
    grantWaiters(limiter);
  }
  return limiter;
}

type SlotAcquireResult =
  { ok: true; release: () => void } | { ok: false; reason: "timeout" | "aborted" };

function grantWaiters(limiter: AccountLimiter): void {
  while (limiter.active < limiter.limit && limiter.waiters.length > 0) {
    const waiter = limiter.waiters.shift();
    if (waiter === undefined) {
      break;
    }
    if (waiter.settled) {
      continue;
    }
    waiter.grant();
  }
}

function releaseAccountSlot(limiter: AccountLimiter): void {
  limiter.active = Math.max(0, limiter.active - 1);
  grantWaiters(limiter);
}

async function acquireAccountSlot(
  limiter: AccountLimiter,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<SlotAcquireResult> {
  if (signal?.aborted) {
    return { ok: false, reason: "aborted" };
  }
  if (limiter.active < limiter.limit) {
    limiter.active += 1;
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) {
          return;
        }
        released = true;
        releaseAccountSlot(limiter);
      },
    };
  }
  if (timeoutMs <= 0) {
    return { ok: false, reason: "timeout" };
  }
  return await new Promise<SlotAcquireResult>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settleFailure = (reason: "timeout" | "aborted"): void => {
      if (settled) {
        return;
      }
      settled = true;
      waiter.settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      signal?.removeEventListener("abort", onAbort);
      const index = limiter.waiters.indexOf(waiter);
      if (index >= 0) {
        limiter.waiters.splice(index, 1);
      }
      resolve({ ok: false, reason });
    };
    const onAbort = (): void => settleFailure("aborted");
    const waiter: AccountSlotWaiter = {
      settled: false,
      grant: () => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        signal?.removeEventListener("abort", onAbort);
        limiter.active += 1;
        let released = false;
        resolve({
          ok: true,
          release: () => {
            if (released) {
              return;
            }
            released = true;
            releaseAccountSlot(limiter);
          },
        });
      },
    };
    if (signal !== undefined) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    limiter.waiters.push(waiter);
    timer = setTimeout(() => settleFailure("timeout"), Math.max(1, Math.ceil(timeoutMs)));
  });
}

function pageReportsMore(
  page: number,
  response: EasynewsSearchResponse,
  fetchedRaw: number,
  pageSize: number,
): boolean {
  if (response.rawCount === 0 || response.rows.length === 0) {
    return false;
  }
  if (response.numPages !== undefined) {
    return page < response.numPages;
  }
  if (response.results !== undefined) {
    return fetchedRaw < response.results;
  }
  return response.rawCount >= pageSize;
}

export function createEasynewsProvider(
  indexer: ResolvedIndexer,
  deps: ProviderRuntimeDeps,
  options: EasynewsProviderOptions = {},
): UpstreamProvider {
  const { config, metrics, logger, upstream, quotas } = deps;
  const settings = indexer.easynews ?? DEFAULT_EASYNEWS_SETTINGS;
  const nowMs = (): number => (deps.now ? deps.now() : Date.now());
  const secrets = [indexer.username ?? "", indexer.password ?? ""];
  const client = createEasynewsClient({
    username: indexer.username ?? "",
    password: indexer.password ?? "",
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    observer: { metrics, indexer: indexer.name, ...(deps.now ? { now: deps.now } : {}) },
    userAgent: indexer.userAgent,
    baseUrl: indexer.url,
    ...(indexer.proxyUrl !== undefined ? { proxyUrl: indexer.proxyUrl } : {}),
    allowedOrigins: [EASYNEWS_SERVICE_ORIGIN],
  });
  const grabService = createGrabService({
    config,
    metrics,
    logger,
    upstream,
    quotas,
    now: deps.now,
  });

  const accountKey = JSON.stringify([indexer.username ?? "", indexer.password ?? ""]);
  const limiter = accountLimiterFor(accountKey, settings.concurrency);
  const failureThreshold = Math.max(1, settings.maxConsecutiveFailures);
  let consecutiveAccountFailures = 0;
  let stopped = false;

  const stoppedError = (): EasynewsStoppedError => new EasynewsStoppedError();

  const tripBreaker = (trigger: "authentication" | "allowance"): void => {
    if (stopped) {
      return;
    }
    stopped = true;
    metrics.easynewsStopped.set(indexer.name, 1);
    const triggerDetail =
      trigger === "authentication"
        ? "repeated authentication failures (HTTP 401/403)"
        : "repeated allowance failures (empty EasyNews search responses)";
    logger.warn("easynews provider stopped", {
      indexer: indexer.name,
      trigger,
      detail: `EasyNews provider stopped for indexer "${indexer.name}" after ${consecutiveAccountFailures} consecutive ${triggerDetail}; threshold ${failureThreshold}`,
      consecutiveFailures: consecutiveAccountFailures,
      threshold: failureThreshold,
    });
  };

  const isAuthenticationFailure = (error: EasynewsError): boolean =>
    error.reason === "http_status" && (error.status === 401 || error.status === 403);

  const recordRequestOutcome = (outcome: { error?: unknown }): void => {
    if (stopped) {
      return;
    }
    const error = outcome.error;
    if (error instanceof EasynewsError && isAuthenticationFailure(error)) {
      consecutiveAccountFailures += 1;
      if (consecutiveAccountFailures >= failureThreshold) {
        tripBreaker("authentication");
      }
      return;
    }
    if (error instanceof EasynewsError && error.reason === "quota_exhausted") {
      consecutiveAccountFailures += 1;
      if (consecutiveAccountFailures >= failureThreshold) {
        tripBreaker("allowance");
      }
      return;
    }
    consecutiveAccountFailures = 0;
  };

  const runRequest = async <T>(
    timeoutMs: number,
    signal: AbortSignal | undefined,
    action: (remainingTimeoutMs: number) => Promise<T>,
  ): Promise<T> => {
    const deadline = nowMs() + Math.max(0, timeoutMs);
    const acquired = await acquireAccountSlot(limiter, Math.max(0, deadline - nowMs()), signal);
    if (!acquired.ok) {
      if (acquired.reason === "aborted") {
        throw new EasynewsError(
          "network",
          "EasyNews request aborted while waiting for a concurrency slot",
          { code: "slot_aborted", recorded: true },
        );
      }
      throw new EasynewsError("timeout", "Timed out waiting for an EasyNews concurrency slot", {
        code: "slot_timeout",
        recorded: false,
      });
    }
    try {
      if (stopped) {
        throw stoppedError();
      }
      const remainingTimeoutMs = Math.floor(deadline - nowMs());
      if (remainingTimeoutMs < 1) {
        throw new EasynewsError("timeout", "Timed out before an EasyNews request could start", {
          code: "slot_timeout",
          recorded: false,
        });
      }
      try {
        const result = await action(remainingTimeoutMs);
        recordRequestOutcome({});
        return result;
      } catch (error) {
        recordRequestOutcome({ error });
        throw error;
      }
    } finally {
      acquired.release();
    }
  };

  type PageResult =
    | { ok: true; response: EasynewsSearchResponse }
    | { ok: false; reason: IndexerOutcomeReason; quota?: IndexerOutcomeQuota };

  const errorDetail = (message: string): string => sanitizeUpstreamDetail(message, secrets, 200);

  const markApiQuotaExhausted = async (
    error: EasynewsError,
  ): Promise<IndexerOutcomeQuota | undefined> => {
    let quota: IndexerOutcomeQuota | undefined;
    if (quotas !== undefined) {
      const decision = await quotas.markExhausted(indexer.name, "api");
      if (decision !== null) {
        quota = {
          unit: decision.unit,
          used: decision.used,
          limit: quotaLimitLabel(decision.limit),
        };
      }
    }
    logger.warn("upstream quota exhausted", {
      indexer: indexer.name,
      reason: "quota_exhausted",
      ...(error.status !== undefined ? { status: error.status } : {}),
      ...(error.contentType !== undefined ? { contentType: error.contentType } : {}),
      ...(error.durationMs !== undefined ? { elapsedMs: error.durationMs } : {}),
      ...(quota !== undefined ? { quota } : {}),
    });
    return quota;
  };

  const fetchPage = async (
    query: string,
    page: number,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<PageResult> => {
    if (stopped) {
      return { ok: false, reason: STOPPED_OUTCOME_REASON };
    }
    if (quotas !== undefined) {
      const decision = await quotas.reserve(indexer.name, "api");
      if (decision !== null && !decision.allowed) {
        return {
          ok: false,
          reason: "quota_api",
          quota: {
            unit: decision.unit,
            used: decision.used,
            limit: quotaLimitLabel(decision.limit),
          },
        };
      }
    }
    try {
      const response = await runRequest(timeoutMs, signal, (remainingTimeoutMs) =>
        client.search({
          query,
          mode: "gps",
          pageSize: settings.pageSize,
          page,
          timeoutMs: remainingTimeoutMs,
          ...(signal !== undefined ? { signal } : {}),
        }),
      );
      return { ok: true, response };
    } catch (error) {
      if (error instanceof EasynewsStoppedError) {
        return { ok: false, reason: STOPPED_OUTCOME_REASON };
      }
      if (error instanceof EasynewsError) {
        if (!error.recorded) {
          metrics.indexerErrorsTotal.inc(indexer.name, error.reason);
        }
        if (error.reason === "quota_exhausted") {
          const quota = await markApiQuotaExhausted(error);
          return {
            ok: false,
            reason: error.reason,
            ...(quota !== undefined ? { quota } : {}),
          };
        }
        logger.warn("upstream search failed", {
          indexer: indexer.name,
          reason: error.reason,
          ...(error.status !== undefined ? { status: error.status } : {}),
          ...(error.contentType !== undefined ? { contentType: error.contentType } : {}),
          ...(error.durationMs !== undefined ? { elapsedMs: error.durationMs } : {}),
          detail: errorDetail(error.message),
        });
        return { ok: false, reason: error.reason };
      }
      metrics.indexerErrorsTotal.inc(indexer.name, "network");
      logger.warn("upstream search failed", {
        indexer: indexer.name,
        reason: "network",
        detail: errorDetail(error instanceof Error ? error.message : "Unknown upstream error"),
      });
      return { ok: false, reason: "network" };
    }
  };

  const mapResponseRows = (
    response: EasynewsSearchResponse,
    request: ProviderSearchRequest,
    ctx: ProviderSearchContext,
    episodeFilter: EasynewsEpisodeFilter,
  ): { items: MappedItem[]; dropped: number; rejectedReferences: number } => {
    const items: MappedItem[] = [];
    let dropped = 0;
    let rejectedReferences = 0;
    const referenceGrabUrlBuilder: ReferenceGrabUrlBuilder = ({
      indexer: targetIndexer,
      reference,
    }) =>
      grabService.buildEnclosureUrl({
        indexer: targetIndexer,
        publicOrigin: ctx.publicOrigin,
        callerKey: ctx.callerKey,
        target: { kind: "reference", reference },
      });
    for (const row of response.rows) {
      const title = easynewsItemTitle(row);
      if (!titleMatchesEpisode(title, episodeFilter)) {
        dropped += 1;
        continue;
      }
      const reference = encodeEasynewsReference({
        hash: row.hash,
        filename: row.filename,
        extension: row.extension,
        sig: row.sig,
      });
      if (decodeEasynewsReference(reference) === undefined) {
        rejectedReferences += 1;
        continue;
      }
      const sizeText = row.sizeBytes !== undefined ? String(row.sizeBytes) : row.sizeDisplay;
      const parsed: ParsedItem = {
        title,
        guid: row.hash,
        ...(row.pubDate !== undefined ? { pubDate: row.pubDate } : {}),
        ...(sizeText !== undefined ? { size: sizeText } : {}),
        enclosure: {
          type: "application/x-nzb",
          ...(sizeText !== undefined ? { length: sizeText } : {}),
        },
        attrs: [],
      };
      const outcome = mapItemWithOutcome(parsed, {
        indexer,
        downloadReference: reference,
        referenceGrabUrlBuilder,
        languageInference: {
          enabled: config.aggregator.languageInference.enabled,
          minConfidence: config.aggregator.languageInference.minConfidence,
          kind: request.kind,
        },
        titleNormalisation: {
          enabled: config.aggregator.titleNormalisation.enabled,
          kind: request.kind,
        },
      });
      if (outcome.item === null) {
        if (outcome.dropReason === "reference") {
          rejectedReferences += 1;
        } else {
          dropped += 1;
        }
      } else {
        items.push(outcome.item);
      }
    }
    return { items, dropped, rejectedReferences };
  };

  const search = async (
    request: ProviderSearchRequest,
    ctx: ProviderSearchContext,
  ): Promise<ProviderSearchResult> => {
    if (stopped) {
      return {
        items: [],
        status: "error",
        fetchedPages: 0,
        reason: STOPPED_OUTCOME_REASON,
      };
    }
    const query = buildEasynewsQuery(request.terms);
    if (query.length === 0) {
      logger.warn("upstream search failed", {
        indexer: indexer.name,
        reason: "invalid_response",
        detail: "EasyNews search has no query terms",
      });
      return { items: [], status: "error", fetchedPages: 0, reason: "invalid_response" };
    }

    const effectivePageLimit = Math.min(settings.maxPages, config.aggregator.maxUpstreamPages);
    const windowEnd = request.upstreamLimit;
    const indexerDeadline = ctx.startedAt + indexer.timeoutMs;
    const episodeFilter = parseEasynewsEpisodeFilter(request.terms);
    let pages = 0;
    let rawFetched = 0;
    let droppedTotal = 0;
    let rejectedTotal = 0;
    let items: MappedItem[] = [];
    let upstreamTotal: number | undefined;
    let status: IndexerOutcomeStatus = "success";
    let reason: IndexerOutcomeReason | undefined;
    let quota: IndexerOutcomeQuota | undefined;

    const first = await fetchPage(query, 1, indexer.timeoutMs, ctx.signal);
    if (!first.ok) {
      const firstStatus: IndexerOutcomeStatus = first.reason === "quota_api" ? "skipped" : "error";
      return {
        items: [],
        status: firstStatus,
        fetchedPages: 0,
        reason: first.reason,
        ...(first.quota !== undefined ? { quota: first.quota } : {}),
      };
    }

    pages = 1;
    const firstMapped = mapResponseRows(first.response, request, ctx, episodeFilter);
    rawFetched = first.response.rawCount;
    metrics.searchResultsTotal.inc(indexer.name, first.response.rawCount);
    items = firstMapped.items;
    droppedTotal = first.response.droppedRows + firstMapped.dropped;
    rejectedTotal = firstMapped.rejectedReferences;
    if (first.response.results !== undefined) {
      upstreamTotal = first.response.results;
    }
    let moreUpstream = pageReportsMore(1, first.response, rawFetched, settings.pageSize);

    while (items.length < windowEnd && pages < effectivePageLimit && moreUpstream) {
      const cycleNow = nowMs();
      const timeoutMs = Math.floor(
        Math.min(indexerDeadline - cycleNow, ctx.pagingDeadline - cycleNow),
      );
      if (timeoutMs < 1) {
        break;
      }
      const nextPage = pages + 1;
      const result = await fetchPage(query, nextPage, timeoutMs, ctx.signal);
      if (!result.ok) {
        if (
          result.reason === "quota_api" ||
          result.reason === "quota_exhausted" ||
          result.reason === "provider_stopped"
        ) {
          status = "partial";
          reason = result.reason;
          quota = result.quota;
        }
        break;
      }
      pages = nextPage;
      rawFetched += result.response.rawCount;
      metrics.searchResultsTotal.inc(indexer.name, result.response.rawCount);
      if (result.response.results !== undefined) {
        upstreamTotal = result.response.results;
      }
      const mapped = mapResponseRows(result.response, request, ctx, episodeFilter);
      items.push(...mapped.items);
      droppedTotal += result.response.droppedRows + mapped.dropped;
      rejectedTotal += mapped.rejectedReferences;
      moreUpstream = pageReportsMore(nextPage, result.response, rawFetched, settings.pageSize);
    }

    if (droppedTotal > 0) {
      metrics.easynewsRowsDroppedTotal.inc(indexer.name, droppedTotal);
      logger.warn("upstream search items dropped", {
        indexer: indexer.name,
        dropped: droppedTotal,
      });
    }

    const remainingUpstream =
      upstreamTotal !== undefined ? Math.max(0, upstreamTotal - rawFetched) : 0;
    if (status === "partial") {
      return {
        items,
        status,
        fetchedPages: pages,
        partial: true,
        reason: reason ?? "quota_api",
        ...(upstreamTotal !== undefined ? { upstreamTotal } : {}),
        ...(quota !== undefined ? { quota } : {}),
        ...(rejectedTotal > 0 ? { rejectedReferences: { count: rejectedTotal } } : {}),
        remainingUpstream,
      };
    }
    const partial = moreUpstream;
    return {
      items,
      status: "success",
      fetchedPages: pages,
      ...(upstreamTotal !== undefined ? { upstreamTotal } : {}),
      ...(partial ? { partial: true } : {}),
      ...(rejectedTotal > 0 ? { rejectedReferences: { count: rejectedTotal } } : {}),
      remainingUpstream,
    };
  };

  const reserveGrabQuota = async (
    unit: "api" | "nzb",
  ): Promise<{ ok: true } | { ok: false; decision: QuotaDecision }> => {
    if (quotas === undefined) {
      return { ok: true };
    }
    const decision = await quotas.reserve(indexer.name, unit);
    if (decision === null || decision.allowed) {
      return { ok: true };
    }
    return { ok: false, decision };
  };

  const quotaFailure = (unit: "api" | "nzb", decision: QuotaDecision): ProviderGrabResult => {
    logger.warn("indexer quota exceeded", {
      indexer: indexer.name,
      unit: decision.unit,
      used: decision.used,
      limit: quotaLimitLabel(decision.limit),
      resetsAt: decision.resetsAt,
    });
    return {
      ok: false,
      status: 200,
      errorXml: errorXml(900, quotaExceededDescription(unit, decision)),
    };
  };

  const referenceFailure = (detail: string, startedAt: number): ProviderGrabResult => {
    metrics.indexerErrorsTotal.inc(indexer.name, "invalid_response");
    logger.warn("grab failed", {
      indexer: indexer.name,
      reason: "invalid_response",
      elapsedMs: Math.max(0, nowMs() - startedAt),
      detail: errorDetail(detail),
    });
    return {
      ok: false,
      status: 500,
      errorXml: errorXml(900, "Upstream grab failed"),
    };
  };

  const stoppedGrabFailure = (startedAt: number): ProviderGrabResult => {
    logger.warn("grab failed", {
      indexer: indexer.name,
      reason: STOPPED_OUTCOME_REASON,
      elapsedMs: Math.max(0, nowMs() - startedAt),
      detail: "EasyNews provider is stopped after repeated failures",
    });
    return {
      ok: false,
      status: 500,
      errorXml: errorXml(900, "Upstream grab failed"),
    };
  };

  const grabFailure = (error: unknown, startedAt: number): ProviderGrabResult => {
    if (error instanceof EasynewsStoppedError) {
      return stoppedGrabFailure(startedAt);
    }
    const reason: UpstreamErrorReason = error instanceof EasynewsError ? error.reason : "network";
    const recorded = error instanceof EasynewsError && error.recorded;
    if (!recorded) {
      metrics.indexerErrorsTotal.inc(indexer.name, reason);
    }
    logger.warn("grab failed", {
      indexer: indexer.name,
      reason,
      ...(error instanceof EasynewsError && error.status !== undefined
        ? { status: error.status }
        : {}),
      ...(error instanceof EasynewsError && error.contentType !== undefined
        ? { contentType: error.contentType }
        : {}),
      elapsedMs:
        error instanceof EasynewsError && error.durationMs !== undefined
          ? error.durationMs
          : Math.max(0, nowMs() - startedAt),
      detail: errorDetail(error instanceof Error ? error.message : "Unknown grab failure"),
    });
    return {
      ok: false,
      status: 500,
      errorXml: errorXml(900, "Upstream grab failed"),
    };
  };

  const isStaleNzbError = (error: unknown): boolean =>
    error instanceof EasynewsError &&
    error.reason === "http_status" &&
    (error.status === 404 || error.status === 410);

  type RefreshOutcome =
    | { ok: true; item: EasynewsNzbItem }
    | { ok: false; kind: "quota"; decision: QuotaDecision }
    | { ok: false; kind: "stopped" }
    | { ok: false; kind: "error"; error: unknown }
    | { ok: false; kind: "not_found" };

  const refreshReference = async (
    current: EasynewsNzbItem,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<RefreshOutcome> => {
    if (stopped) {
      return { ok: false, kind: "stopped" };
    }
    const reservation = await reserveGrabQuota("api");
    if (!reservation.ok) {
      return { ok: false, kind: "quota", decision: reservation.decision };
    }
    try {
      const query = buildEasynewsQuery({ q: `${current.filename}${current.extension}` });
      const response = await runRequest(timeoutMs, signal, (remainingTimeoutMs) =>
        client.search({
          query,
          mode: "fil",
          pageSize: settings.pageSize,
          page: 1,
          timeoutMs: remainingTimeoutMs,
          ...(signal !== undefined ? { signal } : {}),
        }),
      );
      const match = response.rows.find((row) => row.hash === current.hash);
      if (match === undefined) {
        return { ok: false, kind: "not_found" };
      }
      return {
        ok: true,
        item: {
          hash: match.hash,
          filename: match.filename,
          extension: match.extension,
          sig: match.sig,
        },
      };
    } catch (error) {
      if (error instanceof EasynewsStoppedError) {
        return { ok: false, kind: "stopped" };
      }
      if (error instanceof EasynewsError && error.reason === "quota_exhausted") {
        await markApiQuotaExhausted(error);
      }
      return { ok: false, kind: "error", error };
    }
  };

  const grab = async (request: ProviderGrabRequest): Promise<ProviderGrabResult> => {
    const startedAt = nowMs();
    if (stopped) {
      return stoppedGrabFailure(startedAt);
    }
    if (request.reference === undefined) {
      return referenceFailure("Missing download reference", startedAt);
    }
    let item = decodeEasynewsReference(request.reference);
    if (item === undefined) {
      return referenceFailure("Invalid download reference", startedAt);
    }
    const reservation = await reserveGrabQuota("nzb");
    if (!reservation.ok) {
      return quotaFailure("nzb", reservation.decision);
    }
    const remainingTimeoutMs = (): number =>
      Math.max(1, indexer.timeoutMs - Math.max(0, nowMs() - startedAt));
    const fetchNzb = (target: EasynewsNzbItem): Promise<Uint8Array> =>
      runRequest(remainingTimeoutMs(), request.signal, (remainingTimeout) =>
        client.fetchNzb({
          items: [target],
          timeoutMs: remainingTimeout,
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
        }),
      );

    let bytes: Uint8Array;
    try {
      bytes = await fetchNzb(item);
    } catch (error) {
      if (!isStaleNzbError(error)) {
        return grabFailure(error, startedAt);
      }
      const refreshed = await refreshReference(item, remainingTimeoutMs(), request.signal);
      if (!refreshed.ok) {
        if (refreshed.kind === "quota") {
          return quotaFailure("api", refreshed.decision);
        }
        if (refreshed.kind === "stopped") {
          return stoppedGrabFailure(startedAt);
        }
        if (refreshed.kind === "error") {
          return grabFailure(refreshed.error, startedAt);
        }
        return referenceFailure(
          "EasyNews download reference refresh found no matching item",
          startedAt,
        );
      }
      item = refreshed.item;
      try {
        bytes = await fetchNzb(item);
      } catch (retryError) {
        return grabFailure(retryError, startedAt);
      }
    }

    metrics.grabsTotal.inc(indexer.name);
    metrics.grabDurationSeconds.observe(indexer.name, Math.max(0, (nowMs() - startedAt) / 1000));
    const filename = sanitizeFilename(item.filename);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
    return {
      ok: true,
      status: 200,
      headers: {
        "Content-Type": "application/x-nzb",
        "Content-Disposition": `attachment; filename="${filename}"`,
      },
      body,
    };
  };

  return {
    indexer,
    supportsCategories: false,
    usesNewznabQueryParameters: false,
    achievableDepth(maxUpstreamPages: number): number {
      const pageCount = Math.min(settings.maxPages, maxUpstreamPages);
      return settings.pageSize * pageCount;
    },
    search,
    grab,
  };
}
