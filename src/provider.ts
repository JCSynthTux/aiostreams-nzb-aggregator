import type { ResolvedIndexer, RuntimeConfig } from "./config";
import type { SearchKind } from "./language";
import type { Logger } from "./logger";
import type { AggregatorMetrics, UpstreamErrorReason } from "./metrics";
import type { MappedItem } from "./newznab";
import { createEasynewsProvider } from "./provider-easynews";
import { createNewznabProvider } from "./provider-newznab";
import type { QuotaManager } from "./quota";
import type { QuotaUnit } from "./quota-window";
import type { UpstreamClient } from "./upstream-client";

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

export type IndexerOutcomeStatus = "success" | "error" | "skipped" | "partial";
export type IndexerOutcomeReason = UpstreamErrorReason | "quota_api" | "provider_stopped";

export interface IndexerOutcomeQuota {
  unit: QuotaUnit;
  used: number;
  limit: number | "unlimited";
}

export interface ProviderSearchTerms {
  q?: string;
  imdbid?: string;
  tmdbid?: string;
  tvdbid?: string;
  season?: string;
  ep?: string;
  year?: string;
}

/**
 * The provider-scoped projection of a client search request. The caller API
 * key is never part of this shape, and `cat` is only present for providers
 * that declare category support.
 */
export interface ProviderSearchRequest {
  /** Normalised search type: `movie`, `tvsearch`, or `search`. */
  searchType: "movie" | "tvsearch" | "search";
  /** Non-empty search terms forwarded from the client request. */
  terms: ProviderSearchTerms;
  /** Category filter; absent when the provider does not support categories. */
  cat?: string;
  /** Effective client window offset. */
  offset: number;
  /** Effective client window limit. */
  limit: number;
  /** Widened upstream result target: min(offset + limit, aggregator.maxResults). */
  upstreamLimit: number;
  /** Media kind for language inference and title normalisation. */
  kind: SearchKind;
}

export interface ProviderSearchContext {
  publicOrigin: string;
  callerKey: string;
  signal?: AbortSignal;
  /** Epoch-ms timestamp when the whole search started on the shared clock. */
  startedAt: number;
  /** Absolute epoch-ms deadline derived from `aggregator.pagingBudgetMs`. */
  pagingDeadline: number;
}

export interface ProviderRejectedReferences {
  /** Number of download references the provider rejected and dropped. */
  count: number;
  /** Host associated with the first rejected reference, when meaningful. */
  firstHost?: string;
}

/**
 * The result of one indexer's full search interaction, including its paging
 * outcome fields. The aggregator adds the indexer name and item count and
 * performs merge, deduplication, ordering, and final pagination.
 */
export interface ProviderSearchResult {
  items: MappedItem[];
  status: IndexerOutcomeStatus;
  fetchedPages: number;
  upstreamTotal?: number;
  partial?: boolean;
  reason?: IndexerOutcomeReason;
  quota?: IndexerOutcomeQuota;
  /** Known unfetched upstream rows to add to the merged total. */
  remainingUpstream?: number;
  /**
   * Download references rejected by the provider during mapping. The
   * aggregator logs these as one aggregated warning for the indexer without
   * incrementing the `invalid_response` error metric.
   */
  rejectedReferences?: ProviderRejectedReferences;
}

export interface ProviderGrabRequest {
  /**
   * Provider-owned download reference decoded from the signed grab token,
   * for providers that retrieve the NZB through their own protocol.
   */
  reference?: string;
  /**
   * Signed grab token, for the Newznab provider wrapper over the existing
   * token-based grab handler.
   */
  token?: string;
  signal?: AbortSignal;
}

export interface ProviderGrabSuccess {
  ok: true;
  status: 200;
  headers: Record<string, string>;
  body: ReadableStream<Uint8Array>;
}

export interface ProviderGrabFailure {
  ok: false;
  status: number;
  errorXml: string;
}

export type ProviderGrabResult = ProviderGrabSuccess | ProviderGrabFailure;

/**
 * One upstream protocol implementation serving a single configured indexer.
 * Providers own request construction, parameter vocabulary, categories,
 * windowing/paging, response parsing, item mapping, and per-request quota
 * reservation. Instances are created once at runtime startup.
 */
