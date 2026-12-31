import { expect, test } from "bun:test";
import {
  createAggregatorMetrics,
  createRegistry,
  DEFAULT_HISTOGRAM_BUCKETS,
  UPSTREAM_ERROR_REASONS,
  UPSTREAM_STATUSES,
} from "./metrics";

const AGGREGATOR_METRIC_NAMES = [
  "aggregator_indexer_requests_total",
  "aggregator_indexer_request_duration_seconds",
  "aggregator_indexer_errors_total",
  "aggregator_active_upstream_requests",
  "aggregator_search_results_total",
  "aggregator_grabs_total",
  "aggregator_grab_duration_seconds",
  "aggregator_searches_total",
  "aggregator_search_duration_seconds",
];

test("fresh registry renders unlabeled counters at zero and HELP/TYPE lines", () => {
  const registry = createRegistry();
  createAggregatorMetrics(registry);
  const rendered = registry.render();

  for (const name of AGGREGATOR_METRIC_NAMES) {
    expect(rendered).toContain(`# HELP ${name} `);
    expect(rendered).toContain(`# TYPE ${name} `);
  }
  expect(rendered).toContain("aggregator_searches_total 0\n");
  expect(registry.get("aggregator_searches_total")).toBe(0);
  expect(rendered).toContain('aggregator_search_duration_seconds_bucket{le="+Inf"} 0');
  expect(rendered).toContain("aggregator_search_duration_seconds_sum 0");
  expect(rendered).toContain("aggregator_search_duration_seconds_count 0");
});

test("default histogram buckets refine sub-second and low-second latencies", () => {
  expect(DEFAULT_HISTOGRAM_BUCKETS).toEqual([
    0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5, 7.5, 10, 30,
  ]);

  const registry = createRegistry();
  const metrics = createAggregatorMetrics(registry, { indexers: ["alpha"] });
  const rendered = registry.render();
  for (const bucket of ["0.5", "0.75", "1", "1.5", "2", "3", "5", "7.5", "10", "30"]) {
    expect(rendered).toContain(
      `aggregator_grab_duration_seconds_bucket{indexer="alpha",le="${bucket}"} 0`,
    );
    expect(rendered).toContain(
      `aggregator_indexer_request_duration_seconds_bucket{indexer="alpha",le="${bucket}"} 0`,
    );
    expect(rendered).toContain(`aggregator_search_duration_seconds_bucket{le="${bucket}"} 0`);
  }

  metrics.grabDurationSeconds.observe("alpha", 0.9);
  const updated = registry.render();
  expect(updated).toContain('aggregator_grab_duration_seconds_bucket{indexer="alpha",le="0.75"} 0');
  expect(updated).toContain('aggregator_grab_duration_seconds_bucket{indexer="alpha",le="1"} 1');
  expect(updated).toContain('aggregator_grab_duration_seconds_bucket{indexer="alpha",le="1.5"} 1');
  expect(updated).toContain('aggregator_grab_duration_seconds_count{indexer="alpha"} 1');
});

test("grab duration and active gauge HELP text states metric semantics", () => {
  const registry = createRegistry();
  createAggregatorMetrics(registry);
  const rendered = registry.render();
  expect(rendered).toContain(
    "# HELP aggregator_grab_duration_seconds Time in seconds from verified grab request to NZB stream start (upstream fetch, redirects, and response-prefix classification).",
  );
  expect(rendered).toContain(
    "# HELP aggregator_active_upstream_requests Instantaneous number of in-flight upstream indexer requests; usually 0 at scrape time (use max_over_time to see peaks).",
  );
});

