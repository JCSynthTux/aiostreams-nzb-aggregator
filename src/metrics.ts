import type { QuotaUnit } from "./quota-window";

export type LabelValues = Record<string, string> | readonly string[];

export interface CounterHandle {
  inc(labels?: LabelValues, value?: number): void;
  /** Create the series at zero so it is rendered before the first increment. */
  preregister(labels?: LabelValues): void;
}

export interface GaugeHandle {
  inc(labels?: LabelValues, value?: number): void;
  dec(labels?: LabelValues, value?: number): void;
  set(value: number, labels?: LabelValues): void;
  /** Create the series at zero so it is rendered before the first update. */
  preregister(labels?: LabelValues): void;
}

export interface HistogramHandle {
  observe(value: number, labels?: LabelValues): void;
  /** Create the series at zero so every bucket and sum/count is rendered. */
  preregister(labels?: LabelValues): void;
}

export interface MetricsRegistry {
  counter(name: string, help: string, labels?: readonly string[]): CounterHandle;
  gauge(name: string, help: string, labels?: readonly string[]): GaugeHandle;
  histogram(
    name: string,
    help: string,
    labels?: readonly string[],
    buckets?: readonly number[],
  ): HistogramHandle;
  render(): string;
  get(name: string, labelValues?: LabelValues): number | undefined;
}

// Shared by request, grab, and search histograms. Extra boundaries between
// 0.5s and 10s keep interpolated quantiles smooth for typical latencies.
export const DEFAULT_HISTOGRAM_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5, 7.5, 10, 30,
] as const;

type MetricKind = "counter" | "gauge" | "histogram";

interface Series {
  labels: Record<string, string>;
  value: number;
  count: number;
  sum: number;
  bucketCounts: number[];
}

