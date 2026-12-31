import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createAggregatorMetrics, createRegistry } from "../src/metrics.ts";

interface Target {
  expr?: string;
  refId?: string;
  datasource?: { type?: string; uid?: string };
}

interface Panel {
  id: number;
  title: string;
  description?: string;
  type: string;
  datasource?: { type?: string; uid?: string };
  fieldConfig?: {
    defaults?: {
      min?: number;
      noValue?: string;
      unit?: string;
      decimals?: number;
      mappings?: Array<{ type?: string; options?: Record<string, { text?: string }> }>;
      custom?: { spanNulls?: boolean | number };
    };
  };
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
  schemaVersion: number;
  refresh: string;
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

describe("Grafana dashboard", () => {
  test("is a Grafana 10/11 dashboard with datasource and filter variables", () => {
    expect(dashboard.uid).toBe("aiostreams-nzb-aggregator");
    expect(dashboard.schemaVersion).toBeGreaterThanOrEqual(39);
    expect(dashboard.refresh).toBe("30s");
    expect(dashboard.time).toEqual({ from: "now-6h", to: "now" });
    expect(dashboard.panels.length).toBe(23);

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

    for (const panel of dashboard.panels) {
      if (panel.type === "row") {
        expect(panel.title).toBe("Quotas");
        expect(panel.datasource).toBeUndefined();
        continue;
      }
      expect(panel.datasource).toEqual(expectedDatasource);
      expect(panel.targets?.length ?? 0).toBeGreaterThan(0);
      const isLatency = panel.title.toLowerCase().includes("latency");
      if (isLatency) {
        // Latency panels carry the last quantile across quiet periods and show a gap only
        // after the 30-minute window has no observations, so they do not force noValue "0".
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
    expect(panelTypes).toEqual(new Set(["row", "stat", "timeseries", "bargauge", "table"]));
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
      expect(panel.fieldConfig?.defaults?.unit).toBe("s");
      expect(panel.fieldConfig?.defaults?.decimals).toBe(2);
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
  });

  test("active upstream request panels show five-minute peaks", () => {
    const peakStat = dashboard.panels.find((panel) => panel.title === "Peak in-flight (5m)");
    expect(peakStat?.type).toBe("stat");
    expect(peakStat?.targets?.[0]?.expr).toBe(
      'sum(max_over_time(aggregator_active_upstream_requests{instance=~"$instance", indexer=~"$indexer"}[5m]))',
    );

    const perIndexer = dashboard.panels.find(
      (panel) => panel.title === "Peak in-flight upstream requests per indexer (5m)",
    );
    expect(perIndexer?.type).toBe("timeseries");
    expect(perIndexer?.targets?.[0]?.expr).toBe(
      'sum by (indexer) (max_over_time(aggregator_active_upstream_requests{instance=~"$instance", indexer=~"$indexer"}[5m]))',
    );

    for (const panel of [peakStat, perIndexer]) {
      const description = panel?.description ?? "";
      expect(description.toLowerCase()).toContain("instantaneous");
      expect(description).toContain("max_over_time");
      expect(description).toContain("last 5 minutes");
    }
  });

  test("unlimited quota targets are excluded from percentage panels and shown as unlimited in the limits table", () => {
    for (const title of ["API quota used %", "NZB quota used %"]) {
      const panel = dashboard.panels.find((entry) => entry.title === title);
      expect(panel).toBeDefined();
      const expr = panel?.targets?.[0]?.expr ?? "";
      expect(expr).toContain("aggregator_indexer_quota_used");
      expect(expr).toContain("aggregator_indexer_quota_limit");
      expect(expr).toContain("and on(instance, indexer, unit)");
      expect(expr).toContain("< Inf");
      expect(expr).toContain("clamp_min(");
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
