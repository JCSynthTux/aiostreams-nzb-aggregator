import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createAggregatorMetrics, createRegistry } from "../src/metrics.ts";

interface Target {
  expr?: string;
  refId?: string;
  instant?: boolean;
  format?: string;
  datasource?: { type?: string; uid?: string };
}

interface ThresholdStep {
  color?: string;
  value?: number | null;
}

interface FieldOverride {
  matcher?: { id?: string; options?: string };
  properties?: Array<{ id?: string; value?: unknown }>;
}

interface PanelOptions {
  graphMode?: string;
  orientation?: string;
  textMode?: string;
  reduceOptions?: { calcs?: string[]; fields?: string; values?: boolean };
  legend?: { displayMode?: string; placement?: string; showLegend?: boolean };
  tooltip?: { mode?: string; sort?: string };
  xField?: string;
  showValue?: string;
  barWidth?: number;
  groupWidth?: number;
}

interface Panel {
  id: number;
  title: string;
  description?: string;
  type: string;
  collapsed?: boolean;
  panels?: Panel[];
  gridPos?: { h: number; w: number; x: number; y: number };
  datasource?: { type?: string; uid?: string };
  fieldConfig?: {
    defaults?: {
      min?: number;
      max?: number;
      noValue?: string;
      unit?: string;
      decimals?: number;
      mappings?: Array<{
        type?: string;
        options?: Record<string, { text?: string; color?: string }>;
      }>;
      custom?: {
        spanNulls?: boolean | number;
        drawStyle?: string;
        stacking?: { mode?: string };
      };
      thresholds?: { mode?: string; steps?: ThresholdStep[] };
    };
    overrides?: FieldOverride[];
  };
  options?: PanelOptions;
  targets?: Target[];
  transformations?: Array<{ id?: string; options?: Record<string, unknown> }>;
}

interface Variable {
  name: string;
  type: string;
  query?: string | { query?: string };
  multi?: boolean;
  includeAll?: boolean;
  allValue?: string;
  regex?: string;
}

interface Dashboard {
  uid: string;
  title: string;
  description?: string;
  editable?: boolean;
  graphTooltip?: number;
  schemaVersion: number;
  refresh: string;
  timezone?: string;
  tags?: string[];
  time: { from: string; to: string };
  panels: Panel[];
  templating: { list: Variable[] };
}

interface ConfigMap {
  apiVersion?: string;
  kind?: string;
  metadata?: { name?: string; labels?: Record<string, string> };
  data?: Record<string, string>;
}

interface DashboardProvider {
  providers?: Array<{ name?: string; type?: string; options?: { path?: string } }>;
}

const repoRoot = resolve(import.meta.dir, "..");
const dashboardKey = "aiostreams-nzb-aggregator.json";
const dashboardPath = resolve(repoRoot, "deploy/grafana/dashboards", dashboardKey);
const configMapPath = resolve(repoRoot, "deploy/grafana/dashboard-configmap.yaml");
const dashboardsProvisioningPath = resolve(
  repoRoot,
  "deploy/grafana/provisioning/dashboards/dashboards.yaml",
);
const datasourcesProvisioningPath = resolve(
  repoRoot,
  "deploy/grafana/provisioning/datasources/datasources.yaml",
);

const dashboardText = readFileSync(dashboardPath, "utf8");
const dashboard = JSON.parse(dashboardText) as Dashboard;
const expectedDatasource = { type: "prometheus", uid: `\${DS_PROMETHEUS}` };

const sectionTitles = ["Overview", "Search", "Indexers", "NZB grabs", "Quotas", "Errors & health"];

const semanticColors = {
  green: "#73BF69",
  yellow: "#FADE2A",
  red: "#F2495C",
};

function variableQueryText(query: Variable["query"]): string {
  if (typeof query === "string") {
    return query;
  }
  return query?.query ?? "";
}

