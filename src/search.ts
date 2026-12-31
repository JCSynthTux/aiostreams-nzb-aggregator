import type { ResolvedIndexer, RuntimeConfig } from "./config";
import { createGrabService } from "./grab";
import type { SearchKind } from "./language";
import { type Logger, sanitizeUpstreamDetail } from "./logger";
import type { AggregatorMetrics, UpstreamErrorReason } from "./metrics";
import {
  InvalidResponseError,
  isQuotaExhaustedNewznabError,
  type MappedItem,
  mapItemWithOutcome,
  type ParsedUpstreamRss,
  parseUpstreamRssWithMeta,
} from "./newznab";
import { type QuotaManager, quotaLimitLabel } from "./quota";
import type { QuotaUnit } from "./quota-window";
import { RedirectError, type UpstreamClient, UpstreamError } from "./upstream-client";

export const MAX_UPSTREAM_BODY_BYTES = 32 * 1024 * 1024;

export interface SearchParams {
  t?: string;
  q?: string;
  imdbid?: string;
  tmdbid?: string;
  tvdbid?: string;
  season?: string;
  ep?: string;
  year?: string;
  cat?: string;
  limit?: string | number;
  offset?: string | number;
  extended?: string;
  /** Media kind for language inference; set by the server route from `t`. */
  kind?: SearchKind;
}

export interface SearchContext {
  publicOrigin: string;
  callerKey: string;
  signal?: AbortSignal;
}

export type IndexerOutcomeStatus = "success" | "error" | "skipped" | "partial";
export type IndexerOutcomeReason = UpstreamErrorReason | "quota_api";

export interface IndexerOutcomeQuota {
  unit: QuotaUnit;
  used: number;
  limit: number | "unlimited";
}

export interface IndexerOutcome {
  indexer: string;
  status: IndexerOutcomeStatus;
  items: number;
  reason?: IndexerOutcomeReason;
  /** Upstream pages successfully fetched for this indexer in this search. */
  fetchedPages: number;
  /** Upstream `<newznab:response total>` when the indexer reported one. */
  upstreamTotal?: number;
  /** True when more upstream rows remained than were fetched (pages cap, budget, or later-page error). */
  partial?: boolean;
  /** Quota counters captured when an indexer is skipped or partially denied. */
  quota?: IndexerOutcomeQuota;
}

export interface SearchResult {
  items: MappedItem[];
  offset: number;
  total: number;
  outcomes: IndexerOutcome[];
}

export interface SearchServiceDeps {
  config: RuntimeConfig;
  metrics: AggregatorMetrics;
  logger: Logger;
  upstream: UpstreamClient;
  /** Optional quota manager; absent when no quotas are configured. */
  quotas?: QuotaManager;
  /** Returns milliseconds since the Unix epoch. */
  now?: () => number;
}

export interface SearchService {
  search(params: SearchParams, ctx: SearchContext): Promise<SearchResult>;
}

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
const SEARCH_TYPES = new Set(["movie", "tvsearch", "search"]);
const AUTH_OR_QUOTA_ERROR_CODES = new Set(["100", "101", "102", "403", "429", "500", "501"]);

function resolveSearchType(t: string | undefined): string {
  const trimmed = t?.trim();
  return trimmed !== undefined && SEARCH_TYPES.has(trimmed) ? trimmed : "search";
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

export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function normalizeUpstreamUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = "";
    parsed.password = "";
    parsed.hash = "";
    parsed.searchParams.delete("apikey");
    const entries = Array.from(parsed.searchParams.entries()).sort(
      ([aKey, aValue], [bKey, bValue]) => {
        if (aKey !== bKey) {
          return aKey < bKey ? -1 : 1;
        }
        if (aValue !== bValue) {
          return aValue < bValue ? -1 : 1;
        }
        return 0;
      },
    );
    const sorted = new URLSearchParams();
    for (const [key, value] of entries) {
      sorted.append(key, value);
    }
    parsed.search = sorted.toString();
    return parsed.href;
  } catch {
    return rawUrl.trim();
  }
}

function sizesWithinOnePercent(a: number | undefined, b: number | undefined): boolean {
  if (a === undefined || b === undefined) {
    return false;
  }
  const max = Math.max(a, b);
  if (max <= 0) {
    return a === b;
  }
  return Math.abs(a - b) <= 0.01 * max;
}

interface DecoratedItem {
  item: MappedItem;
  inputOrder: number;
  normalizedTitle: string;
  normalizedUpstreamUrl: string;
}

function decorate(item: MappedItem, inputOrder: number): DecoratedItem {
  return {
    item,
    inputOrder,
    normalizedTitle: normalizeTitle(item.title),
    normalizedUpstreamUrl: normalizeUpstreamUrl(item.upstreamUrl),
  };
}

