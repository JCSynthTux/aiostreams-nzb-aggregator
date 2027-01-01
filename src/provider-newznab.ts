import type { ResolvedIndexer } from "./config";
import { createGrabService } from "./grab";
import { sanitizeUpstreamDetail } from "./logger";
import type { UpstreamErrorReason } from "./metrics";
import {
  InvalidResponseError,
  isQuotaExhaustedNewznabError,
  type MappedItem,
  mapItemWithOutcome,
  type ParsedUpstreamRss,
  parseUpstreamRssWithMeta,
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
  SearchParams,
  UpstreamProvider,
} from "./provider";
import { quotaLimitLabel } from "./quota";
import { RedirectError, UpstreamError } from "./upstream-client";

export const MAX_UPSTREAM_BODY_BYTES = 32 * 1024 * 1024;

export class SearchParamError extends Error {
  readonly code = 200;

  constructor(message: string) {
    super(message);
    this.name = "SearchParamError";
  }
}

export interface NormalizedPagination {
  offset: number;
  limit: number;
  upstreamLimit: number;
  skipUpstream: boolean;
}

export interface BuildUpstreamQueryOptions {
  maxResults: number;
  defaultCats: string;
  upstreamLimit?: number;
  offset?: number;
}

const FORWARDED_PARAMETERS = ["q", "imdbid", "tmdbid", "tvdbid", "season", "ep", "year"] as const;
const AUTH_OR_QUOTA_ERROR_CODES = new Set(["100", "101", "102", "403", "429", "500", "501"]);

export function resolveSearchType(t: string | undefined): "movie" | "tvsearch" | "search" {
  const trimmed = t?.trim();
  if (trimmed === "movie") {
    return "movie";
  }
  if (trimmed === "tvsearch") {
    return "tvsearch";
  }
  return "search";
}

function parseNonNegativeInteger(
  name: "limit" | "offset",
  raw: string | number | undefined,
  fallback: number,
): number {
  if (raw === undefined) {
    return fallback;
  }
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw < 0) {
      throw new SearchParamError(`Invalid ${name} parameter`);
    }
    return raw;
  }
  if (!/^\d+$/u.test(raw)) {
    throw new SearchParamError(`Invalid ${name} parameter`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new SearchParamError(`Invalid ${name} parameter`);
  }
  return value;
}

export function normalizePagination(
  params: Pick<SearchParams, "limit" | "offset">,
  maxResults: number,
): NormalizedPagination {
  const offset = parseNonNegativeInteger("offset", params.offset, 0);
  const requestedLimit = parseNonNegativeInteger("limit", params.limit, 100);

  if (offset >= maxResults) {
    return { offset, limit: 0, upstreamLimit: 0, skipUpstream: true };
  }

  const limit = Math.min(requestedLimit, maxResults - offset);
  const upstreamLimit = Math.min(offset + limit, maxResults);
  return { offset, limit, upstreamLimit, skipUpstream: false };
}

function resolveEffectiveCat(
  params: SearchParams,
  indexer: Pick<ResolvedIndexer, "catMode" | "catMap">,
  defaultCats: string,
): string | undefined {
  if (indexer.catMode === "strip") {
    return undefined;
  }
  const rawCat = params.cat;
  const effective = rawCat !== undefined && rawCat.trim().length > 0 ? rawCat : defaultCats;
  if (!indexer.catMap) {
    return effective;
  }
  return effective
    .split(",")
    .map((code) => code.trim())
    .filter((code) => code.length > 0)
    .map((code) => indexer.catMap?.[code] ?? code)
    .join(",");
}

export function buildUpstreamQuery(
  params: SearchParams,
  indexer: Pick<ResolvedIndexer, "catMode" | "catMap">,
  options: BuildUpstreamQueryOptions,
): URLSearchParams {
  const upstreamLimit =
    options.upstreamLimit ?? normalizePagination(params, options.maxResults).upstreamLimit;
  const query = new URLSearchParams();
  query.set("t", resolveSearchType(params.t));

  for (const key of FORWARDED_PARAMETERS) {
    const value = params[key];
    if (value !== undefined && value.length > 0) {
      query.set(key, String(value));
    }
  }

  const cat = resolveEffectiveCat(params, indexer, options.defaultCats);
  if (cat !== undefined && cat.length > 0) {
    query.set("cat", cat);
  }

  query.set("extended", "1");
  query.set("limit", String(upstreamLimit));
  query.set("offset", String(options.offset ?? 0));
  return query;
}