test("configured indexers are pre-registered at zero for every histogram, counter, and gauge", () => {
  const registry = createRegistry();
  const metrics = createAggregatorMetrics(registry, { indexers: ["althub", "miatrix", "idle"] });
  const rendered = registry.render();

  for (const indexer of ["althub", "miatrix", "idle"]) {
    for (const bucket of [0.005, 0.1, 0.5, 30, "+Inf"]) {
      if (bucket === "+Inf") {
        expect(rendered).toContain(
          `aggregator_indexer_request_duration_seconds_bucket{indexer="${indexer}",le="+Inf"} 0`,
        );
        expect(rendered).toContain(
          `aggregator_grab_duration_seconds_bucket{indexer="${indexer}",le="+Inf"} 0`,
        );
      } else {
        expect(rendered).toContain(
          `aggregator_indexer_request_duration_seconds_bucket{indexer="${indexer}",le="${bucket}"} 0`,
        );
        expect(rendered).toContain(
          `aggregator_grab_duration_seconds_bucket{indexer="${indexer}",le="${bucket}"} 0`,
        );
      }
    }
    expect(rendered).toContain(
      `aggregator_indexer_request_duration_seconds_sum{indexer="${indexer}"} 0`,
    );
    expect(rendered).toContain(
      `aggregator_indexer_request_duration_seconds_count{indexer="${indexer}"} 0`,
    );
    expect(rendered).toContain(`aggregator_grab_duration_seconds_sum{indexer="${indexer}"} 0`);
    expect(rendered).toContain(`aggregator_grab_duration_seconds_count{indexer="${indexer}"} 0`);
    for (const status of UPSTREAM_STATUSES) {
      expect(rendered).toContain(
        `aggregator_indexer_requests_total{indexer="${indexer}",status="${status}"} 0`,
      );
    }
    for (const reason of UPSTREAM_ERROR_REASONS) {
      expect(rendered).toContain(
        `aggregator_indexer_errors_total{indexer="${indexer}",reason="${reason}"} 0`,
      );
    }
    expect(rendered).toContain(`aggregator_search_results_total{indexer="${indexer}"} 0`);
    expect(rendered).toContain(`aggregator_grabs_total{indexer="${indexer}"} 0`);
    expect(rendered).toContain(`aggregator_active_upstream_requests{indexer="${indexer}"} 0`);
    expect(registry.get("aggregator_indexer_request_duration_seconds", [indexer])).toBe(0);
    expect(registry.get("aggregator_indexer_requests_total", [indexer, "success"])).toBe(0);
  }
  expect(rendered).toContain('aggregator_search_duration_seconds_bucket{le="0.1"} 0');
  expect(rendered).toContain("aggregator_search_duration_seconds_count 0");

  // Every bucket boundary appears exactly once per series (no duplicate +Inf).
  for (const indexer of ["althub", "miatrix", "idle"]) {
    const infLines = rendered
      .split("\n")
      .filter((line) =>
        line.startsWith(
          `aggregator_indexer_request_duration_seconds_bucket{indexer="${indexer}",le="+Inf"}`,
        ),
      );
    expect(infLines).toHaveLength(1);
  }
  expect(rendered).toBe(registry.render());

  // Observations update the pre-registered series in place.
  metrics.indexerRequestDurationSeconds.observe("althub", 0.75);
  metrics.indexerRequestsTotal.inc("althub", "success");
  metrics.indexerErrorsTotal.inc("althub", "http_status");
  metrics.grabDurationSeconds.observe("miatrix", 0.25);
  const updated = registry.render();
  expect(updated).toContain(
    'aggregator_indexer_request_duration_seconds_bucket{indexer="althub",le="0.5"} 0',
  );
  expect(updated).toContain(
    'aggregator_indexer_request_duration_seconds_bucket{indexer="althub",le="1"} 1',
  );
  expect(updated).toContain(
    'aggregator_indexer_request_duration_seconds_count{indexer="althub"} 1',
  );
  expect(updated).toContain(
    'aggregator_indexer_requests_total{indexer="althub",status="success"} 1',
  );
  expect(updated).toContain(
    'aggregator_indexer_errors_total{indexer="althub",reason="http_status"} 1',
  );
  expect(updated).toContain('aggregator_grab_duration_seconds_count{indexer="miatrix"} 1');
  expect(updated).toContain('aggregator_grab_duration_seconds_count{indexer="idle"} 0');
});

test("raw handles pre-register a labeled series at zero on demand", () => {
  const registry = createRegistry();
  const counter = registry.counter("c", "Help", ["k"]);
  const gauge = registry.gauge("g", "Help", ["k"]);
  const histogram = registry.histogram("h", "Help", ["k"], [1, 5]);
  expect(registry.render()).not.toContain('c{k="a"}');
  counter.preregister(["a"]);
  gauge.preregister({ k: "a" });
  histogram.preregister(["a"]);
  const rendered = registry.render();
  expect(rendered).toContain('c{k="a"} 0');
  expect(rendered).toContain('g{k="a"} 0');
  expect(rendered).toContain('h_bucket{k="a",le="1"} 0');
  expect(rendered).toContain('h_bucket{k="a",le="5"} 0');
  expect(rendered).toContain('h_bucket{k="a",le="+Inf"} 0');
  expect(rendered).toContain('h_sum{k="a"} 0');
  expect(rendered).toContain('h_count{k="a"} 0');
  expect(registry.get("c", ["a"])).toBe(0);
  expect(registry.get("h", ["a"])).toBe(0);
});