function definedMetrics(): Set<string> {
  const registry = createRegistry();
  createAggregatorMetrics(registry, {
    indexers: ["alpha"],
    quotas: [
      { indexer: "alpha", unit: "api" },
      { indexer: "alpha", unit: "nzb" },
    ],
    quotaStore: true,
  });
  const defined = new Set<string>();
  for (const line of registry.render().split("\n")) {
    const match = /^# TYPE (\S+) (\S+)$/.exec(line);
    if (!match) {
      continue;
    }
    const [, name, kind] = match;
    defined.add(name);
    if (kind === "histogram") {
      defined.add(`${name}_bucket`);
      defined.add(`${name}_sum`);
      defined.add(`${name}_count`);
    }
  }
  return defined;
}

function exprMetrics(expr: string): string[] {
  return expr.match(/\baggregator_[a-zA-Z0-9_]*/g) ?? [];
}

function allPanelTargets(): Array<{ panel: Panel; target: Target }> {
  return dashboard.panels.flatMap((panel) =>
    (panel.targets ?? []).map((target) => ({ panel, target })),
  );
}

function nonRowPanels(): Panel[] {
  return dashboard.panels.filter((panel) => panel.type !== "row");
}

describe("Grafana dashboard", () => {
  test("is a Grafana 10/11 dashboard with datasource and filter variables", () => {
    expect(dashboard.uid).toBe("aiostreams-nzb-aggregator");
    expect(dashboard.schemaVersion).toBeGreaterThanOrEqual(39);
    expect(dashboard.refresh).toBe("30s");
    expect(dashboard.time).toEqual({ from: "now-6h", to: "now" });
    expect(dashboard.timezone).toBe("browser");
    expect(dashboard.editable).toBe(true);
    expect(dashboard.graphTooltip).toBe(1);
    expect(dashboard.description?.length ?? 0).toBeGreaterThan(20);
    expect(dashboard.tags).toEqual(["aiostreams", "newznab", "nzb"]);
    expect(dashboard.panels.length).toBe(31);

    const variables = dashboard.templating.list;
    const datasource = variables.find((variable) => variable.type === "datasource");
    expect(datasource).toBeDefined();
    expect(datasource?.name).toBe("DS_PROMETHEUS");
    expect(datasource?.query).toBe("prometheus");

    const instance = variables.find((variable) => variable.name === "instance");
    expect(instance).toBeDefined();
    expect(instance?.type).toBe("query");
    expect(variableQueryText(instance?.query)).toBe(
      "label_values(aggregator_searches_total, instance)",
    );
    expect(instance?.includeAll).toBe(true);

    const indexer = variables.find((variable) => variable.name === "indexer");
    expect(indexer).toBeDefined();
    expect(indexer?.type).toBe("query");
    expect(variableQueryText(indexer?.query)).toBe(
      "label_values(aggregator_indexer_requests_total, indexer)",
    );
    expect(indexer?.multi).toBe(true);
    expect(indexer?.includeAll).toBe(true);
    expect(indexer?.allValue).toBe(".*");
    expect(indexer?.regex).toBe("/.*/");

    const rows = dashboard.panels.filter((panel) => panel.type === "row");
    expect(rows.map((panel) => panel.title)).toEqual(sectionTitles);
    for (const row of rows) {
      expect(row.collapsed).toBe(false);
      expect(row.datasource).toBeUndefined();
      expect(row.panels).toEqual([]);
    }

    for (const panel of dashboard.panels) {
      if (panel.type === "row") {
        continue;
      }
      expect(panel.datasource).toEqual(expectedDatasource);
      expect(panel.targets?.length ?? 0).toBeGreaterThan(0);
      expect(panel.description?.length ?? 0).toBeGreaterThan(0);
      const isLatency = panel.title.toLowerCase().includes("latency");
      if (isLatency) {
        // Latency panels carry the last quantile across quiet periods and show a gap only
        // after the 30-minute/1-hour window has no observations, so they do not force noValue "0".
        expect(panel.fieldConfig?.defaults?.noValue).toBeUndefined();
        expect(panel.fieldConfig?.defaults?.custom?.spanNulls).toBe(true);
      } else {
        expect(panel.fieldConfig?.defaults?.noValue).toBe("0");
      }
      expect(panel.fieldConfig?.defaults?.min).toBe(0);
      for (const target of panel.targets ?? []) {
        expect(target.datasource).toEqual(expectedDatasource);
      }
    }

    const panelTypes = new Set(dashboard.panels.map((panel) => panel.type));
    expect(panelTypes).toEqual(
      new Set(["row", "stat", "timeseries", "bargauge", "table", "barchart", "heatmap"]),
    );
  });

  test("panels are grouped under section rows with a valid non-overlapping grid", () => {
    const rows = dashboard.panels.filter((panel) => panel.type === "row");
    expect(rows.map((panel) => panel.title)).toEqual(sectionTitles);

    const panelIds = dashboard.panels.map((panel) => panel.id);
    expect(new Set(panelIds).size).toBe(panelIds.length);
    for (const panel of dashboard.panels) {
      if (panel.type !== "row") {
        expect(Number.isInteger(panel.id)).toBe(true);
      }
    }

    let currentSection: string | undefined;
    let rowIndex = 0;
    for (const panel of dashboard.panels) {
      const gridPos = panel.gridPos;
      expect(gridPos).toBeDefined();
      if (!gridPos) {
        continue;
      }
      expect(Number.isInteger(gridPos.x)).toBe(true);
      expect(Number.isInteger(gridPos.y)).toBe(true);
      expect(gridPos.x).toBeGreaterThanOrEqual(0);
      expect(gridPos.y).toBeGreaterThanOrEqual(0);
      expect(gridPos.w).toBeGreaterThan(0);
      expect(gridPos.h).toBeGreaterThan(0);
      expect(gridPos.x + gridPos.w).toBeLessThanOrEqual(24);

      if (panel.type === "row") {
        expect(gridPos).toEqual({ h: 1, w: 24, x: 0, y: gridPos.y });
        expect(panel.title).toBe(sectionTitles[rowIndex]);
        rowIndex += 1;
        currentSection = panel.title;
        continue;
      }

      expect(currentSection).toBeDefined();
      const currentRow = rows.find((row) => row.title === currentSection);
      expect(gridPos.y).toBeGreaterThanOrEqual((currentRow?.gridPos?.y ?? 0) + 1);
    }
    expect(rowIndex).toBe(sectionTitles.length);

    // Panels may not overlap each other or any section row.
    for (let i = 0; i < dashboard.panels.length; i += 1) {
      for (let j = i + 1; j < dashboard.panels.length; j += 1) {
        const a = dashboard.panels[i];
        const b = dashboard.panels[j];
        const pa = a.gridPos;
        const pb = b.gridPos;
        if (!pa || !pb) {
          continue;
        }
        const overlap =
          pa.x < pb.x + pb.w && pb.x < pa.x + pa.w && pa.y < pb.y + pb.h && pb.y < pa.y + pa.h;
        expect(overlap).toBe(false);
      }
    }

    // Retained panels keep their original ids so Grafana view state survives the restructure.
    const retainedIds: Record<string, number> = {
      "Search rate (req/s)": 1,
      "NZB grabs (24h)": 2,
      "Upstream error ratio (5m)": 4,
      "Peak in-flight (5m)": 5,
      "Search latency (p50 / p90 / p99)": 6,
      "Upstream latency per indexer (p50 / p90)": 7,
      "Requests by indexer and status": 8,
      "Errors by indexer and reason": 9,
      "Results per indexer (per 5m)": 10,
      "Results share by indexer (24h)": 11,
      "Grabs by indexer (24h)": 12,
      "Grab rate per indexer": 13,
      "Grab latency (p50 / p90 / p99)": 14,
      "Errors table (24h)": 16,
      "API quota used (%) — limited indexers": 18,
      "NZB quota used (%) — limited indexers": 19,
      "Quota exhausted": 20,
      "Quota store up": 21,
      "Resets at": 22,
      "Quota limits": 23,
    };
    for (const [title, id] of Object.entries(retainedIds)) {
      expect(dashboard.panels.find((panel) => panel.title === title)?.id).toBe(id);
    }
    expect(rows.find((row) => row.title === "Quotas")?.id).toBe(17);
    expect(rows.find((row) => row.title === "Overview")?.id).toBeGreaterThanOrEqual(100);

    const newPanelIds = [
      "Searches (24h)",
      "Upstream requests by indexer",
      "Peak upstream concurrency (5m)",
      "Store errors",
    ];
    for (const title of newPanelIds) {
      expect(dashboard.panels.find((panel) => panel.title === title)?.id).toBeGreaterThanOrEqual(
        100,
      );
    }
  });

  test("every panel query references only metrics defined in src/metrics.ts", () => {
    const defined = definedMetrics();
    expect(defined.size).toBeGreaterThan(0);

    const targets = allPanelTargets();
    expect(targets.length).toBeGreaterThanOrEqual(16);

    for (const { panel, target } of targets) {
      const expr = target.expr ?? "";
      expect(expr.length).toBeGreaterThan(0);
      expect(expr).toContain("aggregator_");
      const metrics = exprMetrics(expr);
      expect(metrics.length).toBeGreaterThan(0);
      for (const metric of metrics) {
        expect(defined.has(metric)).toBe(true);
      }
      expect(expr).toContain('instance=~"$instance"');
      expect(panel.title.length).toBeGreaterThan(0);
    }

    const allExprs = targets.map(({ target }) => target.expr ?? "").join("\n");
    const requiredMetrics = [
      "aggregator_searches_total",
      "aggregator_search_duration_seconds_bucket",
      "aggregator_search_results_total",
      "aggregator_indexer_requests_total",
      "aggregator_indexer_request_duration_seconds_bucket",
      "aggregator_indexer_errors_total",
      "aggregator_active_upstream_requests",
      "aggregator_grabs_total",
      "aggregator_grab_duration_seconds_bucket",
      "aggregator_indexer_quota_limit",
      "aggregator_indexer_quota_used",
      "aggregator_indexer_quota_exhausted",
      "aggregator_indexer_quota_resets_at_seconds",
      "aggregator_quota_store_up",
      "aggregator_quota_store_errors_total",
    ];
    for (const metric of requiredMetrics) {
      expect(allExprs).toContain(metric);
    }

    for (const variable of dashboard.templating.list) {
      const queryText = variableQueryText(variable.query);
      for (const metric of queryText.match(/\baggregator_[a-zA-Z0-9_]*/g) ?? []) {
        expect(defined.has(metric)).toBe(true);
      }
    }
  });

  test("latency quantiles guard NaN and use 30m/1h windows with units and decimals", () => {
    const latencyPanels = dashboard.panels.filter((panel) =>
      panel.title.toLowerCase().includes("latency"),
    );
    expect(latencyPanels.length).toBe(3);
    for (const panel of latencyPanels) {
      expect(panel.type).toBe("timeseries");
      // Defaults keep Grafana's "s" unit; the override pins the displayed unit to fixed
      // seconds so legends and axes do not mix "ms" and "s" values.
      expect(panel.fieldConfig?.defaults?.unit).toBe("s");
      expect(panel.fieldConfig?.defaults?.decimals).toBe(2);
      const unitOverride = panel.fieldConfig?.overrides?.find(
        (entry) => entry.matcher?.id === "byRegexp" && entry.matcher.options === "/.*/",
      );
      expect(unitOverride?.properties?.[0]?.id).toBe("unit");
      expect(unitOverride?.properties?.[0]?.value).toBe("suffix:s");
      expect(panel.description?.toLowerCase()).toContain("fixed seconds");
      const isGrab = panel.title.startsWith("Grab latency");
      for (const target of panel.targets ?? []) {
        const expr = target.expr ?? "";
        expect(expr).toContain("histogram_quantile(");
        expect(expr.endsWith(">= 0")).toBe(true);
        expect(expr).not.toContain("[5m]");
        if (isGrab) {
          expect(expr).toContain("[1h]");
          expect(expr).not.toContain("[30m]");
        } else {
          expect(expr).toContain("[30m]");
          expect(expr).not.toContain("[1h]");
        }
      }
    }
    for (const { panel, target } of allPanelTargets()) {
      if (!panel.title.toLowerCase().includes("latency")) {
        expect(target.expr ?? "").not.toContain("histogram_quantile(");
      }
    }

    const errorRatio = dashboard.panels.find(
      (panel) => panel.title === "Upstream error ratio (5m)",
    );
    const errorRatioExpr = errorRatio?.targets?.[0]?.expr ?? "";
    expect(errorRatioExpr).toContain("clamp_min(");
    expect(errorRatioExpr).toContain("[5m]");
    expect(errorRatio?.fieldConfig?.defaults?.unit).toBe("percentunit");
    expect(errorRatio?.fieldConfig?.defaults?.thresholds?.steps?.map((step) => step.value)).toEqual(
      [null, 0.02, 0.1],
    );
  });

  test("active upstream request panels show five-minute peaks including the concurrency bar chart", () => {
    const peakStat = dashboard.panels.find((panel) => panel.title === "Peak in-flight (5m)");
    expect(peakStat?.type).toBe("stat");
    expect(peakStat?.targets?.[0]?.expr).toBe(
      'sum(max_over_time(aggregator_active_upstream_requests{instance=~"$instance", indexer=~"$indexer"}[5m]))',
    );

    const oldTimeseries = dashboard.panels.find(
      (panel) => panel.title === "Peak in-flight upstream requests per indexer (5m)",
    );
    expect(oldTimeseries).toBeUndefined();

    const concurrency = dashboard.panels.find(
      (panel) => panel.title === "Peak upstream concurrency (5m)",
    );
    expect(concurrency?.type).toBe("barchart");
    expect(concurrency?.id).toBeGreaterThanOrEqual(100);
    expect(concurrency?.targets?.[0]?.expr).toBe(
      'sum by (indexer) (max_over_time(aggregator_active_upstream_requests{instance=~"$instance", indexer=~"$indexer"}[5m]))',
    );
    expect(concurrency?.targets?.[0]?.instant).toBe(true);
    expect(concurrency?.targets?.[0]?.format).toBe("table");
    expect(concurrency?.options?.xField).toBe("indexer");
    expect(concurrency?.options?.orientation).toBe("horizontal");
    expect(concurrency?.options?.showValue).toBe("auto");
    expect(concurrency?.options?.barWidth).toBe(0.7);
    expect(concurrency?.options?.groupWidth).toBe(0.7);
    expect(concurrency?.fieldConfig?.defaults?.unit).toBe("short");
    expect(concurrency?.fieldConfig?.defaults?.min).toBe(0);
    expect(concurrency?.fieldConfig?.defaults?.decimals).toBe(0);
    // Grafana 11's barchart does not pass field decimals to its axis tick filter, so an
    // override clears decimals on the value field; this avoids duplicate rounded tick labels.
    const decimalsOverride = concurrency?.fieldConfig?.overrides?.find(
      (entry) => entry.matcher?.id === "byName" && entry.matcher.options === "Value",
    );
    expect(decimalsOverride?.properties?.[0]?.id).toBe("decimals");
    expect(decimalsOverride?.properties?.[0]?.value).toBeNull();

    for (const panel of [peakStat, concurrency]) {
      const description = panel?.description ?? "";
      expect(description.toLowerCase()).toContain("instantaneous");
      expect(description).toContain("max_over_time");
      expect(description).toContain("last 5 minutes");
    }
  });

  test("status, quota and health panels use semantic colors, units and mappings", () => {
    const statusPanel = dashboard.panels.find(
      (panel) => panel.title === "Requests by indexer and status",
    );
    expect(statusPanel?.type).toBe("timeseries");
    expect(statusPanel?.fieldConfig?.defaults?.custom?.drawStyle).toBe("bars");
    expect(statusPanel?.fieldConfig?.defaults?.custom?.stacking?.mode).toBe("normal");
    expect(statusPanel?.fieldConfig?.defaults?.unit).toBe("reqps");
    const overrides = statusPanel?.fieldConfig?.overrides ?? [];
    const expectOverride = (pattern: string, color: string) => {
      const override = overrides.find(
        (entry) => entry.matcher?.id === "byRegexp" && entry.matcher.options === pattern,
      );
      expect(override).toBeDefined();
      expect(override?.properties?.[0]?.id).toBe("color");
      const colorValue = override?.properties?.[0]?.value as
        | { mode?: string; fixedColor?: string }
        | undefined;
      expect(colorValue?.mode).toBe("fixed");
      expect(colorValue?.fixedColor).toBe(color);
    };
    expectOverride("/success/", semanticColors.green);
    expectOverride("/error/", semanticColors.red);
    expectOverride("/timeout/", semanticColors.yellow);

    const storeErrors = dashboard.panels.find((panel) => panel.title === "Store errors");
    expect(storeErrors?.type).toBe("timeseries");
    expect(storeErrors?.targets?.[0]?.expr).toBe(
      'sum by (op) (rate(aggregator_quota_store_errors_total{instance=~"$instance"}[5m]))',
    );
    expect(storeErrors?.fieldConfig?.defaults?.unit).toBe("reqps");

    const storeUp = dashboard.panels.find((panel) => panel.title === "Quota store up");
    const storeUpMapping = storeUp?.fieldConfig?.defaults?.mappings?.[0]?.options;
    expect(storeUpMapping?.["1"]?.text).toBe("UP");
    expect(storeUpMapping?.["0"]?.text).toBe("DOWN");
    expect(storeUp?.fieldConfig?.defaults?.thresholds?.steps?.at(-1)?.color).toBe(
      semanticColors.green,
    );

    const exhausted = dashboard.panels.find((panel) => panel.title === "Quota exhausted");
    expect(exhausted?.targets?.[0]?.expr).toContain("aggregator_indexer_quota_exhausted");
    expect(exhausted?.targets?.[0]?.expr).toContain("== 1");
    expect(exhausted?.targets?.[0]?.instant).toBe(true);
    const exhaustedMapping = exhausted?.fieldConfig?.defaults?.mappings?.[0];
    expect(exhaustedMapping?.type).toBe("value");
    expect(exhaustedMapping?.options?.["1"]?.text).toBe("EXHAUSTED");
    expect(exhaustedMapping?.options?.["1"]?.color).toBe(semanticColors.red);
    expect(exhaustedMapping?.options?.["0"]?.text).toBe("OK");
    expect(exhaustedMapping?.options?.["0"]?.color).toBe(semanticColors.green);

    const resets = dashboard.panels.find((panel) => panel.title === "Resets at");
    expect(resets?.type).toBe("table");
    expect(resets?.fieldConfig?.defaults?.unit).toBe("short");
    expect(resets?.targets?.[0]?.expr).toContain("aggregator_indexer_quota_resets_at_seconds");
    expect(resets?.targets?.[0]?.expr).toContain("1000 *");
    expect(resets?.targets?.[0]?.instant).toBe(true);
    const resetsUnitOverride = resets?.fieldConfig?.overrides?.find(
      (entry) => entry.matcher?.id === "byName" && entry.matcher.options === "Resets at",
    );
    expect(resetsUnitOverride?.properties?.[0]?.id).toBe("unit");
    expect(resetsUnitOverride?.properties?.[0]?.value).toBe("dateTimeAsIso");
  });

  test("search duration histogram fills the Search section with a heatmap", () => {
    const histogram = dashboard.panels.find((panel) => panel.title === "Search duration histogram");
    expect(histogram?.type).toBe("heatmap");
    expect(histogram?.id).toBeGreaterThanOrEqual(100);
    expect(histogram?.targets?.[0]?.expr).toBe(
      'sum by (le) (rate(aggregator_search_duration_seconds_bucket{instance=~"$instance"}[5m]))',
    );
    expect(histogram?.targets?.[0]?.format).toBe("heatmap");
    expect(histogram?.fieldConfig?.defaults?.unit).toBe("short");
  });

  test("polish: stat panels, legends, tooltips and thresholds follow the dashboard style", () => {
    for (const panel of nonRowPanels()) {
      const defaults = panel.fieldConfig?.defaults;
      expect(defaults?.min).toBe(0);
      expect(defaults?.thresholds?.mode).toBe("absolute");
      expect(defaults?.thresholds?.steps?.length ?? 0).toBeGreaterThan(0);
      if (panel.type === "stat") {
        expect(panel.options?.graphMode).toBe("area");
        expect(panel.options?.orientation).toBe("auto");
        expect(panel.options?.textMode).toBe("auto");
        expect(panel.options?.reduceOptions?.calcs).toEqual(["lastNotNull"]);
        expect(panel.options?.reduceOptions?.values).toBe(false);
      }
      if (panel.type === "timeseries" || panel.type === "barchart") {
        expect(panel.options?.tooltip).toEqual({ mode: "multi", sort: "desc" });
      }
      if (panel.type === "timeseries") {
        const showLegend = panel.title !== "Search rate (req/s)";
        expect(panel.options?.legend?.showLegend).toBe(showLegend);
        expect(panel.options?.legend?.placement).toBe("bottom");
      }
    }

    for (const title of [
      "API quota used (%) — limited indexers",
      "NZB quota used (%) — limited indexers",
    ]) {
      const panel = dashboard.panels.find((entry) => entry.title === title);
      expect(panel?.type).toBe("bargauge");
      expect(panel?.fieldConfig?.defaults?.unit).toBe("percentunit");
      expect(panel?.fieldConfig?.defaults?.max).toBe(1);
      expect(panel?.fieldConfig?.defaults?.thresholds?.steps?.map((step) => step.value)).toEqual([
        null,
        0.7,
        0.9,
      ]);
    }
  });

  test("unlimited quota targets are excluded from percentage panels and shown as unlimited in the limits table", () => {
    for (const title of [
      "API quota used (%) — limited indexers",
      "NZB quota used (%) — limited indexers",
    ]) {
      const panel = dashboard.panels.find((entry) => entry.title === title);
      expect(panel).toBeDefined();
      expect(panel?.description).toContain("Unlimited indexers are omitted; see Quota limits.");
      const expr = panel?.targets?.[0]?.expr ?? "";
      expect(expr).toContain("aggregator_indexer_quota_used");
      expect(expr).toContain("aggregator_indexer_quota_limit");
      expect(expr).toContain("and on(instance, indexer, unit)");
      expect(expr).toContain("< Inf");
      expect(expr).toContain("clamp_min(");
      expect(expr).not.toContain("100 *");
    }

    const limits = dashboard.panels.find((panel) => panel.title === "Quota limits");
    expect(limits).toBeDefined();
    expect(limits?.type).toBe("table");
    const exprs = (limits?.targets ?? []).map((target) => target.expr ?? "");
    expect(exprs.some((expr) => expr.includes("aggregator_indexer_quota_limit"))).toBe(true);
    expect(exprs.some((expr) => expr.includes("aggregator_indexer_quota_used"))).toBe(true);
    const mappings = limits?.fieldConfig?.defaults?.mappings ?? [];
    const unlimitedMapping = mappings.find((mapping) => mapping.options?.["+Inf"] !== undefined);
    expect(unlimitedMapping?.options?.["+Inf"]?.text).toBe("unlimited");
    expect(unlimitedMapping?.type).toBe("value");
    const transformationIds = (limits?.transformations ?? []).map((entry) => entry.id);
    expect(transformationIds).toContain("merge");
    expect(transformationIds).toContain("organize");
    const organize = limits?.transformations?.find((entry) => entry.id === "organize");
    expect(JSON.stringify(organize?.options)).toContain('"Limit"');
    expect(JSON.stringify(organize?.options)).toContain('"Used"');
  });

  test("count totals are rounded to honest integers and the errors table is tall enough for all rows", () => {
    const countPanels: Array<[string, string]> = [
      [
        "Searches (24h)",
        'round(sum(increase(aggregator_searches_total{instance=~"$instance"}[24h])))',
      ],
      [
        "NZB grabs (24h)",
        'round(sum(increase(aggregator_grabs_total{instance=~"$instance", indexer=~"$indexer"}[24h])))',
      ],
      [
        "Results share by indexer (24h)",
        'round(sum by (indexer) (increase(aggregator_search_results_total{instance=~"$instance", indexer=~"$indexer"}[24h])))',
      ],
      [
        "Grabs by indexer (24h)",
        'round(topk(10, sum by (indexer) (increase(aggregator_grabs_total{instance=~"$instance", indexer=~"$indexer"}[24h]))))',
      ],
      [
        "Results per indexer (per 5m)",
        'round(sum by (indexer) (increase(aggregator_search_results_total{instance=~"$instance", indexer=~"$indexer"}[5m])))',
      ],
      [
        "Errors table (24h)",
        'round(sum by (indexer, reason) (increase(aggregator_indexer_errors_total{instance=~"$instance", indexer=~"$indexer"}[24h])))',
      ],
    ];
    for (const [title, expr] of countPanels) {
      const panel = dashboard.panels.find((entry) => entry.title === title);
      expect(panel).toBeDefined();
      expect(panel?.targets?.[0]?.expr).toBe(expr);
      expect(panel?.fieldConfig?.defaults?.decimals).toBe(0);
    }

    // 3 indexers x 5 error reasons = 15 rows; at ~33px per row this needs h=17 (638px).
    const errorsTable = dashboard.panels.find((panel) => panel.title === "Errors table (24h)");
    expect(errorsTable?.gridPos?.h).toBeGreaterThanOrEqual(17);
  });

  test("ConfigMap embeds the dashboard JSON verbatim with the Grafana label", () => {
    const configMap = Bun.YAML.parse(readFileSync(configMapPath, "utf8")) as ConfigMap | null;
    expect(configMap).not.toBeNull();
    expect(configMap?.apiVersion).toBe("v1");
    expect(configMap?.kind).toBe("ConfigMap");
    expect(configMap?.metadata?.labels?.grafana_dashboard).toBe("1");
    expect(configMap?.data?.[dashboardKey]).toBe(dashboardText);
  });

  test("provisioning examples are valid YAML", () => {
    const dashboardsYaml = readFileSync(dashboardsProvisioningPath, "utf8");
    const dashboards = Bun.YAML.parse(dashboardsYaml) as DashboardProvider | null;
    expect(dashboards?.providers?.length).toBeGreaterThan(0);
    expect(dashboards?.providers?.[0]?.type).toBe("file");
    expect(dashboards?.providers?.[0]?.options?.path).toBe("/var/lib/grafana/dashboards");

    const datasourcesYaml = readFileSync(datasourcesProvisioningPath, "utf8");
    expect(() => Bun.YAML.parse(datasourcesYaml)).not.toThrow();
    expect(datasourcesYaml).toContain("type: prometheus");
  });
});