function compareStrings(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

function compareWinner(a: DecoratedItem, b: DecoratedItem): number {
  if (a.item.indexerPriority !== b.item.indexerPriority) {
    return a.item.indexerPriority - b.item.indexerPriority;
  }
  const nameComparison = compareStrings(a.item.sourceIndexerName, b.item.sourceIndexerName);
  if (nameComparison !== 0) {
    return nameComparison;
  }
  return a.inputOrder - b.inputOrder;
}

class UnionFind {
  private readonly parent: number[];

  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, index) => index);
  }

  find(index: number): number {
    let current = index;
    while (this.parent[current] !== current) {
      this.parent[current] = this.parent[this.parent[current]];
      current = this.parent[current];
    }
    return current;
  }

  union(a: number, b: number): void {
    const rootA = this.find(a);
    const rootB = this.find(b);
    if (rootA !== rootB) {
      const [low, high] = rootA < rootB ? [rootA, rootB] : [rootB, rootA];
      this.parent[high] = low;
    }
  }
}

function isDuplicatePair(a: DecoratedItem, b: DecoratedItem): boolean {
  if (
    a.normalizedTitle.length > 0 &&
    a.normalizedTitle === b.normalizedTitle &&
    sizesWithinOnePercent(a.item.sizeBytes, b.item.sizeBytes)
  ) {
    return true;
  }
  if (a.item.upstreamGuid.length > 0 && a.item.upstreamGuid === b.item.upstreamGuid) {
    return true;
  }
  if (a.normalizedUpstreamUrl.length > 0 && a.normalizedUpstreamUrl === b.normalizedUpstreamUrl) {
    return true;
  }
  return false;
}

function deduplicateScope(items: DecoratedItem[]): DecoratedItem[] {
  if (items.length === 0) {
    return [];
  }
  const unionFind = new UnionFind(items.length);

  const titleGroups = new Map<string, number[]>();
  const guidGroups = new Map<string, number>();
  const urlGroups = new Map<string, number>();

  for (let index = 0; index < items.length; index += 1) {
    const entry = items[index];
    if (entry.normalizedTitle.length > 0) {
      const group = titleGroups.get(entry.normalizedTitle);
      if (group) {
        group.push(index);
      } else {
        titleGroups.set(entry.normalizedTitle, [index]);
      }
    }
    if (entry.item.upstreamGuid.length > 0) {
      const existing = guidGroups.get(entry.item.upstreamGuid);
      if (existing !== undefined) {
        unionFind.union(existing, index);
      } else {
        guidGroups.set(entry.item.upstreamGuid, index);
      }
    }
    if (entry.normalizedUpstreamUrl.length > 0) {
      const existing = urlGroups.get(entry.normalizedUpstreamUrl);
      if (existing !== undefined) {
        unionFind.union(existing, index);
      } else {
        urlGroups.set(entry.normalizedUpstreamUrl, index);
      }
    }
  }

  for (const group of titleGroups.values()) {
    for (let i = 0; i < group.length; i += 1) {
      for (let j = i + 1; j < group.length; j += 1) {
        if (isDuplicatePair(items[group[i]], items[group[j]])) {
          unionFind.union(group[i], group[j]);
        }
      }
    }
  }

  const componentWinners = new Map<number, DecoratedItem>();
  for (let index = 0; index < items.length; index += 1) {
    const root = unionFind.find(index);
    const current = componentWinners.get(root);
    if (!current || compareWinner(items[index], current) < 0) {
      componentWinners.set(root, items[index]);
    }
  }

  return Array.from(componentWinners.values()).sort((a, b) => a.inputOrder - b.inputOrder);
}

function deduplicateDecorated(
  items: DecoratedItem[],
  dedupAcrossIndexers: boolean,
): DecoratedItem[] {
  if (items.length === 0) {
    return [];
  }
  if (dedupAcrossIndexers) {
    return deduplicateScope(items);
  }
  const byIndexer = new Map<string, DecoratedItem[]>();
  for (const entry of items) {
    const group = byIndexer.get(entry.item.sourceIndexerName);
    if (group) {
      group.push(entry);
    } else {
      byIndexer.set(entry.item.sourceIndexerName, [entry]);
    }
  }
  const survivors: DecoratedItem[] = [];
  for (const group of byIndexer.values()) {
    survivors.push(...deduplicateScope(group));
  }
  return survivors.sort((a, b) => a.inputOrder - b.inputOrder);
}

