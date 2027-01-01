import type { ResolvedIndexer } from "./config";
import {
  buildEasynewsQuery,
  buildEasynewsReferenceUrl,
  createEasynewsClient,
  type EasynewsEpisodeFilter,
  EasynewsError,
  type EasynewsFetch,
  type EasynewsSearchResponse,
  parseEasynewsEpisodeFilter,
  titleMatchesEpisode,
} from "./easynews";
import { createGrabService } from "./grab";
import { sanitizeUpstreamDetail } from "./logger";
import {
  errorXml,
  type GrabUrlBuilder,
  type MappedItem,
  mapItemWithOutcome,
  type ParsedItem,
} from "./newznab";
import type {
  IndexerOutcomeQuota,
  IndexerOutcomeReason,
  IndexerOutcomeStatus,
  ProviderGrabResult,
  ProviderRuntimeDeps,
  ProviderSearchContext,
  ProviderSearchRequest,
  ProviderSearchResult,
  UpstreamProvider,
} from "./provider";
import { quotaLimitLabel } from "./quota";

const DEFAULT_EASYNEWS_SETTINGS = {
  pageSize: 1000,
  maxPages: 3,
  concurrency: 1,
  maxConsecutiveFailures: 3,
} as const;

export interface EasynewsProviderOptions {
  fetch?: EasynewsFetch;
}

function buildEnclosureUrl(publicOrigin: string, callerKey: string, token: string): string {
  const base = publicOrigin.replace(/\/+$/u, "");
  const encodedToken = encodeURIComponent(token);
  return `${base}/api?t=get&guid=${encodedToken}&id=${encodedToken}&apikey=${encodeURIComponent(callerKey)}`;
}

function pageReportsMore(
  page: number,
  response: EasynewsSearchResponse,
  fetchedRaw: number,
  pageSize: number,
): boolean {
  if (response.rawCount === 0) {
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
  });
  const grabService = createGrabService({
    config,
    metrics,
    logger,
    upstream,
    quotas,
    now: deps.now,
  });

  type PageResult =
    | { ok: true; response: EasynewsSearchResponse }
    | { ok: false; reason: IndexerOutcomeReason; quota?: IndexerOutcomeQuota };

  const errorDetail = (message: string): string => sanitizeUpstreamDetail(message, secrets, 200);

  const fetchPage = async (
    query: string,
    page: number,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<PageResult> => {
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
      const response = await client.search({
        query,
        mode: "gps",
        pageSize: settings.pageSize,
        page,
        timeoutMs,
        ...(signal !== undefined ? { signal } : {}),
      });
      return { ok: true, response };
    } catch (error) {
      if (error instanceof EasynewsError) {
        if (!error.recorded) {
          metrics.indexerErrorsTotal.inc(indexer.name, error.reason);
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
  ): { items: MappedItem[]; dropped: number } => {
    const items: MappedItem[] = [];
    let dropped = 0;
    const grabUrlBuilder: GrabUrlBuilder = ({ indexer: targetIndexer, url }) => {
      const token = grabService.signTarget({ indexer: targetIndexer, url });
      return buildEnclosureUrl(ctx.publicOrigin, ctx.callerKey, token);
    };
    for (const row of response.rows) {
      if (!titleMatchesEpisode(row.subject, episodeFilter)) {
        dropped += 1;
        continue;
      }
      const referenceUrl = buildEasynewsReferenceUrl({
        hash: row.hash,
        filename: row.filename,
        extension: row.extension,
        sig: row.sig,
      });
      const sizeText = row.sizeBytes !== undefined ? String(row.sizeBytes) : row.sizeDisplay;
      const parsed: ParsedItem = {
        title: row.subject,
        guid: row.hash,
        ...(row.pubDate !== undefined ? { pubDate: row.pubDate } : {}),
        ...(sizeText !== undefined ? { size: sizeText } : {}),
        enclosure: {
          url: referenceUrl.href,
          type: "application/x-nzb",
          ...(sizeText !== undefined ? { length: sizeText } : {}),
        },
        attrs: [],
      };
      const outcome = mapItemWithOutcome(parsed, {
        indexer,
        grabUrlBuilder,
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
        dropped += 1;
      } else {
        items.push(outcome.item);
      }
    }
    return { items, dropped };
  };

  const search = async (
    request: ProviderSearchRequest,
    ctx: ProviderSearchContext,
  ): Promise<ProviderSearchResult> => {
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
        if (result.reason === "quota_api" || result.reason === "quota_exhausted") {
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
    supportsCategories: false,
    usesNewznabQueryParameters: false,
    achievableDepth(maxUpstreamPages: number): number {
      const pageCount = Math.min(settings.maxPages, maxUpstreamPages);
      return settings.pageSize * pageCount;
    },
    search,
    grab(): Promise<ProviderGrabResult> {
      return Promise.resolve({
        ok: false,
        status: 500,
        errorXml: errorXml(900, "EasyNews grab is not available in this version"),
      });
    },
  };
}