test("labeled counters, gauges, and histograms render Prometheus text 0.0.4", () => {
  const registry = createRegistry();
  const requests = registry.counter("aggregator_indexer_requests_total", "Total requests.", [
    "indexer",
    "status",
  ]);
  const active = registry.gauge("aggregator_active_upstream_requests", "Active.", ["indexer"]);
  const duration = registry.histogram(
    "aggregator_indexer_request_duration_seconds",
    "Duration.",
    ["indexer"],
    [0.1, 0.5, 1],
  );

  expect(registry.render()).not.toContain("aggregator_indexer_requests_total{");
  requests.inc(["alpha", "success"]);
  requests.inc({ indexer: "alpha", status: "success" });
  requests.inc(["beta", "error"]);
  active.inc(["alpha"]);
  active.inc(["alpha"]);
  active.dec(["alpha"]);
  duration.observe(0.05, ["alpha"]);
  duration.observe(0.75, ["alpha"]);
  duration.observe(2.0, ["alpha"]);

  const rendered = registry.render();
  expect(rendered).toContain(
    'aggregator_indexer_requests_total{indexer="alpha",status="success"} 2',
  );
  expect(rendered).toContain('aggregator_indexer_requests_total{indexer="beta",status="error"} 1');
  expect(rendered).toContain('aggregator_active_upstream_requests{indexer="alpha"} 1');
  expect(rendered).toContain(
    'aggregator_indexer_request_duration_seconds_bucket{indexer="alpha",le="0.1"} 1',
  );
  expect(rendered).toContain(
    'aggregator_indexer_request_duration_seconds_bucket{indexer="alpha",le="0.5"} 1',
  );
  expect(rendered).toContain(
    'aggregator_indexer_request_duration_seconds_bucket{indexer="alpha",le="1"} 2',
  );
  expect(rendered).toContain(
    'aggregator_indexer_request_duration_seconds_bucket{indexer="alpha",le="+Inf"} 3',
  );
  expect(rendered).toContain(
    'aggregator_indexer_request_duration_seconds_sum{indexer="alpha"} 2.8',
  );
  expect(rendered).toContain(
    'aggregator_indexer_request_duration_seconds_count{indexer="alpha"} 3',
  );
  expect(rendered).toContain("# TYPE aggregator_indexer_request_duration_seconds histogram");

  expect(registry.get("aggregator_indexer_requests_total", ["alpha", "success"])).toBe(2);
  expect(
    registry.get("aggregator_indexer_requests_total", { indexer: "beta", status: "error" }),
  ).toBe(1);
  expect(registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(1);
  expect(registry.get("aggregator_indexer_request_duration_seconds", ["alpha"])).toBe(3);
  expect(registry.get("aggregator_indexer_requests_total", ["missing", "success"])).toBeUndefined();
  expect(registry.get("unknown_metric")).toBeUndefined();
});

test("label values are escaped in exposition output", () => {
  const registry = createRegistry();
  const metric = registry.counter("test_counter", "Help with \\ and\nnewline", ["label"]);
  metric.inc(['a"b\\c\nd']);
  const rendered = registry.render();
  expect(rendered).toContain("# HELP test_counter Help with \\\\ and\\nnewline");
  expect(rendered).toContain('test_counter{label="a\\"b\\\\c\\nd"} 1');
});

test("new registry starts from zero", () => {
  const first = createRegistry();
  const firstMetrics = createAggregatorMetrics(first);
  firstMetrics.searchesTotal.inc();
  firstMetrics.searchesTotal.inc();
  expect(first.get("aggregator_searches_total")).toBe(2);

  const second = createRegistry();
  createAggregatorMetrics(second);
  expect(second.get("aggregator_searches_total")).toBe(0);
  expect(second.render()).toContain("aggregator_searches_total 0\n");
});

test("typed aggregator helpers record all nine metric families", () => {
  const registry = createRegistry();
  const metrics = createAggregatorMetrics(registry);

  metrics.searchesTotal.inc();
  metrics.searchDurationSeconds.observe(0.25);
  metrics.searchResultsTotal.inc("alpha", 3);
  metrics.indexerRequestsTotal.inc("alpha", "success");
  metrics.indexerRequestDurationSeconds.observe("alpha", 0.125);
  metrics.indexerErrorsTotal.inc("alpha", "http_status");
  metrics.activeUpstreamRequests.inc("alpha");
  metrics.activeUpstreamRequests.dec("alpha");
  metrics.grabsTotal.inc("alpha");
  metrics.grabDurationSeconds.observe("alpha", 0.5);

  expect(registry.get("aggregator_searches_total")).toBe(1);
  expect(registry.get("aggregator_search_duration_seconds")).toBe(1);
  expect(registry.get("aggregator_search_results_total", ["alpha"])).toBe(3);
  expect(registry.get("aggregator_indexer_requests_total", ["alpha", "success"])).toBe(1);
  expect(registry.get("aggregator_indexer_request_duration_seconds", ["alpha"])).toBe(1);
  expect(registry.get("aggregator_indexer_errors_total", ["alpha", "http_status"])).toBe(1);
  expect(registry.get("aggregator_active_upstream_requests", ["alpha"])).toBe(0);
  expect(registry.get("aggregator_grabs_total", ["alpha"])).toBe(1);
  expect(registry.get("aggregator_grab_duration_seconds", ["alpha"])).toBe(1);

  const rendered = registry.render();
  expect(rendered).toContain('aggregator_search_results_total{indexer="alpha"} 3');
  expect(rendered).toContain(
    'aggregator_indexer_errors_total{indexer="alpha",reason="http_status"} 1',
  );
  expect(rendered).toContain('aggregator_grabs_total{indexer="alpha"} 1');
  expect(rendered).toContain("aggregator_search_duration_seconds_count 1");
});

test("typed helpers reject unknown status and reason enum values", () => {
  const registry = createRegistry();
  const metrics = createAggregatorMetrics(registry);
  expect(() =>
    metrics.indexerRequestsTotal.inc("alpha", "redirect" as (typeof UPSTREAM_STATUSES)[number]),
  ).toThrow();
  expect(() =>
    metrics.indexerErrorsTotal.inc(
      "alpha",
      "bad_reason" as (typeof UPSTREAM_ERROR_REASONS)[number],
    ),
  ).toThrow();

  for (const status of UPSTREAM_STATUSES) {
    metrics.indexerRequestsTotal.inc("alpha", status);
  }
  for (const reason of UPSTREAM_ERROR_REASONS) {
    metrics.indexerErrorsTotal.inc("alpha", reason);
  }
  expect(registry.get("aggregator_indexer_requests_total", ["alpha", "timeout"])).toBe(1);
  expect(registry.get("aggregator_indexer_errors_total", ["alpha", "invalid_response"])).toBe(1);
});

test("metrics reject unsupported labels and request-data labels", () => {
  const registry = createRegistry();
  const typed = createAggregatorMetrics(registry);
  typed.indexerRequestsTotal.inc("alpha", "success");
  typed.indexerErrorsTotal.inc("alpha", "network");
  const rendered = registry.render();

  const labelNames = new Set<string>();
  for (const match of rendered.matchAll(/\{([^}]*)\}/g)) {
    for (const pair of match[1].split(",")) {
      const name = pair.split("=")[0];
      if (name !== "le") {
        labelNames.add(name);
      }
    }
  }
  expect([...labelNames].sort()).toEqual(["indexer", "reason", "status"]);

  const raw = registry.counter("extra_labels_metric", "Help", ["indexer"]);
  expect(() => raw.inc(["alpha"], 1)).not.toThrow();
  expect(() => raw.inc(["a-query-value"], 1)).not.toThrow();
  expect(() => raw.inc(["too", "many"], 1)).toThrow();
  expect(() =>
    registry.counter("should_not_accept", "Help", []).inc({ query: "matrix" }),
  ).toThrow();
  expect(rendered).not.toContain("matrix");
});