export function buildUpstreamUrl(
  params: SearchParams,
  indexer: ResolvedIndexer,
  options: BuildUpstreamQueryOptions,
): URL {
  const url = new URL(`${indexer.url}${indexer.apiPath}`);
  url.search = buildUpstreamQuery(params, indexer, options).toString();
  return url;
}

function buildEnclosureUrl(publicOrigin: string, callerKey: string, token: string): string {
  const base = publicOrigin.replace(/\/+$/u, "");
  const encodedToken = encodeURIComponent(token);
  return `${base}/api?t=get&guid=${encodedToken}&id=${encodedToken}&apikey=${encodeURIComponent(callerKey)}`;
}

interface BodyReadResult {
  text: string;
  bytes: number;
}

async function readBodyText(body: ReadableStream<Uint8Array>): Promise<BodyReadResult> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      totalBytes += value.byteLength;
      if (totalBytes > MAX_UPSTREAM_BODY_BYTES) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel errors on an already errored stream.
        }
        throw new InvalidResponseError("Upstream response body exceeds size limit", {
          code: "body_too_large",
          bodyBytes: totalBytes,
        });
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return { text: chunks.join(""), bytes: totalBytes };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors on an already errored stream.
    }
  }
}

function declaredContentLengthTooLarge(headers: Headers): boolean {
  const raw = headers.get("content-length");
  if (raw === null) {
    return false;
  }
  const declared = Number(raw);
  return Number.isFinite(declared) && declared > MAX_UPSTREAM_BODY_BYTES;
}

function pageHasMore(
  rawCount: number,
  total: number | undefined,
  offset: number,
  limit: number,
): boolean {
  if (limit <= 0 || rawCount < limit) {
    return false;
  }
  if (total !== undefined && offset + limit >= total) {
    return false;
  }
  return true;
}

