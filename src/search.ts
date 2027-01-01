import type { RuntimeConfig } from "./config";
import type { Logger } from "./logger";
import { sanitizeUpstreamDetail } from "./logger";
import type { AggregatorMetrics } from "./metrics";
import type { MappedItem } from "./newznab";
import {
  capsMaxResultsForProviders,
  type IndexerOutcomeQuota,
  type IndexerOutcomeReason,
  type IndexerOutcomeStatus,
  ProviderError,
  type ProviderOverrides,
  type ProviderSearchRequest,
  type ProviderSearchResult,
  resolveProviders,
  type SearchParams,
  type UpstreamProvider,
} from "./provider";
import {
  type BuildUpstreamQueryOptions,
  buildUpstreamQuery,
  buildUpstreamUrl,
  MAX_UPSTREAM_BODY_BYTES,
  type NormalizedPagination,
  normalizePagination,
  resolveSearchType,
  SearchParamError,
} from "./provider-newznab";
import type { QuotaManager } from "./quota";
import type { UpstreamClient } from "./upstream-client";

export type {
  BuildUpstreamQueryOptions,
  IndexerOutcomeQuota,
  IndexerOutcomeReason,
  IndexerOutcomeStatus,
  NormalizedPagination,
  ProviderOverrides,
  ProviderSearchRequest,
  ProviderSearchResult,
  SearchParams,
  UpstreamProvider,
};
export {
  buildUpstreamQuery,
  buildUpstreamUrl,
  capsMaxResultsForProviders,
  MAX_UPSTREAM_BODY_BYTES,
  normalizePagination,
  ProviderError,
  resolveProviders,
  resolveSearchType,
  SearchParamError,
};

export interface SearchContext {
  publicOrigin: string;
  callerKey: string;
  signal?: AbortSignal;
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
  /** Pre-resolved provider overrides keyed by indexer name; defaults to resolution from config. */
  providers?: ProviderOverrides;
}

export interface SearchService {
  search(params: SearchParams, ctx: SearchContext): Promise<SearchResult>;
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

const SEARCH_TERM_KEYS = ["q", "imdbid", "tmdbid", "tvdbid", "season", "ep", "year"] as const;

function buildProviderSearchRequest(
  provider: UpstreamProvider,
  params: SearchParams,
  pagination: NormalizedPagination,
): ProviderSearchRequest {
  const terms: ProviderSearchRequest["terms"] = {};
  for (const key of SEARCH_TERM_KEYS) {
    const value = params[key];
    if (value !== undefined && value.length > 0) {
      terms[key] = String(value);
    }
  }
  const request: ProviderSearchRequest = {
    searchType: resolveSearchType(params.t),
    terms,
    offset: pagination.offset,
    limit: pagination.limit,
    upstreamLimit: pagination.upstreamLimit,
    kind: params.kind ?? "auto",
  };
  if (provider.supportsCategories && params.cat !== undefined && params.cat.length > 0) {
    request.cat = params.cat;
  }
  return request;
}

function buildIndexerOutcome(indexerName: string, result: ProviderSearchResult): IndexerOutcome {
  const items = result.status === "skipped" || result.status === "error" ? 0 : result.items.length;
  return {
    indexer: indexerName,
    status: result.status,
    items,
    ...(result.reason !== undefined ? { reason: result.reason } : {}),
    fetchedPages: result.fetchedPages,
    ...(result.upstreamTotal !== undefined ? { upstreamTotal: result.upstreamTotal } : {}),
    ...(result.partial ? { partial: true } : {}),
    ...(result.quota !== undefined ? { quota: result.quota } : {}),
  };
}

export function createSearchService(deps: SearchServiceDeps): SearchService {
  const { config, metrics, logger, upstream, quotas } = deps;
  const nowMs = (): number => (deps.now ? deps.now() : Date.now());
  const providers = resolveProviders(
    { config, metrics, logger, upstream, quotas, now: deps.now },
    deps.providers,
  );

  const search = async (params: SearchParams, ctx: SearchContext): Promise<SearchResult> => {
    const pagination = normalizePagination(params, config.aggregator.maxResults);
    metrics.searchesTotal.inc();
    const startedAt = nowMs();

    try {
      if (pagination.skipUpstream) {
        return { items: [], offset: pagination.offset, total: 0, outcomes: [] };
      }

      const enabledProviders: UpstreamProvider[] = [];
      for (const indexer of config.indexers) {
        if (!indexer.enabled) {
          continue;
        }
        const provider = providers.get(indexer.name);
        if (provider === undefined) {
          throw new ProviderError(`No provider resolved for indexer "${indexer.name}"`);
        }
        enabledProviders.push(provider);
      }

      const pagingDeadline = startedAt + config.aggregator.pagingBudgetMs;
      const results = await Promise.all(
        enabledProviders.map(async (provider) => {
          const request = buildProviderSearchRequest(provider, params, pagination);
          let result: ProviderSearchResult;
          try {
            result = await provider.search(request, {
              publicOrigin: ctx.publicOrigin,
              callerKey: ctx.callerKey,
              signal: ctx.signal,
              startedAt,
              pagingDeadline,
            });
          } catch (error) {
            const name = provider.indexer.name;
            const detail = sanitizeUpstreamDetail(
              error instanceof Error ? error.message : "Unknown upstream error",
              [provider.indexer.apiKey],
            );
            metrics.indexerErrorsTotal.inc(name, "network");
            logger.warn("upstream search failed", {
              indexer: name,
              reason: "network",
              detail,
            });
            result = {
              items: [],
              status: "error",
              fetchedPages: 0,
              reason: "network",
            };
          }
          return { provider, result };
        }),
      );

      const merged: DecoratedItem[] = [];
      const outcomes: IndexerOutcome[] = [];
      let inputOrder = 0;
      let remainingUpstream = 0;
      for (const { provider, result } of results) {
        if (result.status !== "skipped" && result.status !== "error") {
          for (const item of result.items) {
            merged.push(decorate(item, inputOrder));
            inputOrder += 1;
          }
        }
        if (result.rejectedReferences !== undefined && result.rejectedReferences.count > 0) {
          logger.warn("upstream search items dropped", {
            indexer: provider.indexer.name,
            droppedItems: result.rejectedReferences.count,
            firstEnclosureHost: result.rejectedReferences.firstHost ?? null,
          });
        }
        if (result.remainingUpstream !== undefined && result.remainingUpstream > 0) {
          remainingUpstream += result.remainingUpstream;
        }
        outcomes.push(buildIndexerOutcome(provider.indexer.name, result));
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