test("histogram unlabeled output has buckets sum and count", () => {
  const registry = createRegistry();
  const histogram = registry.histogram("h", "Help", [], [1, 5]);
  histogram.observe(0.5);
  histogram.observe(10);
  const rendered = registry.render();
  expect(rendered).toContain('h_bucket{le="1"} 1');
  expect(rendered).toContain('h_bucket{le="5"} 1');
  expect(rendered).toContain('h_bucket{le="+Inf"} 2');
  expect(rendered).toContain("h_sum 10.5");
  expect(rendered).toContain("h_count 2");
});

test("gauge supports set and decrement below zero like Prometheus gauges", () => {
  const registry = createRegistry();
  const gauge = registry.gauge("g", "Help", ["x"]);
  gauge.set(5, ["a"]);
  expect(registry.get("g", ["a"])).toBe(5);
  gauge.dec(["a"], 2);
  expect(registry.get("g", ["a"])).toBe(3);
  gauge.inc(["a"], 4);
  expect(registry.get("g", ["a"])).toBe(7);
});

test("quota metrics preregister configured units and quota store health", () => {
  const registry = createRegistry();
  const metrics = createAggregatorMetrics(registry, {
    indexers: ["alpha"],
    quotas: [
      { indexer: "alpha", unit: "api" },
      { indexer: "alpha", unit: "nzb" },
    ],
    quotaStore: true,
  });
  const rendered = registry.render();
  for (const unit of ["api", "nzb"]) {
    expect(rendered).toContain(`aggregator_indexer_quota_limit{indexer="alpha",unit="${unit}"} 0`);
    expect(rendered).toContain(`aggregator_indexer_quota_used{indexer="alpha",unit="${unit}"} 0`);
    expect(rendered).toContain(
      `aggregator_indexer_quota_exhausted{indexer="alpha",unit="${unit}"} 0`,
    );
    expect(rendered).toContain(
      `aggregator_indexer_quota_resets_at_seconds{indexer="alpha",unit="${unit}"} 0`,
    );
  }
  expect(rendered).toContain("aggregator_quota_store_up 0");
  for (const op of ["reserve", "mark", "refresh"]) {
    expect(rendered).toContain(`aggregator_quota_store_errors_total{op="${op}"} 0`);
  }

  metrics.indexerQuotaLimit.set("alpha", "api", 100);
  metrics.indexerQuotaUsed.set("alpha", "api", 42);
  metrics.indexerQuotaExhausted.set("alpha", "api", 1);
  metrics.indexerQuotaResetsAtSeconds.set("alpha", "api", 1800000000);
  metrics.quotaStoreUp.set(0);
  metrics.quotaStoreErrorsTotal.inc("reserve");
  const updated = registry.render();
  expect(updated).toContain('aggregator_indexer_quota_limit{indexer="alpha",unit="api"} 100');
  expect(updated).toContain('aggregator_indexer_quota_used{indexer="alpha",unit="api"} 42');
  expect(updated).toContain('aggregator_indexer_quota_exhausted{indexer="alpha",unit="api"} 1');
  expect(updated).toContain(
    'aggregator_indexer_quota_resets_at_seconds{indexer="alpha",unit="api"} 1800000000',
  );
  expect(updated).toContain("aggregator_quota_store_up 0");
  expect(updated).toContain('aggregator_quota_store_errors_total{op="reserve"} 1');
});