interface MetricFamily {
  name: string;
  help: string;
  kind: MetricKind;
  labelNames: string[];
  buckets: number[];
  series: Map<string, Series>;
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function escapeHelp(help: string): string {
  return help.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
}

function formatNumber(value: number): string {
  if (Object.is(value, -0)) {
    return "0";
  }
  if (value === Number.POSITIVE_INFINITY) {
    return "+Inf";
  }
  if (value === Number.NEGATIVE_INFINITY) {
    return "-Inf";
  }
  if (Number.isNaN(value)) {
    return "NaN";
  }
  return String(value);
}

function normalizeBuckets(buckets?: readonly number[]): number[] {
  const source = buckets && buckets.length > 0 ? buckets : DEFAULT_HISTOGRAM_BUCKETS;
  const finite = source.filter((bucket) => Number.isFinite(bucket) && bucket >= 0);
  const unique = Array.from(new Set(finite));
  unique.sort((a, b) => a - b);
  if (unique.length === 0) {
    return [...DEFAULT_HISTOGRAM_BUCKETS];
  }
  return unique;
}

function normalizeLabelValues(
  metricName: string,
  labelNames: string[],
  labels: LabelValues | undefined,
): string[] {
  if (labelNames.length === 0) {
    if (labels === undefined) {
      return [];
    }
    if (Array.isArray(labels)) {
      if (labels.length === 0) {
        return [];
      }
      throw new Error(`Metric ${metricName} does not accept labels`);
    }
    if (Object.keys(labels).length === 0) {
      return [];
    }
    throw new Error(`Metric ${metricName} does not accept labels`);
  }

  if (labels === undefined) {
    throw new Error(`Metric ${metricName} requires labels: ${labelNames.join(", ")}`);
  }

  if (Array.isArray(labels)) {
    if (labels.length !== labelNames.length) {
      throw new Error(
        `Metric ${metricName} expects ${labelNames.length} label value(s), received ${labels.length}`,
      );
    }
    return labels.map((value) => String(value));
  }

  const record = labels as Record<string, string>;
  for (const key of Object.keys(record)) {
    if (!labelNames.includes(key)) {
      throw new Error(`Metric ${metricName} does not support label "${key}"`);
    }
  }
  return labelNames.map((name) => {
    if (!(name in record)) {
      throw new Error(`Metric ${metricName} is missing label "${name}"`);
    }
    return String(record[name]);
  });
}

function seriesKey(labelNames: string[], values: string[]): string {
  if (labelNames.length === 0) {
    return "[]";
  }
  return JSON.stringify(values);
}

function labelsToRecord(labelNames: string[], values: string[]): Record<string, string> {
  const record: Record<string, string> = {};
  for (let index = 0; index < labelNames.length; index += 1) {
    record[labelNames[index]] = values[index];
  }
  return record;
}

function createSeries(labels: Record<string, string>, bucketCount: number): Series {
  return {
    labels,
    value: 0,
    count: 0,
    sum: 0,
    bucketCounts: new Array<number>(bucketCount).fill(0),
  };
}

export function createRegistry(): MetricsRegistry {
  const families = new Map<string, MetricFamily>();

  function registerFamily(
    kind: MetricKind,
    name: string,
    help: string,
    labelNames: readonly string[] = [],
    buckets?: readonly number[],
  ): MetricFamily {
    const existing = families.get(name);
    if (existing) {
      const sameLabels =
        existing.labelNames.length === labelNames.length &&
        existing.labelNames.every((label, index) => label === labelNames[index]);
      if (existing.kind !== kind || !sameLabels) {
        throw new Error(`Metric ${name} is already registered with a different shape`);
      }
      return existing;
    }

    const normalizedLabelNames = [...labelNames];
    const normalizedBuckets = kind === "histogram" ? normalizeBuckets(buckets) : [];
    const family: MetricFamily = {
      name,
      help,
      kind,
      labelNames: normalizedLabelNames,
      buckets: normalizedBuckets,
      series: new Map<string, Series>(),
    };
    if (normalizedLabelNames.length === 0) {
      family.series.set("[]", createSeries({}, normalizedBuckets.length + 1));
    }
    families.set(name, family);
    return family;
  }

  function getOrCreateSeries(family: MetricFamily, labels: LabelValues | undefined): Series {
    const values = normalizeLabelValues(family.name, family.labelNames, labels);
    const key = seriesKey(family.labelNames, values);
    let series = family.series.get(key);
    if (!series) {
      series = createSeries(
        labelsToRecord(family.labelNames, values),
        family.kind === "histogram" ? family.buckets.length + 1 : 0,
      );
      family.series.set(key, series);
    }
    return series;
  }

  return {
    counter(name: string, help: string, labels: readonly string[] = []): CounterHandle {
      const family = registerFamily("counter", name, help, labels);
      return {
        inc(labelValues?: LabelValues, value = 1): void {
          const series = getOrCreateSeries(family, labelValues);
          series.value += value;
        },
        preregister(labelValues?: LabelValues): void {
          getOrCreateSeries(family, labelValues);
        },
      };
    },

    gauge(name: string, help: string, labels: readonly string[] = []): GaugeHandle {
      const family = registerFamily("gauge", name, help, labels);
      return {
        inc(labelValues?: LabelValues, value = 1): void {
          const series = getOrCreateSeries(family, labelValues);
          series.value += value;
        },
        dec(labelValues?: LabelValues, value = 1): void {
          const series = getOrCreateSeries(family, labelValues);
          series.value -= value;
        },
        set(value: number, labelValues?: LabelValues): void {
          const series = getOrCreateSeries(family, labelValues);
          series.value = value;
        },
        preregister(labelValues?: LabelValues): void {
          getOrCreateSeries(family, labelValues);
        },
      };
    },

    histogram(
      name: string,
      help: string,
      labels: readonly string[] = [],
      buckets?: readonly number[],
    ): HistogramHandle {
      const family = registerFamily("histogram", name, help, labels, buckets);
      return {
        observe(value: number, labelValues?: LabelValues): void {
          const series = getOrCreateSeries(family, labelValues);
          series.count += 1;
          series.sum += value;
          for (let index = 0; index < family.buckets.length; index += 1) {
            if (value <= family.buckets[index]) {
              series.bucketCounts[index] += 1;
            }
          }
          series.bucketCounts[family.buckets.length] += 1;
        },
        preregister(labelValues?: LabelValues): void {
          getOrCreateSeries(family, labelValues);
        },
      };
    },

    render(): string {
      const lines: string[] = [];
      for (const family of families.values()) {
        lines.push(`# HELP ${family.name} ${escapeHelp(family.help)}`);
        lines.push(`# TYPE ${family.name} ${family.kind}`);
        for (const series of family.series.values()) {
          const labelPairs = family.labelNames.map(
            (labelName) => `${labelName}="${escapeLabelValue(series.labels[labelName])}"`,
          );
          const formatLabels = (extra?: string): string => {
            const pairs = extra === undefined ? labelPairs : [...labelPairs, extra];
            return pairs.length > 0 ? `{${pairs.join(",")}}` : "";
          };

          if (family.kind === "histogram") {
            for (let index = 0; index < family.buckets.length; index += 1) {
              const boundary = family.buckets[index];
              lines.push(
                `${family.name}_bucket${formatLabels(`le="${boundary}"`)} ${formatNumber(series.bucketCounts[index])}`,
              );
            }
            lines.push(
              `${family.name}_bucket${formatLabels('le="+Inf"')} ${formatNumber(series.bucketCounts[family.buckets.length])}`,
            );
            lines.push(`${family.name}_sum${formatLabels()} ${formatNumber(series.sum)}`);
            lines.push(`${family.name}_count${formatLabels()} ${formatNumber(series.count)}`);
          } else {
            lines.push(`${family.name}${formatLabels()} ${formatNumber(series.value)}`);
          }
        }
      }
      return lines.length > 0 ? `${lines.join("\n")}\n` : "";
    },

    get(name: string, labelValues?: LabelValues): number | undefined {
      const family = families.get(name);
      if (!family) {
        return undefined;
      }
      const values = normalizeLabelValues(name, family.labelNames, labelValues);
      const series = family.series.get(seriesKey(family.labelNames, values));
      if (!series) {
        return undefined;
      }
      if (family.kind === "histogram") {
        return series.count;
      }
      return series.value;
    },
  };
}

export const UPSTREAM_STATUSES = ["success", "error", "timeout"] as const;
export type UpstreamStatus = (typeof UPSTREAM_STATUSES)[number];

export const UPSTREAM_ERROR_REASONS = [
  "timeout",
  "network",
  "http_status",
  "invalid_response",
  "quota_exhausted",
] as const;
export type UpstreamErrorReason = (typeof UPSTREAM_ERROR_REASONS)[number];

export const QUOTA_STORE_OPS = ["reserve", "mark", "refresh"] as const;
export type QuotaStoreOp = (typeof QUOTA_STORE_OPS)[number];
export const QUOTA_UNITS = ["api", "nzb"] as const;

function assertQuotaUnit(value: string): asserts value is QuotaUnit {
  if (!(QUOTA_UNITS as readonly string[]).includes(value)) {
    throw new Error(`Unknown quota unit: ${String(value)}`);
  }
}

function assertQuotaStoreOp(value: string): asserts value is QuotaStoreOp {
  if (!(QUOTA_STORE_OPS as readonly string[]).includes(value)) {
    throw new Error(`Unknown quota store op: ${String(value)}`);
  }
}

function assertUpstreamStatus(value: string): asserts value is UpstreamStatus {
  if (!(UPSTREAM_STATUSES as readonly string[]).includes(value)) {
    throw new Error(`Unknown upstream status: ${String(value)}`);
  }
}

function assertUpstreamErrorReason(value: string): asserts value is UpstreamErrorReason {
  if (!(UPSTREAM_ERROR_REASONS as readonly string[]).includes(value)) {
    throw new Error(`Unknown upstream error reason: ${String(value)}`);
  }
}

export interface AggregatorMetrics {
  indexerRequestsTotal: {
    inc(indexer: string, status: UpstreamStatus): void;
  };
  indexerRequestDurationSeconds: {
    observe(indexer: string, seconds: number): void;
  };
  indexerErrorsTotal: {
    inc(indexer: string, reason: UpstreamErrorReason): void;
  };
  activeUpstreamRequests: {
    inc(indexer: string): void;
    dec(indexer: string): void;
  };
  searchResultsTotal: {
    inc(indexer: string, value?: number): void;
  };
  /** EasyNews rows dropped as unusable while reading or mapping a page. */
  easynewsRowsDroppedTotal: {
    inc(indexer: string, value?: number): void;
  };
  /** Whether the EasyNews provider is stopped after repeated failures for an indexer. */
  easynewsStopped: {
    set(indexer: string, value: number): void;
  };
  grabsTotal: {
    inc(indexer: string): void;
  };
  grabDurationSeconds: {
    observe(indexer: string, seconds: number): void;
  };
  searchesTotal: {
    inc(): void;
  };
  searchDurationSeconds: {
    observe(seconds: number): void;
  };
  indexerQuotaLimit: {
    set(indexer: string, unit: QuotaUnit, value: number): void;
  };
  indexerQuotaUsed: {
    set(indexer: string, unit: QuotaUnit, value: number): void;
  };
  indexerQuotaExhausted: {
    set(indexer: string, unit: QuotaUnit, value: number): void;
  };
  indexerQuotaResetsAtSeconds: {
    set(indexer: string, unit: QuotaUnit, value: number): void;
  };
  quotaStoreUp: {
    set(value: number): void;
  };
  quotaStoreErrorsTotal: {
    inc(op: QuotaStoreOp): void;
  };
}

export interface AggregatorMetricsQuotaTarget {
  indexer: string;
  unit: QuotaUnit;
  /**
   * Whether quota usage is counted (a quota store exists). Unlimited targets
   * without a store expose limit/exhausted/resets_at but no `used` series.
   * Default: true.
   */
  counted?: boolean;
}

export interface AggregatorMetricsOptions {
  /**
   * Configured indexer names (enabled and disabled). Every label combination
   * for these indexers is pre-registered at zero so dashboards show zero
   * series on a fresh process instead of gaps until first traffic.
   */
  indexers?: readonly string[];
  /** Configured (indexer, unit) quota combinations to pre-register. */
  quotas?: readonly AggregatorMetricsQuotaTarget[];
  /** Register quota-store health/error metrics; true when quotas are configured. */
  quotaStore?: boolean;
}

export function createAggregatorMetrics(
  registry: MetricsRegistry,
  options: AggregatorMetricsOptions = {},
): AggregatorMetrics {
  const indexerRequests = registry.counter(
    "aggregator_indexer_requests_total",
    "Total upstream indexer requests by indexer and outcome.",
    ["indexer", "status"],
  );
  const indexerRequestDuration = registry.histogram(
    "aggregator_indexer_request_duration_seconds",
    "Upstream indexer request duration in seconds.",
    ["indexer"],
    DEFAULT_HISTOGRAM_BUCKETS,
  );
  const indexerErrors = registry.counter(
    "aggregator_indexer_errors_total",
    "Total upstream indexer errors by indexer and reason.",
    ["indexer", "reason"],
  );
  const activeUpstream = registry.gauge(
    "aggregator_active_upstream_requests",
    "Instantaneous number of in-flight upstream indexer requests; usually 0 at scrape time (use max_over_time to see peaks).",
    ["indexer"],
  );
  const searchResults = registry.counter(
    "aggregator_search_results_total",
    "Total parsed upstream search results by indexer before deduplication.",
    ["indexer"],
  );
  const easynewsRowsDropped = registry.counter(
    "aggregator_easynews_rows_dropped_total",
    "Total EasyNews result rows dropped as unusable by indexer.",
    ["indexer"],
  );
  const easynewsStopped = registry.gauge(
    "aggregator_easynews_stopped",
    "Whether the EasyNews provider has stopped querying after repeated authentication or allowance failures (1) or queries normally (0) by indexer.",
    ["indexer"],
  );
  const grabs = registry.counter(
    "aggregator_grabs_total",
    "Total successful NZB grabs by indexer.",
    ["indexer"],
  );
  const grabDuration = registry.histogram(
    "aggregator_grab_duration_seconds",
    "Time in seconds from verified grab request to NZB stream start (upstream fetch, redirects, and response-prefix classification).",
    ["indexer"],
    DEFAULT_HISTOGRAM_BUCKETS,
  );
  const searches = registry.counter("aggregator_searches_total", "Total accepted client searches.");
  const searchDuration = registry.histogram(
    "aggregator_search_duration_seconds",
    "Total client search duration in seconds.",
    [],
    DEFAULT_HISTOGRAM_BUCKETS,
  );
  const indexerQuotaLimit = registry.gauge(
    "aggregator_indexer_quota_limit",
    "Configured per-window quota limit by indexer and unit (+Inf when unlimited).",
    ["indexer", "unit"],
  );
  const indexerQuotaUsed = registry.gauge(
    "aggregator_indexer_quota_used",
    "Quota units consumed in the current window by indexer and unit.",
    ["indexer", "unit"],
  );
  const indexerQuotaExhausted = registry.gauge(
    "aggregator_indexer_quota_exhausted",
    "Whether the indexer quota is exhausted (1) or available (0) by indexer and unit.",
    ["indexer", "unit"],
  );
  const indexerQuotaResetsAtSeconds = registry.gauge(
    "aggregator_indexer_quota_resets_at_seconds",
    "Unix timestamp when the current quota window resets by indexer and unit.",
    ["indexer", "unit"],
  );
  const quotaStoreUp = options.quotaStore
    ? registry.gauge(
        "aggregator_quota_store_up",
        "Whether the quota store is reachable (1) or failing open (0).",
      )
    : undefined;
  const quotaStoreErrors = options.quotaStore
    ? registry.counter(
        "aggregator_quota_store_errors_total",
        "Total quota store operation failures by operation.",
        ["op"],
      )
    : undefined;

  // Unlabeled histograms are created with a zero series at registration, but
  // call preregister explicitly so the lifecycle stays obvious and covered.
  searchDuration.preregister();
  if (quotaStoreErrors) {
    for (const op of QUOTA_STORE_OPS) {
      quotaStoreErrors.preregister([op]);
    }
  }

  for (const indexer of options.indexers ?? []) {
    indexerRequestDuration.preregister([indexer]);
    grabDuration.preregister([indexer]);
    activeUpstream.preregister([indexer]);
    searchResults.preregister([indexer]);
    easynewsRowsDropped.preregister([indexer]);
    easynewsStopped.preregister([indexer]);
    grabs.preregister([indexer]);
    for (const status of UPSTREAM_STATUSES) {
      indexerRequests.preregister([indexer, status]);
    }
    for (const reason of UPSTREAM_ERROR_REASONS) {
      indexerErrors.preregister([indexer, reason]);
    }
  }

  for (const target of options.quotas ?? []) {
    assertQuotaUnit(target.unit);
    indexerQuotaLimit.preregister([target.indexer, target.unit]);
    if (target.counted !== false) {
      indexerQuotaUsed.preregister([target.indexer, target.unit]);
    }
    indexerQuotaExhausted.preregister([target.indexer, target.unit]);
    indexerQuotaResetsAtSeconds.preregister([target.indexer, target.unit]);
  }

  return {
    indexerRequestsTotal: {
      inc(indexer: string, status: UpstreamStatus): void {
        assertUpstreamStatus(status);
        indexerRequests.inc([indexer, status]);
      },
    },
    indexerRequestDurationSeconds: {
      observe(indexer: string, seconds: number): void {
        indexerRequestDuration.observe(seconds, [indexer]);
      },
    },
    indexerErrorsTotal: {
      inc(indexer: string, reason: UpstreamErrorReason): void {
        assertUpstreamErrorReason(reason);
        indexerErrors.inc([indexer, reason]);
      },
    },
    activeUpstreamRequests: {
      inc(indexer: string): void {
        activeUpstream.inc([indexer]);
      },
      dec(indexer: string): void {
        activeUpstream.dec([indexer]);
      },
    },
    searchResultsTotal: {
      inc(indexer: string, value = 1): void {
        searchResults.inc([indexer], value);
      },
    },
    easynewsRowsDroppedTotal: {
      inc(indexer: string, value = 1): void {
        easynewsRowsDropped.inc([indexer], value);
      },
    },
    easynewsStopped: {
      set(indexer: string, value: number): void {
        easynewsStopped.set(value, [indexer]);
      },
    },
    grabsTotal: {
      inc(indexer: string): void {
        grabs.inc([indexer]);
      },
    },
    grabDurationSeconds: {
      observe(indexer: string, seconds: number): void {
        grabDuration.observe(seconds, [indexer]);
      },
    },
    searchesTotal: {
      inc(): void {
        searches.inc();
      },
    },
    searchDurationSeconds: {
      observe(seconds: number): void {
        searchDuration.observe(seconds);
      },
    },
    indexerQuotaLimit: {
      set(indexer: string, unit: QuotaUnit, value: number): void {
        assertQuotaUnit(unit);
        indexerQuotaLimit.set(value, [indexer, unit]);
      },
    },
    indexerQuotaUsed: {
      set(indexer: string, unit: QuotaUnit, value: number): void {
        assertQuotaUnit(unit);
        indexerQuotaUsed.set(value, [indexer, unit]);
      },
    },
    indexerQuotaExhausted: {
      set(indexer: string, unit: QuotaUnit, value: number): void {
        assertQuotaUnit(unit);
        indexerQuotaExhausted.set(value, [indexer, unit]);
      },
    },
    indexerQuotaResetsAtSeconds: {
      set(indexer: string, unit: QuotaUnit, value: number): void {
        assertQuotaUnit(unit);
        indexerQuotaResetsAtSeconds.set(value, [indexer, unit]);
      },
    },
    quotaStoreUp: {
      set(value: number): void {
        quotaStoreUp?.set(value);
      },
    },
    quotaStoreErrorsTotal: {
      inc(op: QuotaStoreOp): void {
        if (!quotaStoreErrors) {
          return;
        }
        assertQuotaStoreOp(op);
        quotaStoreErrors.inc([op]);
      },
    },
  };
}