export function createNewznabProvider(
  indexer: ResolvedIndexer,
  deps: ProviderRuntimeDeps,
): UpstreamProvider {
  const { config, metrics, logger, upstream, quotas } = deps;
  const nowMs = (): number => (deps.now ? deps.now() : Date.now());
  const grabService = createGrabService({
    config,
    metrics,
    logger,
    upstream,
    quotas,
    now: deps.now,
  });

  type PageResult =
    | {
        ok: true;
        items: MappedItem[];
        rawCount: number;
        total?: number;
        offset?: number;
      }
    | {
        ok: false;
        reason: IndexerOutcomeReason;
        quota?: IndexerOutcomeQuota;
      };

  const fetchPage = async (
    queryParams: SearchParams,
    ctx: ProviderSearchContext,
    kind: SearchParams["kind"],
    pageOffset: number,
    pageLimit: number,
    timeoutMs: number,
  ): Promise<PageResult> => {
    const failure = (reason: IndexerOutcomeReason, quota?: IndexerOutcomeQuota): PageResult => ({
      ok: false,
      reason,
      ...(quota !== undefined ? { quota } : {}),
    });
    const pageStartedAt = nowMs();
    let responseStatus: number | null = null;
    let responseContentType: string | null = null;
    let responseBodyBytes = 0;
    const elapsedMs = (): number => Math.max(0, nowMs() - pageStartedAt);
    const responseFields = () => ({
      status: responseStatus,
      contentType: responseContentType,
      bodyBytes: responseBodyBytes,
      elapsedMs: elapsedMs(),
    });
    const logInvalidResponse = (error: InvalidResponseError, bodyText?: string): void => {
      metrics.indexerErrorsTotal.inc(indexer.name, "invalid_response");
      const secrets = [indexer.apiKey];
      const description = sanitizeUpstreamDetail(error.description, secrets);
      const message = sanitizeUpstreamDetail(error.message, secrets);
      const preview = bodyText === undefined ? "" : sanitizeUpstreamDetail(bodyText, secrets);
      const detail = error.newznabError
        ? sanitizeUpstreamDetail(`Newznab error ${error.code}: ${description}`, secrets, 200)
        : preview.length > 0
          ? sanitizeUpstreamDetail(`${message}: ${preview}`, secrets, 200)
          : sanitizeUpstreamDetail(message, secrets, 200);
      const rejected = error.newznabError && AUTH_OR_QUOTA_ERROR_CODES.has(error.code);
      logger.warn(rejected ? "upstream rejected request" : "upstream search response invalid", {
        indexer: indexer.name,
        reason: "invalid_response",
        ...responseFields(),
        detail,
        ...(error.newznabError
          ? { upstreamCode: error.code, upstreamDescription: description }
          : {}),
      });
    };

    const markInBandQuota = async (
      code: string,
      description: string,
      countError: boolean,
    ): Promise<PageResult> => {
      const secrets = [indexer.apiKey];
      const safeDescription = sanitizeUpstreamDetail(description, secrets);
      const decision = quotas ? await quotas.markExhausted(indexer.name, "api") : null;
      if (countError) {
        metrics.indexerErrorsTotal.inc(indexer.name, "quota_exhausted");
      }
      const quota =
        decision !== null
          ? {
              unit: decision.unit,
              used: decision.used,
              limit: quotaLimitLabel(decision.limit),
            }
          : undefined;
      logger.warn("upstream quota exhausted", {
        indexer: indexer.name,
        reason: "quota_exhausted",
        ...responseFields(),
        upstreamCode: code,
        upstreamDescription: safeDescription,
        ...(decision !== null && !Number.isFinite(decision.limit)
          ? { configured: "unlimited" }
          : {}),
        ...(quota !== undefined ? { quota } : {}),
      });
      return failure("quota_exhausted", quota);
    };

    let url: URL;
    try {
      url = buildUpstreamUrl(queryParams, indexer, {
        maxResults: config.aggregator.maxResults,
        defaultCats: config.aggregator.defaultCats,
        upstreamLimit: pageLimit,
        offset: pageOffset,
      });
    } catch {
      logger.warn("upstream query build failed", {
        indexer: indexer.name,
        reason: "invalid_response",
      });
      return failure("invalid_response");
    }

    if (quotas) {
      const decision = await quotas.reserve(indexer.name, "api");
      if (decision !== null && !decision.allowed) {
        return failure("quota_api", {
          unit: decision.unit,
          used: decision.used,
          limit: quotaLimitLabel(decision.limit),
        });
      }
    }

    try {
      const { response } = await upstream.followRedirectsSafe(url, indexer, {
        max: 3,
        timeoutMs,
        signal: ctx.signal,
      });
      responseStatus = response.status;
      responseContentType = response.headers.get("content-type");
      if (response.body === null) {
        metrics.indexerErrorsTotal.inc(indexer.name, "invalid_response");
        logger.warn("upstream search failed", {
          indexer: indexer.name,
          reason: "invalid_response",
          ...responseFields(),
          detail: "Upstream response had no body",
        });
        return failure("invalid_response");
      }
      if (declaredContentLengthTooLarge(response.headers)) {
        await response.body.cancel().catch(() => {});
        const rawLength = response.headers.get("content-length");
        const declared = rawLength === null ? 0 : Number(rawLength);
        responseBodyBytes = Number.isFinite(declared) && declared > 0 ? declared : 0;
        metrics.indexerErrorsTotal.inc(indexer.name, "invalid_response");
        logger.warn("upstream search response too large", {
          indexer: indexer.name,
          reason: "invalid_response",
          ...responseFields(),
          detail: "Upstream response body exceeds size limit",
        });
        return failure("invalid_response");
      }

      let xmlText: string;
      try {
        const bodyResult = await readBodyText(response.body);
        xmlText = bodyResult.text;
        responseBodyBytes = bodyResult.bytes;
      } catch (error) {
        if (error instanceof InvalidResponseError) {
          if (error.bodyBytes !== undefined) {
            responseBodyBytes = error.bodyBytes;
          }
          logInvalidResponse(error);
          return failure("invalid_response");
        }
        throw error;
      }
      let parsedResult: ParsedUpstreamRss;
      try {
        parsedResult = parseUpstreamRssWithMeta(xmlText);
      } catch (error) {
        if (error instanceof InvalidResponseError) {
          if (error.newznabError && isQuotaExhaustedNewznabError(error.code, error.description)) {
            return await markInBandQuota(error.code, error.description, true);
          }
          logInvalidResponse(error, xmlText);
          return failure("invalid_response");
        }
        logInvalidResponse(
          new InvalidResponseError("Unexpected parser failure", {
            code: "parse_error",
            description: "Unexpected parser failure",
          }),
          xmlText,
        );
        return failure("invalid_response");
      }

      const parsed = parsedResult.items;
      metrics.searchResultsTotal.inc(indexer.name, parsed.length);

      const mapped: MappedItem[] = [];
      let dropped = 0;
      let hostDropped = 0;
      let firstEnclosureHost: string | undefined;
      for (const parsedItem of parsed) {
        const outcome = mapItemWithOutcome(parsedItem, {
          indexer,
          grabUrlBuilder: ({ indexer: targetIndexer, url: targetUrl }) => {
            const token = grabService.signTarget({
              indexer: targetIndexer,
              url: targetUrl,
            });
            return buildEnclosureUrl(ctx.publicOrigin, ctx.callerKey, token);
          },
          languageInference: {
            enabled: config.aggregator.languageInference.enabled,
            minConfidence: config.aggregator.languageInference.minConfidence,
            kind: kind ?? "auto",
          },
          titleNormalisation: {
            enabled: config.aggregator.titleNormalisation.enabled,
            kind: kind ?? "auto",
          },
        });
        if (outcome.item === null) {
          if (outcome.dropReason === "host") {
            hostDropped += 1;
            if (firstEnclosureHost === undefined) {
              firstEnclosureHost = outcome.enclosureHost;
            }
          } else {
            dropped += 1;
          }
        } else {
          mapped.push(outcome.item);
        }
      }
      if (hostDropped > 0) {
        logger.warn("upstream search items dropped", {
          indexer: indexer.name,
          droppedItems: hostDropped,
          firstEnclosureHost: firstEnclosureHost ?? null,
        });
      }
      if (dropped > 0) {
        for (let count = 0; count < dropped; count += 1) {
          metrics.indexerErrorsTotal.inc(indexer.name, "invalid_response");
        }
        logger.warn("upstream search items dropped", {
          indexer: indexer.name,
          reason: "invalid_response",
          dropped,
        });
      }
      return {
        ok: true,
        items: mapped,
        rawCount: parsed.length,
        ...(parsedResult.total !== undefined ? { total: parsedResult.total } : {}),
        ...(parsedResult.offset !== undefined ? { offset: parsedResult.offset } : {}),
      };
    } catch (error) {
      let failureReason: UpstreamErrorReason;
      if (error instanceof RedirectError) {
        failureReason = "invalid_response";
        metrics.indexerErrorsTotal.inc(indexer.name, "invalid_response");
        logger.warn("upstream search failed", {
          indexer: indexer.name,
          reason: "invalid_response",
          ...responseFields(),
          status: error.status ?? responseStatus,
          contentType: error.contentType ?? responseContentType,
          elapsedMs: error.elapsedMs ?? elapsedMs(),
          detail: sanitizeUpstreamDetail(error.message, [indexer.apiKey]),
        });
      } else if (error instanceof InvalidResponseError) {
        failureReason = "invalid_response";
        logInvalidResponse(error);
      } else if (error instanceof UpstreamError) {
        if (error.reason === "http_status" && error.status === 429) {
          return await markInBandQuota("429", "HTTP 429 Too Many Requests", false);
        }
        failureReason = error.reason;
        logger.warn("upstream search failed", {
          indexer: indexer.name,
          reason: error.reason,
          ...responseFields(),
          status: error.status ?? responseStatus,
          contentType: error.contentType ?? responseContentType,
          elapsedMs: error.durationMs ?? elapsedMs(),
          detail: sanitizeUpstreamDetail(error.message, [indexer.apiKey]),
        });
      } else {
        failureReason = "network";
        metrics.indexerErrorsTotal.inc(indexer.name, "network");
        logger.warn("upstream search failed", {
          indexer: indexer.name,
          reason: "network",
          ...responseFields(),
          detail: sanitizeUpstreamDetail(
            error instanceof Error ? error.message : "Unknown upstream error",
            [indexer.apiKey],
          ),
        });
      }
      return failure(failureReason);
    }
  };

  const search = async (
    request: ProviderSearchRequest,
    ctx: ProviderSearchContext,
  ): Promise<ProviderSearchResult> => {
    const queryParams: SearchParams = {
      t: request.searchType,
      ...request.terms,
      ...(request.cat !== undefined ? { cat: request.cat } : {}),
      kind: request.kind,
    };
    const pageLimit = Math.min(
      request.upstreamLimit,
      indexer.maxUpstreamLimit ?? config.aggregator.maxResults,
    );
    const windowEnd = request.offset + request.limit;
    const indexerDeadline = ctx.startedAt + indexer.timeoutMs;
    let pages = 0;
    let rawFetched = 0;
    let items: MappedItem[] = [];
    let upstreamTotal: number | undefined;
    let status: IndexerOutcomeStatus = "success";
    let reason: IndexerOutcomeReason | undefined;
    let quota: IndexerOutcomeQuota | undefined;
    let moreUpstream = false;
    let blocked = false;
    let nextOffset = 0;

    const first = await fetchPage(queryParams, ctx, request.kind, 0, pageLimit, indexer.timeoutMs);
    if (!first.ok) {
      if (first.reason === "quota_api") {
        status = "skipped";
      } else {
        status = "error";
      }
      reason = first.reason;
      quota = first.quota;
      return {
        items: [],
        status,
        fetchedPages: 0,
        reason: reason ?? "network",
        ...(quota !== undefined ? { quota } : {}),
      };
    }
    pages = 1;
    rawFetched = first.rawCount;
    if (first.total !== undefined) {
      upstreamTotal = first.total;
    }
    items = first.items;
    nextOffset = pageLimit;
    moreUpstream = pageHasMore(first.rawCount, first.total, 0, pageLimit);

    const canPageMore = (now: number): boolean =>
      status === "success" &&
      moreUpstream &&
      !blocked &&
      pageLimit > 0 &&
      pages < config.aggregator.maxUpstreamPages &&
      indexerDeadline - now >= 1 &&
      ctx.pagingDeadline - now >= 1;

    while (items.length < windowEnd) {
      const cycleNow = nowMs();
      if (!canPageMore(cycleNow)) {
        break;
      }
      const attemptNow = nowMs();
      const timeoutMs = Math.floor(
        Math.min(indexerDeadline - attemptNow, ctx.pagingDeadline - attemptNow),
      );
      if (timeoutMs < 1) {
        break;
      }
      const offset = nextOffset;
      const limit = pageLimit;
      const result = await fetchPage(queryParams, ctx, request.kind, offset, limit, timeoutMs);
      if (!result.ok) {
        blocked = true;
        if (result.reason === "quota_api" || result.reason === "quota_exhausted") {
          status = "partial";
          reason = result.reason;
          quota = result.quota;
        }
        break;
      }
      pages += 1;
      rawFetched += result.rawCount;
      if (result.total !== undefined) {
        upstreamTotal = result.total;
      }
      items.push(...result.items);
      nextOffset = offset + limit;
      moreUpstream = pageHasMore(result.rawCount, result.total, offset, limit);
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
      remainingUpstream,
    };
  };

  return {
    indexer,
    supportsCategories: true,
    usesNewznabQueryParameters: true,
    achievableDepth(maxUpstreamPages: number): number {
      return (indexer.maxUpstreamLimit ?? config.aggregator.maxResults) * maxUpstreamPages;
    },
    search,
    grab(request: ProviderGrabRequest): Promise<ProviderGrabResult> {
      return grabService.handleGrab(request.token ?? request.reference ?? null, {
        signal: request.signal,
      });
    },
  };
}