test("quota store metrics are absent when quotas are not configured and helpers validate enums", () => {
  const registry = createRegistry();
  const metrics = createAggregatorMetrics(registry);
  const rendered = registry.render();
  expect(rendered).not.toContain("aggregator_quota_store_up");
  expect(rendered).not.toContain("aggregator_quota_store_errors_total");
  // No-op helpers must not throw when quota store metrics are not registered.
  metrics.quotaStoreUp.set(0);
  metrics.quotaStoreErrorsTotal.inc("reserve");
  expect(() => metrics.indexerQuotaUsed.set("alpha", "other" as "api", 1)).toThrow();
  const withStore = createAggregatorMetrics(registry, { quotaStore: true });
  expect(() => withStore.quotaStoreErrorsTotal.inc("other" as "reserve")).toThrow();
});

test("unlimited quota limit renders as +Inf and counted:false omits the used series", () => {
  const registry = createRegistry();
  const metrics = createAggregatorMetrics(registry, {
    indexers: ["alpha"],
    quotas: [
      { indexer: "alpha", unit: "api", counted: true },
      { indexer: "alpha", unit: "nzb", counted: false },
    ],
  });
  metrics.indexerQuotaLimit.set("alpha", "api", Number.POSITIVE_INFINITY);
  metrics.indexerQuotaUsed.set("alpha", "api", 7);
  metrics.indexerQuotaExhausted.set("alpha", "api", 0);
  metrics.indexerQuotaResetsAtSeconds.set("alpha", "api", 1800000000);
  metrics.indexerQuotaLimit.set("alpha", "nzb", Number.POSITIVE_INFINITY);
  metrics.indexerQuotaExhausted.set("alpha", "nzb", 0);
  metrics.indexerQuotaResetsAtSeconds.set("alpha", "nzb", 1800000000);

  const rendered = registry.render();
  expect(rendered).toContain('aggregator_indexer_quota_limit{indexer="alpha",unit="api"} +Inf');
  expect(rendered).toContain('aggregator_indexer_quota_used{indexer="alpha",unit="api"} 7');
  expect(rendered).toContain('aggregator_indexer_quota_limit{indexer="alpha",unit="nzb"} +Inf');
  expect(rendered).not.toContain('aggregator_indexer_quota_used{indexer="alpha",unit="nzb"}');
  expect(registry.get("aggregator_indexer_quota_limit", ["alpha", "api"])).toBe(
    Number.POSITIVE_INFINITY,
  );
});
