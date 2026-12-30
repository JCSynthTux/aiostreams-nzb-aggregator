import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const dashboardKey = "aiostreams-nzb-aggregator.json";
const dashboardPath = resolve(repoRoot, "deploy/grafana/dashboards", dashboardKey);
const configMapPath = resolve(repoRoot, "deploy/grafana/dashboard-configmap.yaml");

const dashboard = readFileSync(dashboardPath, "utf8");
const indented = dashboard
  .replace(/\n$/, "")
  .split("\n")
  .map((line) => `    ${line}`)
  .join("\n");

const configMap = [
  `# Generated from deploy/grafana/dashboards/${dashboardKey} by`,
  "# scripts/gen-dashboard-configmap.ts. Do not edit by hand.",
  "# Regenerate with: bun run scripts/gen-dashboard-configmap.ts",
  "# The grafana_dashboard label is picked up by the kube-prometheus-stack",
  "# Grafana sidecar (sidecar.dashboards.label=grafana_dashboard, labelValue=1).",
  "apiVersion: v1",
  "kind: ConfigMap",
  "metadata:",
  "  name: aiostreams-nzb-aggregator-dashboard",
  "  labels:",
  "    app.kubernetes.io/name: aiostreams-nzb-aggregator",
  '    grafana_dashboard: "1"',
  "data:",
  `  ${dashboardKey}: |`,
  indented,
  "",
].join("\n");

writeFileSync(configMapPath, configMap, "utf8");
console.log(`wrote ${configMapPath} (${Buffer.byteLength(configMap)} bytes)`);