export interface UpstreamProvider {
  readonly indexer: ResolvedIndexer;
  /** Whether the provider accepts and forwards category filters. */
  readonly supportsCategories: boolean;
  /** Whether the provider protocol uses Newznab query parameters. */
  readonly usesNewznabQueryParameters: boolean;
  /** Achievable paging depth advertised through the capabilities document. */
  achievableDepth(maxUpstreamPages: number): number;
  search(request: ProviderSearchRequest, ctx: ProviderSearchContext): Promise<ProviderSearchResult>;
  grab(request: ProviderGrabRequest): Promise<ProviderGrabResult>;
}

export class ProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderError";
  }
}

export interface ProviderRuntimeDeps {
  config: RuntimeConfig;
  metrics: AggregatorMetrics;
  logger: Logger;
  upstream: UpstreamClient;
  /** Optional quota manager; absent when no quotas are configured. */
  quotas?: QuotaManager;
  /** Returns milliseconds since the Unix epoch. */
  now?: () => number;
}

export type ProviderOverrides =
  ReadonlyMap<string, UpstreamProvider> | Readonly<Record<string, UpstreamProvider>>;

export type ProviderRegistry = ReadonlyMap<string, UpstreamProvider>;

function configuredProvider(indexer: ResolvedIndexer): "newznab" | "easynews" {
  return indexer.provider ?? "newznab";
}

export function createProvider(
  indexer: ResolvedIndexer,
  deps: ProviderRuntimeDeps,
): UpstreamProvider {
  switch (configuredProvider(indexer)) {
    case "newznab":
      return createNewznabProvider(indexer, deps);
    case "easynews":
      return createEasynewsProvider(indexer, deps);
  }
}

function lookupOverride(
  overrides: ProviderOverrides | undefined,
  indexerName: string,
): UpstreamProvider | undefined {
  if (overrides === undefined) {
    return undefined;
  }
  if (typeof (overrides as ReadonlyMap<string, UpstreamProvider>).get === "function") {
    return (overrides as ReadonlyMap<string, UpstreamProvider>).get(indexerName);
  }
  return (overrides as Readonly<Record<string, UpstreamProvider>>)[indexerName];
}

/**
 * Fail fast at startup when a configured indexer selects a provider that is
 * unsupported. Both configured provider protocols are implemented today; the
 * hook remains for future providers.
 */
export function assertSupportedProviders(
  config: Pick<RuntimeConfig, "indexers">,
  overrides?: ProviderOverrides,
): void {
  for (const indexer of config.indexers) {
    if (lookupOverride(overrides, indexer.name) !== undefined) {
      continue;
    }
    const provider = configuredProvider(indexer);
    if (provider !== "newznab" && provider !== "easynews") {
      throw new ProviderError(
        `Indexer "${indexer.name}" uses provider "${String(provider)}", which is not supported in this version.`,
      );
    }
  }
}

/**
 * Resolve one provider per configured indexer, in configuration order.
 * Overrides keyed by indexer name take precedence for tests.
 */
export function resolveProviders(
  deps: ProviderRuntimeDeps,
  overrides?: ProviderOverrides,
): Map<string, UpstreamProvider> {
  const providers = new Map<string, UpstreamProvider>();
  for (const indexer of deps.config.indexers) {
    const override = lookupOverride(overrides, indexer.name);
    providers.set(indexer.name, override ?? createProvider(indexer, deps));
  }
  return providers;
}

/**
 * Advertised capabilities maximum: `min(aggregator.maxResults, Σ enabled
 * indexer provider achievable depth)`.
 */
export function capsMaxResultsForProviders(
  config: Pick<RuntimeConfig, "aggregator" | "indexers">,
  providers: ProviderRegistry,
): number {
  let achievable = 0;
  for (const indexer of config.indexers) {
    if (!indexer.enabled) {
      continue;
    }
    const provider = providers.get(indexer.name);
    if (provider === undefined) {
      throw new ProviderError(`No provider resolved for indexer "${indexer.name}"`);
    }
    achievable += provider.achievableDepth(config.aggregator.maxUpstreamPages);
  }
  return Math.min(config.aggregator.maxResults, achievable);
}