function parsePubDateMs(value: string | undefined): number | undefined {
  if (value === undefined || value.trim().length === 0) {
    return undefined;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function compareDecoratedForOrder(a: DecoratedItem, b: DecoratedItem): number {
  const aDate = parsePubDateMs(a.item.pubDate);
  const bDate = parsePubDateMs(b.item.pubDate);
  if (aDate !== undefined && bDate !== undefined) {
    if (aDate !== bDate) {
      return bDate - aDate;
    }
  } else if (aDate !== undefined) {
    return -1;
  } else if (bDate !== undefined) {
    return 1;
  }

  if (a.item.indexerPriority !== b.item.indexerPriority) {
    return a.item.indexerPriority - b.item.indexerPriority;
  }
  const nameComparison = compareStrings(a.item.sourceIndexerName, b.item.sourceIndexerName);
  if (nameComparison !== 0) {
    return nameComparison;
  }
  const guidComparison = compareStrings(a.item.guid, b.item.guid);
  if (guidComparison !== 0) {
    return guidComparison;
  }
  return a.inputOrder - b.inputOrder;
}

export interface DeduplicateOptions {
  dedupAcrossIndexers?: boolean;
}

export function deduplicateItems(
  items: MappedItem[],
  options: DeduplicateOptions = {},
): MappedItem[] {
  const decorated = items.map((item, index) => decorate(item, index));
  return deduplicateDecorated(decorated, options.dedupAcrossIndexers ?? false).map(
    (entry) => entry.item,
  );
}

export function sortItems(items: MappedItem[]): MappedItem[] {
  const decorated = items.map((item, index) => decorate(item, index));
  return [...decorated].sort(compareDecoratedForOrder).map((entry) => entry.item);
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

export function createSearchService(deps: SearchServiceDeps): SearchService {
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

  const search = async (params: SearchParams, ctx: SearchContext): Promise<SearchResult> => {
    const pagination = normalizePagination(params, config.aggregator.maxResults);
    metrics.searchesTotal.inc();
    const startedAt = nowMs();

    try {
      if (pagination.skipUpstream) {
        return { items: [], offset: pagination.offset, total: 0, outcomes: [] };
      }

      const enabledIndexers = config.indexers.filter((indexer) => indexer.enabled);
      const maxUpstreamPages = config.aggregator.maxUpstreamPages;
      const pagingDeadline = startedAt + config.aggregator.pagingBudgetMs;
      const windowEnd = pagination.offset + pagination.limit;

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

      interface IndexerPagingState {
        indexer: ResolvedIndexer;
        pageLimit: number;
        nextOffset: number;
        pages: number;
        rawFetched: number;
        items: MappedItem[];
        upstreamTotal?: number;
        status: IndexerOutcomeStatus;
        reason?: IndexerOutcomeReason;
        quota?: IndexerOutcomeQuota;
        moreUpstream: boolean;
        blocked: boolean;
      }

      const fetchPage = async (
        indexer: ResolvedIndexer,
        pageOffset: number,
        pageLimit: number,
        timeoutMs: number,
      ): Promise<PageResult> => {
        const failure = (
          reason: IndexerOutcomeReason,
          quota?: IndexerOutcomeQuota,
        ): PageResult => ({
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
          url = buildUpstreamUrl(params, indexer, {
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
              if (
                error.newznabError &&
                isQuotaExhaustedNewznabError(error.code, error.description)
              ) {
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
                kind: params.kind ?? "auto",
              },
              titleNormalisation: {
                enabled: config.aggregator.titleNormalisation.enabled,
                kind: params.kind ?? "auto",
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

      const pageHasMore = (
        rawCount: number,
        total: number | undefined,
        offset: number,
        limit: number,
      ): boolean => {
        if (limit <= 0 || rawCount < limit) {
          return false;
        }
        if (total !== undefined && offset + limit >= total) {
          return false;
        }
        return true;
      };

      const states: IndexerPagingState[] = enabledIndexers.map((indexer) => ({
        indexer,
        pageLimit: Math.min(
          pagination.upstreamLimit,
          indexer.maxUpstreamLimit ?? config.aggregator.maxResults,
        ),
        nextOffset: 0,
        pages: 0,
        rawFetched: 0,
        items: [],
        status: "success",
        moreUpstream: false,
        blocked: false,
      }));

      const indexerDeadline = (indexer: ResolvedIndexer): number => startedAt + indexer.timeoutMs;

      await Promise.all(
        states.map(async (state) => {
          const result = await fetchPage(
            state.indexer,
            0,
            state.pageLimit,
            state.indexer.timeoutMs,
          );
          if (!result.ok) {
            if (result.reason === "quota_api") {
              state.status = "skipped";
              state.reason = result.reason;
              state.quota = result.quota;
              return;
            }
            state.status = "error";
            state.reason = result.reason;
            state.quota = result.quota;
            return;
          }
          state.pages = 1;
          state.rawFetched = result.rawCount;
          if (result.total !== undefined) {
            state.upstreamTotal = result.total;
          }
          state.items = result.items;
          state.nextOffset = state.pageLimit;
          state.moreUpstream = pageHasMore(result.rawCount, result.total, 0, state.pageLimit);
        }),
      );

      const countMergedUnique = (): number => {
        const decorated: DecoratedItem[] = [];
        let order = 0;
        for (const state of states) {
          for (const item of state.items) {
            decorated.push(decorate(item, order));
            order += 1;
          }
        }
        return deduplicateDecorated(decorated, config.aggregator.dedupAcrossIndexers).length;
      };

      let mergedUniqueCount = countMergedUnique();

      const canPageMore = (state: IndexerPagingState, now: number): boolean =>
        state.status === "success" &&
        state.moreUpstream &&
        !state.blocked &&
        state.pageLimit > 0 &&
        state.pages < maxUpstreamPages &&
        indexerDeadline(state.indexer) - now >= 1 &&
        pagingDeadline - now >= 1;

      while (mergedUniqueCount < windowEnd) {
        const cycleNow = nowMs();
        const eligible = states.filter((state) => canPageMore(state, cycleNow));
        if (eligible.length === 0) {
          break;
        }
        let attempted = 0;
        await Promise.all(
          eligible.map(async (state) => {
            const attemptNow = nowMs();
            const timeoutMs = Math.floor(
              Math.min(indexerDeadline(state.indexer) - attemptNow, pagingDeadline - attemptNow),
            );
            if (timeoutMs < 1) {
              return;
            }
            attempted += 1;
            const offset = state.nextOffset;
            const limit = state.pageLimit;
            const result = await fetchPage(state.indexer, offset, limit, timeoutMs);
            if (!result.ok) {
              state.blocked = true;
              if (result.reason === "quota_api" || result.reason === "quota_exhausted") {
                state.status = "partial";
                state.reason = result.reason;
                state.quota = result.quota;
              }
              return;
            }
            state.pages += 1;
            state.rawFetched += result.rawCount;
            if (result.total !== undefined) {
              state.upstreamTotal = result.total;
            }
            state.items.push(...result.items);
            state.nextOffset = offset + limit;
            state.moreUpstream = pageHasMore(result.rawCount, result.total, offset, limit);
          }),
        );
        if (attempted === 0) {
          break;
        }
        mergedUniqueCount = countMergedUnique();
      }

      const merged: DecoratedItem[] = [];
      const outcomes: IndexerOutcome[] = [];
      let inputOrder = 0;
      let remainingUpstream = 0;
      for (const state of states) {
        for (const item of state.items) {
          merged.push(decorate(item, inputOrder));
          inputOrder += 1;
        }
        if (state.status === "skipped") {
          outcomes.push({
            indexer: state.indexer.name,
            status: "skipped",
            items: 0,
            reason: state.reason ?? "quota_api",
            fetchedPages: 0,
            ...(state.quota !== undefined ? { quota: state.quota } : {}),
          });
          continue;
        }
        if (state.status === "error") {
          outcomes.push({
            indexer: state.indexer.name,
            status: "error",
            items: 0,
            reason: state.reason ?? "network",
            fetchedPages: state.pages,
            ...(state.quota !== undefined ? { quota: state.quota } : {}),
          });
          continue;
        }
        if (state.status === "partial") {
          outcomes.push({
            indexer: state.indexer.name,
            status: "partial",
            items: state.items.length,
            reason: state.reason ?? "quota_api",
            fetchedPages: state.pages,
            partial: true,
            ...(state.upstreamTotal !== undefined ? { upstreamTotal: state.upstreamTotal } : {}),
            ...(state.quota !== undefined ? { quota: state.quota } : {}),
          });
          if (state.upstreamTotal !== undefined) {
            remainingUpstream += Math.max(0, state.upstreamTotal - state.rawFetched);
          }
          continue;
        }
        const partial = state.moreUpstream;
        outcomes.push({
          indexer: state.indexer.name,
          status: "success",
          items: state.items.length,
          fetchedPages: state.pages,
          ...(state.upstreamTotal !== undefined ? { upstreamTotal: state.upstreamTotal } : {}),
          ...(partial ? { partial: true } : {}),
        });
        if (state.upstreamTotal !== undefined) {
          remainingUpstream += Math.max(0, state.upstreamTotal - state.rawFetched);
        }
      }

      const deduplicated = deduplicateDecorated(merged, config.aggregator.dedupAcrossIndexers);
      const ordered = [...deduplicated].sort(compareDecoratedForOrder);
      const total = ordered.length + remainingUpstream;
      const page = ordered.slice(pagination.offset, pagination.offset + pagination.limit);

      return {
        items: page.map((entry) => entry.item),
        offset: pagination.offset,
        total,
        outcomes,
      };
    } finally {
      metrics.searchDurationSeconds.observe(Math.max(0, (nowMs() - startedAt) / 1000));
    }
  };

  return { search };
}
