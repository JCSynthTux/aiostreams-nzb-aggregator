import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { isLogLevel, LOG_LEVELS, type LogLevel } from "./logger";
import { isValidTimeZone, type QuotaUnit } from "./quota-window";

export { redactPath } from "./logger";
export type { QuotaUnit } from "./quota-window";

export const DEFAULT_CATS =
  "2000,2010,2020,2030,2040,2045,2050,2060,2070,2080,2090,5000,5010,5020,5030,5040,5045,5050,5060,5070,5080,5090";

export const DEFAULT_UPSTREAM_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

export const PUBLIC_BASE_URL_UNSET_WARNING =
  "server.publicBaseUrl is unset; enclosure URLs will use the request Host header";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export const EASYNEWS_BASE_URL = "https://members.easynews.com";

export type IndexerProvider = "newznab" | "easynews";

export interface EasynewsSettings {
  pageSize: number;
  maxPages: number;
  concurrency: number;
  maxConsecutiveFailures: number;
}

export type SecretsIndexerEntry =
  { name: string; apiKey: string } | { name: string; username: string; password: string };

export type CatMode = "passthrough" | "strip";

export interface ResolvedQuota {
  /** Daily cap; `null` means unlimited (never enforced, usage counted when a store exists). */
  limit: number | null;
  reset: "daily";
  resetTime: string;
  timezone: string;
}

export interface IndexerQuotas {
  api?: ResolvedQuota;
  nzb?: ResolvedQuota;
}

export type LanguageInferenceMinConfidence = "high" | "medium";

export interface LanguageInferenceConfig {
  enabled: boolean;
  minConfidence: LanguageInferenceMinConfidence;
}

export interface TitleNormalisationConfig {
  enabled: boolean;
}

export interface ResolvedIndexer {
  name: string;
  /** Indexer protocol; loaded configuration always populates this (`newznab` when omitted). */
  provider?: IndexerProvider;
  /** Origin of the configured upstream base URL, without a trailing slash. */
  url: string;
  apiPath: string;
  enabled: boolean;
  timeoutMs: number;
  userAgent: string;
  /** `undefined` means direct connection. */
  proxyUrl: string | undefined;
  priority: number;
  catMode: CatMode;
  catMap: Record<string, string> | undefined;
  /** Extra exact hostnames (lowercase) whose enclosure URLs are trusted. */
  grabHosts: string[];
  /** Maximum upstream `limit` for this indexer; defaults to aggregator.maxResults. */
  maxUpstreamLimit: number;
  /** Resolved EasyNews settings for `provider: easynews`; absent otherwise. */
  easynews?: EasynewsSettings;
  /** Optional per-unit quota configuration (api and/or nzb). */
  quotas?: IndexerQuotas;
  /** Newznab API key; empty for EasyNews indexers and disabled indexers without one. */
  apiKey: string;
  /** EasyNews credentials for `provider: easynews`; absent otherwise. */
  username?: string;
  password?: string;
}

export interface RuntimeConfig {
  server: {
    port: number;
    publicBaseUrl?: string;
    name: string;
  };
  aggregator: {
    searchTimeoutMs: number;
    maxResults: number;
    maxUpstreamPages: number;
    pagingBudgetMs: number;
    /** Per-operation quota store timeout in milliseconds; omitted values fall back to 500. */
    quotaStoreTimeoutMs?: number;
    grabLinkTtlHours: number;
    upstreamUserAgent: string;
    proxyUrl?: string;
    defaultCats: string;
    dedupAcrossIndexers: boolean;
    languageInference: LanguageInferenceConfig;
    titleNormalisation: TitleNormalisationConfig;
  };
  indexers: ResolvedIndexer[];
  auth: {
    apiKeys: string[];
  };
  grabSecret: string;
  /** Optional Redis URL; required when any enabled indexer configures quotas. */
  redisUrl?: string;
  logLevel: LogLevel;
  logTitles: boolean;
}

export interface ConfigWarningLogger {
  warn(msg: string, fields?: Record<string, unknown>): void;
}

/**
 * Achievable merged depth advertised as `limits max` in `t=caps`:
 * `min(maxResults, Σ enabled maxUpstreamLimit × maxUpstreamPages)`.
 */
export function capsMaxResults(config: Pick<RuntimeConfig, "aggregator" | "indexers">): number {
  let achievable = 0;
  for (const indexer of config.indexers) {
    if (!indexer.enabled) {
      continue;
    }
    achievable += indexer.maxUpstreamLimit * config.aggregator.maxUpstreamPages;
  }
  return Math.min(config.aggregator.maxResults, achievable);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname !== "";
  } catch {
    return false;
  }
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

const publicBaseUrlSchema = z
  .string()
  .min(1)
  .refine(
    (value) => {
      if (!isValidHttpUrl(value)) {
        return false;
      }
      const parsed = parseUrl(value);
      if (!parsed) {
        return false;
      }
      return (
        parsed.username === "" &&
        parsed.password === "" &&
        parsed.search === "" &&
        parsed.hash === ""
      );
    },
    { message: "must be an absolute http or https URL without credentials, query, or fragment" },
  );

const proxyUrlSchema = z.string().refine((value) => value === "" || isValidHttpUrl(value), {
  message: "must be an empty string or an absolute http or https proxy URL",
});

const indexerUrlSchema = z
  .string()
  .min(1)
  .refine(
    (value) => {
      if (!isValidHttpUrl(value)) {
        return false;
      }
      const parsed = parseUrl(value);
      if (!parsed) {
        return false;
      }
      return (
        parsed.username === "" &&
        parsed.password === "" &&
        parsed.search === "" &&
        parsed.hash === ""
      );
    },
    { message: "must be an absolute http or https URL without credentials, query, or fragment" },
  );

function hasWhitespaceOrControl(value: string): boolean {
  if (/\s/u.test(value)) {
    return true;
  }
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f)) {
      return true;
    }
  }
  return false;
}

const apiPathSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      value.startsWith("/") &&
      !value.includes("?") &&
      !value.includes("#") &&
      !hasWhitespaceOrControl(value),
    { message: "must be a path starting with / and without query, fragment, or whitespace" },
  );

const nonBlankString = z
  .string()
  .refine((value) => value.trim().length > 0, { message: "must be a non-empty string" });

function isValidGrabHost(value: string): boolean {
  if (value.length === 0 || value.length > 253 || hasWhitespaceOrControl(value)) {
    return false;
  }
  if (value.includes("/") || value.includes(":") || value.includes("@")) {
    return false;
  }
  const labels = value.split(".");
  const labelPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u;
  return labels.every((label) => labelPattern.test(label));
}

const grabHostSchema = z.string().refine(isValidGrabHost, {
  message: "must be a bare hostname without scheme, port, path, or whitespace",
});

const catMapSchema = z.record(z.string(), z.string()).superRefine((value, ctx) => {
  for (const [key, mapped] of Object.entries(value)) {
    if (key.trim().length === 0 || mapped.trim().length === 0) {
      ctx.addIssue({
        code: "custom",
        message: "catMap keys and values must be non-empty strings",
      });
      return;
    }
  }
});

const quotaLimitSchema = z
  .number({
    error: (issue) =>
      issue.input === "unlimited"
        ? 'must be an integer >= 1; write `api: unlimited` or `nzb: unlimited` instead of `limit: "unlimited"`'
        : "must be an integer >= 1",
  })
  .int()
  .min(1, "must be an integer >= 1");

const quotaResetTimeSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/u, "must be HH:MM (00:00 to 23:59)");

const quotaTimezoneSchema = z
  .string()
  .refine(isValidTimeZone, { message: "must be a valid IANA time zone" });

const PartialQuotaSchema = z
  .object({
    limit: quotaLimitSchema.optional(),
    reset: z.enum(["daily"], { error: "must be daily" }).optional(),
    resetTime: quotaResetTimeSchema.optional(),
    timezone: quotaTimezoneSchema.optional(),
  })
  .strict();

const PartialQuotasSchema = z
  .object({
    api: PartialQuotaSchema.optional(),
    nzb: PartialQuotaSchema.optional(),
  })
  .strict();

const UnlimitedQuotaSchema = z.literal("unlimited", {
  error: 'must be "unlimited" or a quota mapping',
});

const QuotaUnitInputSchema = z.union([UnlimitedQuotaSchema, PartialQuotaSchema], {
  error: 'quota unit must be "unlimited" or a mapping with limit, reset, resetTime, and timezone',
});

const IndexerQuotasInputSchema = z.union(
  [
    UnlimitedQuotaSchema,
    z
      .object({
        api: QuotaUnitInputSchema.optional(),
        nzb: QuotaUnitInputSchema.optional(),
      })
      .strict(),
  ],
  {
    error:
      'quotas must be "unlimited" or a mapping with optional api and nzb units (write `api: unlimited` or `nzb: unlimited`)',
  },
);

const indexerProviderSchema = z
  .enum(["newznab", "easynews"], { error: "must be one of newznab, easynews" })
  .default("newznab");

const integerInRangeSchema = (min: number, max: number) => {
  const message = `must be an integer between ${min} and ${max}`;
  return z.number({ error: message }).int(message).min(min, message).max(max, message);
};

const EasynewsSettingsSchema = z
  .object({
    pageSize: integerInRangeSchema(1, 1000).default(1000),
    maxPages: integerInRangeSchema(1, 10).default(3),
    concurrency: integerInRangeSchema(1, 2).default(1),
    maxConsecutiveFailures: integerInRangeSchema(1, 10).default(3),
  })
  .strict();

const DEFAULT_EASYNEWS_SETTINGS: EasynewsSettings = EasynewsSettingsSchema.parse({});

const IndexerSchema = z
  .object({
    name: nonBlankString,
    url: indexerUrlSchema,
    provider: indexerProviderSchema,
    apiPath: apiPathSchema.default("/api"),
    enabled: z.boolean().default(true),
    timeoutMs: z.number().int().positive().optional(),
    userAgent: nonBlankString.optional(),
    proxyUrl: proxyUrlSchema.optional(),
    priority: z.number().int().default(100),
    catMode: z.enum(["passthrough", "strip"]).default("passthrough"),
    catMap: catMapSchema.optional(),
    grabHosts: z.array(grabHostSchema).default([]),
    maxUpstreamLimit: z.number().int().positive().optional(),
    easynews: EasynewsSettingsSchema.optional(),
    quotas: IndexerQuotasInputSchema.optional(),
  })
  .strict();

const ServerSchema = z
  .object({
    port: z.number().int().min(1).max(65535).default(8080),
    publicBaseUrl: publicBaseUrlSchema.optional(),
    name: nonBlankString.default("aiostreams-nzb-aggregator"),
  })
  .strict();

const LanguageInferenceSchema = z
  .object({
    enabled: z.boolean({ error: "must be a boolean" }).default(false),
    minConfidence: z
      .enum(["high", "medium"], { error: "must be one of high, medium" })
      .default("high"),
  })
  .strict();

const TitleNormalisationSchema = z
  .object({
    enabled: z.boolean({ error: "must be a boolean" }).default(false),
  })
  .strict();

const AggregatorSchema = z
  .object({
    searchTimeoutMs: z.number().int().positive().default(10000),
    maxResults: z.number().int().positive().default(1000),
    maxUpstreamPages: z.number().int().min(1).max(3).default(2),
    pagingBudgetMs: z.number().int().positive().default(2500),
    quotaStoreTimeoutMs: z.number().int().positive().default(500),
    grabLinkTtlHours: z.number().positive().default(24),
    upstreamUserAgent: nonBlankString.default(DEFAULT_UPSTREAM_USER_AGENT),
    proxyUrl: proxyUrlSchema.optional(),
    dedupAcrossIndexers: z.boolean({ error: "must be a boolean" }).default(false),
    languageInference: LanguageInferenceSchema.default({
      enabled: false,
      minConfidence: "high",
    }),
    titleNormalisation: TitleNormalisationSchema.default({ enabled: false }),
    quotaDefaults: PartialQuotasSchema.default({}),
  })
  .strict();

const LoggingSchema = z
  .object({
    level: z.enum(LOG_LEVELS, { error: "must be one of debug, info, warn, error" }).default("info"),
    logTitles: z.boolean({ error: "must be a boolean" }).default(false),
  })
  .strict();

const ConfigSchema = z
  .object({
    server: ServerSchema.default(ServerSchema.parse({})),
    aggregator: AggregatorSchema.default(AggregatorSchema.parse({})),
    logging: LoggingSchema.default(LoggingSchema.parse({})),
    indexers: z.array(IndexerSchema).default([]),
  })
  .strict();

const SecretIndexerEntrySchema = z
  .object({
    name: z.string(),
    apiKey: z.string().optional(),
    username: z.string().optional(),
    password: z.string().optional(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    const hasApiKey = entry.apiKey !== undefined;
    const hasUsername = entry.username !== undefined;
    const hasPassword = entry.password !== undefined;
    if (hasApiKey && (hasUsername || hasPassword)) {
      if (hasUsername) {
        ctx.addIssue({
          code: "custom",
          path: ["username"],
          message: `cannot be combined with 'apiKey' for indexer "${entry.name}"; use either { name, apiKey } or { name, username, password }`,
        });
      }
      if (hasPassword) {
        ctx.addIssue({
          code: "custom",
          path: ["password"],
          message: `cannot be combined with 'apiKey' for indexer "${entry.name}"; use either { name, apiKey } or { name, username, password }`,
        });
      }
      return;
    }
    if (!hasApiKey && !hasUsername && !hasPassword) {
      ctx.addIssue({
        code: "custom",
        message: `must set either 'apiKey' or both 'username' and 'password' for indexer "${entry.name}"`,
      });
      return;
    }
    if (!hasApiKey) {
      if (!hasUsername) {
        ctx.addIssue({
          code: "custom",
          path: ["username"],
          message: "must be set when 'password' is present",
        });
      }
      if (!hasPassword) {
        ctx.addIssue({
          code: "custom",
          path: ["password"],
          message: "must be set when 'username' is present",
        });
      }
    }
  });

const SecretsSchema = z
  .object({
    auth: z
      .object({
        apiKeys: z.array(z.string()),
      })
      .strict(),
    grabSecret: z.string(),
    redisUrl: z.string().optional(),
    indexers: z.array(SecretIndexerEntrySchema).default([]),
  })
  .strict();

interface LoadedSecrets {
  auth: { apiKeys: string[] };
  grabSecret: string;
  redisUrl?: string;
  indexers: SecretsIndexerEntry[];
}

function isValidRedisUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === "redis:" || parsed.protocol === "rediss:") && parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

interface FlattenedZodIssue {
  path: PropertyKey[];
  message: string;
  code?: string;
  keys?: string[];
}

function flattenZodIssues(
  issues: readonly z.ZodIssue[],
  prefix: PropertyKey[] = [],
): FlattenedZodIssue[] {
  const flattened: FlattenedZodIssue[] = [];
  for (const issue of issues) {
    const path = [...prefix, ...issue.path];
    if (issue.code === "invalid_union") {
      const nested = issue.errors.flatMap((branch) =>
        flattenZodIssues(branch as readonly z.ZodIssue[], path),
      );
      const moreSpecific = nested.filter((entry) => entry.path.length > path.length);
      if (moreSpecific.length > 0) {
        flattened.push(...moreSpecific);
      } else {
        flattened.push({ path, message: issue.message, code: issue.code });
      }
      continue;
    }
    flattened.push({
      path,
      message: issue.message,
      code: issue.code,
      ...(issue.code === "unrecognized_keys" ? { keys: issue.keys } : {}),
    });
  }
  return flattened;
}

function unwrapSchema(schema: z.ZodType): z.ZodType {
  let current: z.ZodType = schema;
  while (
    current instanceof z.ZodOptional ||
    current instanceof z.ZodDefault ||
    current instanceof z.ZodNullable
  ) {
    current = current.unwrap() as z.ZodType;
  }
  return current;
}

function stepSchema(schema: z.ZodType, segment: PropertyKey): z.ZodType | undefined {
  const current = unwrapSchema(schema);
  if (current instanceof z.ZodObject) {
    if (typeof segment !== "string") {
      return undefined;
    }
    const shape = current.shape as Record<string, z.ZodType>;
    return shape[segment];
  }
  if (current instanceof z.ZodArray) {
    if (typeof segment !== "number") {
      return undefined;
    }
    return current.element as z.ZodType;
  }
  if (current instanceof z.ZodUnion) {
    for (const option of current.options as readonly z.ZodType[]) {
      const resolved = stepSchema(option, segment);
      if (resolved !== undefined) {
        return resolved;
      }
    }
  }
  return undefined;
}

function schemaAtPath(root: z.ZodType, path: PropertyKey[]): z.ZodType | undefined {
  let current: z.ZodType | undefined = root;
  for (const segment of path) {
    if (current === undefined) {
      return undefined;
    }
    current = stepSchema(current, segment);
  }
  return current;
}

function acceptedKeysAtPath(root: z.ZodType, path: PropertyKey[]): string[] | undefined {
  const resolved = schemaAtPath(root, path);
  if (resolved === undefined) {
    return undefined;
  }
  const current = unwrapSchema(resolved);
  if (current instanceof z.ZodObject) {
    return Object.keys(current.shape);
  }
  if (current instanceof z.ZodUnion) {
    const keys: string[] = [];
    for (const option of current.options as readonly z.ZodType[]) {
      const unwrapped = unwrapSchema(option);
      if (unwrapped instanceof z.ZodObject) {
        for (const key of Object.keys(unwrapped.shape)) {
          if (!keys.includes(key)) {
            keys.push(key);
          }
        }
      }
    }
    return keys.length > 0 ? keys : undefined;
  }
  return undefined;
}

type AcceptedKeysResolver = (path: PropertyKey[]) => string[] | undefined;

function formatUnrecognizedKeyDetail(path: string, accepted: readonly string[]): string {
  const acceptedText = accepted.length > 0 ? accepted.join(", ") : "(none)";
  return `${path}: unrecognized key; accepted keys: ${acceptedText}`;
}

function formatZodError(
  label: string,
  error: z.ZodError,
  schema: z.ZodType,
  resolveAcceptedKeys?: AcceptedKeysResolver,
): ConfigError {
  const details: string[] = [];
  for (const issue of flattenZodIssues(error.issues)) {
    if (issue.code === "unrecognized_keys" && issue.keys !== undefined && issue.keys.length > 0) {
      const accepted =
        resolveAcceptedKeys?.(issue.path) ?? acceptedKeysAtPath(schema, issue.path) ?? [];
      for (const key of issue.keys) {
        const path = [...issue.path, key].map(String).join(".");
        details.push(formatUnrecognizedKeyDetail(path.length > 0 ? path : "(root)", accepted));
      }
      continue;
    }
    const path = issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)";
    details.push(`${path}: ${issue.message}`);
  }
  return new ConfigError(`Invalid ${label}: ${details.slice(0, 8).join("; ")}`);
}

function readYamlFile(filePath: string, label: string): unknown {
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    throw new ConfigError(`Failed to read ${label} file at ${filePath}`);
  }

  try {
    return parseYaml(text);
  } catch {
    throw new ConfigError(`Failed to parse ${label} file at ${filePath}: invalid YAML`);
  }
}

const EXTENSION_KEY_PREFIXES = ["x-", "_"] as const;

function isExtensionKey(key: string): boolean {
  return EXTENSION_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function stripExtensionKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => stripExtensionKeys(entry));
  }
  if (!isRecord(value)) {
    return value;
  }
  const stripped: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) {
    if (isExtensionKey(key)) {
      continue;
    }
    stripped[key] = stripExtensionKeys(nested);
  }
  return stripped;
}

function hasOwnValue(record: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(record, key) && record[key] !== undefined;
}

const NEWZNAB_ONLY_INDEXER_KEYS = [
  "apiPath",
  "catMode",
  "catMap",
  "grabHosts",
  "maxUpstreamLimit",
] as const;

const INDEXER_ACCEPTED_KEYS: Record<IndexerProvider, readonly string[]> = {
  newznab: [
    "name",
    "url",
    "provider",
    "apiPath",
    "enabled",
    "timeoutMs",
    "userAgent",
    "proxyUrl",
    "priority",
    "catMode",
    "catMap",
    "grabHosts",
    "maxUpstreamLimit",
    "quotas",
  ],
  easynews: [
    "name",
    "url",
    "provider",
    "enabled",
    "timeoutMs",
    "userAgent",
    "proxyUrl",
    "priority",
    "easynews",
    "quotas",
  ],
};

function rawIndexerProvider(indexer: Record<string, unknown>): IndexerProvider | undefined {
  const value = indexer.provider === undefined ? "newznab" : indexer.provider;
  return value === "newznab" || value === "easynews" ? value : undefined;
}

function acceptedIndexerKeysResolver(raw: Record<string, unknown>): AcceptedKeysResolver {
  return (path) => {
    if (path.length !== 2 || path[0] !== "indexers" || typeof path[1] !== "number") {
      return undefined;
    }
    const indexers = raw.indexers;
    if (!Array.isArray(indexers)) {
      return undefined;
    }
    const indexer = indexers[path[1]];
    if (!isRecord(indexer)) {
      return undefined;
    }
    const provider = rawIndexerProvider(indexer);
    return provider === undefined ? undefined : [...INDEXER_ACCEPTED_KEYS[provider]];
  };
}

function rejectProviderScopedIndexerKeys(raw: Record<string, unknown>): void {
  if (!Array.isArray(raw.indexers)) {
    return;
  }
  const details: string[] = [];
  raw.indexers.forEach((indexer, index) => {
    if (!isRecord(indexer)) {
      return;
    }
    const provider = rawIndexerProvider(indexer);
    if (provider === undefined) {
      return;
    }
    const accepted = INDEXER_ACCEPTED_KEYS[provider];
    const offendingKeys =
      provider === "easynews"
        ? NEWZNAB_ONLY_INDEXER_KEYS.filter((key) => hasOwnValue(indexer, key))
        : hasOwnValue(indexer, "easynews")
          ? ["easynews"]
          : [];
    const label =
      typeof indexer.name === "string" && indexer.name.trim().length > 0
        ? ` (indexer "${indexer.name.trim()}")`
        : "";
    for (const key of offendingKeys) {
      const path = `indexers.${index}.${key}`;
      details.push(`${formatUnrecognizedKeyDetail(path, accepted)}${label}`);
    }
  });
  if (details.length > 0) {
    throw new ConfigError(`Invalid configuration: ${details.slice(0, 8).join("; ")}`);
  }
}

function isEasynewsBaseUrl(value: string): boolean {
  return value === EASYNEWS_BASE_URL;
}

function rejectLegacyQuotaKeyShapes(raw: Record<string, unknown>): void {
  const aggregator = raw.aggregator;
  if (isRecord(aggregator)) {
    const legacyKeys = ["api", "nzb"].filter(
      (key) => aggregator[key] !== undefined && aggregator[key] !== null,
    );
    if (legacyKeys.length > 0) {
      throw new ConfigError(
        `Invalid configuration: aggregator: quota defaults belong under 'quotaDefaults' (found ${legacyKeys.map((key) => `'${key}'`).join(", ")} at the aggregator level)`,
      );
    }
  }

  if (!Array.isArray(raw.indexers)) {
    return;
  }
  raw.indexers.forEach((indexer, index) => {
    if (!isRecord(indexer)) {
      return;
    }
    const hasLegacyUnit = ["api", "nzb"].some((key) => {
      const value = indexer[key];
      return isRecord(value) || value === "unlimited";
    });
    if (!hasLegacyUnit) {
      return;
    }
    const name = indexer.name;
    const label = typeof name === "string" && name.trim().length > 0 ? name.trim() : String(index);
    throw new ConfigError(
      `Invalid configuration: indexers[${label}]: 'api'/'nzb' must be nested under 'quotas' (e.g. quotas: { api: { limit: 1000, reset: daily, ... } })`,
    );
  });
}

function rejectUnsupportedQuotaLimitForms(raw: unknown): void {
  const inspectUnit = (unit: unknown, path: string): void => {
    if (!isRecord(unit)) {
      return;
    }
    if (unit.limit === "unlimited" || unit.limit === null) {
      throw new ConfigError(
        `Invalid configuration: ${path} must be an integer >= 1; use \`api: unlimited\` or \`nzb: unlimited\` instead of \`limit: ${JSON.stringify(unit.limit)}\``,
      );
    }
  };
  if (!isRecord(raw)) {
    return;
  }
  const aggregator = raw.aggregator;
  if (isRecord(aggregator) && isRecord(aggregator.quotaDefaults)) {
    inspectUnit(aggregator.quotaDefaults.api, "aggregator.quotaDefaults.api.limit");
    inspectUnit(aggregator.quotaDefaults.nzb, "aggregator.quotaDefaults.nzb.limit");
  }
  if (!Array.isArray(raw.indexers)) {
    return;
  }
  raw.indexers.forEach((indexer, index) => {
    if (!isRecord(indexer) || !isRecord(indexer.quotas)) {
      return;
    }
    inspectUnit(indexer.quotas.api, `indexers.${index}.quotas.api.limit`);
    inspectUnit(indexer.quotas.nzb, `indexers.${index}.quotas.nzb.limit`);
  });
}

function loadConfigDocument(raw: unknown): z.infer<typeof ConfigSchema> {
  if (!isRecord(raw)) {
    throw new ConfigError("Invalid configuration: root document must be a mapping");
  }

  const cleaned = stripExtensionKeys(raw) as Record<string, unknown>;
  rejectLegacyQuotaKeyShapes(cleaned);
  rejectUnsupportedQuotaLimitForms(cleaned);
  rejectProviderScopedIndexerKeys(cleaned);

  const parsed = ConfigSchema.safeParse(cleaned);
  if (!parsed.success) {
    throw formatZodError(
      "configuration",
      parsed.error,
      ConfigSchema,
      acceptedIndexerKeysResolver(cleaned),
    );
  }

  const urlDetails: string[] = [];
  parsed.data.indexers.forEach((indexer, index) => {
    if (indexer.provider === "easynews" && !isEasynewsBaseUrl(indexer.url)) {
      urlDetails.push(
        `indexers.${index}.url: must be exactly ${EASYNEWS_BASE_URL} for provider easynews (indexer "${indexer.name}")`,
      );
    }
  });
  if (urlDetails.length > 0) {
    throw new ConfigError(`Invalid configuration: ${urlDetails.slice(0, 8).join("; ")}`);
  }

  const seenNames = new Set<string>();
  for (const indexer of parsed.data.indexers) {
    if (seenNames.has(indexer.name)) {
      throw new ConfigError(`Duplicate indexer name "${indexer.name}"`);
    }
    seenNames.add(indexer.name);
  }

  return parsed.data;
}

function toSecretsIndexerEntry(
  entry: z.infer<typeof SecretIndexerEntrySchema>,
): SecretsIndexerEntry {
  if (entry.apiKey !== undefined) {
    return { name: entry.name, apiKey: entry.apiKey };
  }
  return { name: entry.name, username: entry.username ?? "", password: entry.password ?? "" };
}

function loadSecretsDocument(raw: unknown): LoadedSecrets {
  if (!isRecord(raw)) {
    throw new ConfigError("Invalid secrets: root document must be a mapping");
  }

  const cleaned = stripExtensionKeys(raw) as Record<string, unknown>;
  const parsed = SecretsSchema.safeParse(cleaned);
  if (!parsed.success) {
    throw formatZodError("secrets", parsed.error, SecretsSchema);
  }

  const secrets = parsed.data;
  if (secrets.auth.apiKeys.length === 0) {
    throw new ConfigError("Invalid secrets: auth.apiKeys must contain at least one API key");
  }
  if (secrets.auth.apiKeys.some((key) => key.trim().length === 0)) {
    throw new ConfigError("Invalid secrets: auth.apiKeys must not contain blank client keys");
  }
  if (secrets.grabSecret.length < 32) {
    throw new ConfigError("Invalid secrets: grabSecret must be at least 32 characters");
  }
  if (secrets.redisUrl !== undefined && !isValidRedisUrl(secrets.redisUrl)) {
    throw new ConfigError("Invalid secrets: redisUrl must be a redis:// or rediss:// URL");
  }

  const seenSecretNames = new Set<string>();
  const indexers: SecretsIndexerEntry[] = [];
  for (const entry of secrets.indexers) {
    if (entry.name.trim().length === 0) {
      throw new ConfigError("Invalid secrets: indexers entries must have a non-empty name");
    }
    if (seenSecretNames.has(entry.name)) {
      throw new ConfigError(`Invalid secrets: duplicate indexer entry for "${entry.name}"`);
    }
    seenSecretNames.add(entry.name);
    indexers.push(toSecretsIndexerEntry(entry));
  }

  return {
    auth: { apiKeys: [...secrets.auth.apiKeys] },
    grabSecret: secrets.grabSecret,
    ...(secrets.redisUrl !== undefined ? { redisUrl: secrets.redisUrl } : {}),
    indexers,
  };
}

function normalizePublicBaseUrl(value: string): string {
  return value.replace(/\/+$/u, "");
}

type PartialQuota = z.infer<typeof PartialQuotaSchema>;
type PartialQuotas = z.infer<typeof PartialQuotasSchema>;
type QuotaUnitInput = z.infer<typeof QuotaUnitInputSchema>;
type IndexerQuotasInput = z.infer<typeof IndexerQuotasInputSchema>;

function unlimitedQuota(defaults: PartialQuota | undefined): ResolvedQuota {
  return {
    limit: null,
    reset: "daily",
    resetTime: defaults?.resetTime ?? "00:00",
    timezone: defaults?.timezone ?? "UTC",
  };
}

function resolveQuotaUnit(
  configured: QuotaUnitInput,
  defaults: PartialQuota | undefined,
  index: number,
  unit: QuotaUnit,
): ResolvedQuota {
  if (configured === "unlimited") {
    return unlimitedQuota(defaults);
  }
  const limit = configured.limit ?? defaults?.limit;
  const reset = configured.reset ?? defaults?.reset;
  const resetTime = configured.resetTime ?? defaults?.resetTime;
  const timezone = configured.timezone ?? defaults?.timezone ?? "UTC";
  if (limit === undefined) {
    throw new ConfigError(
      `Invalid configuration: indexers.${index}.quotas.${unit}.limit must resolve to an integer >= 1 (set it directly or in aggregator.quotaDefaults)`,
    );
  }
  if (reset === undefined) {
    throw new ConfigError(
      `Invalid configuration: indexers.${index}.quotas.${unit}.reset must resolve to daily (set it directly or in aggregator.quotaDefaults)`,
    );
  }
  if (resetTime === undefined) {
    throw new ConfigError(
      `Invalid configuration: indexers.${index}.quotas.${unit}.resetTime must resolve to HH:MM (set it directly or in aggregator.quotaDefaults)`,
    );
  }
  return { limit, reset, resetTime, timezone };
}

function resolveQuotas(
  configured: IndexerQuotasInput | undefined,
  defaults: PartialQuotas,
  index: number,
): IndexerQuotas | undefined {
  if (configured === undefined) {
    return undefined;
  }
  if (configured === "unlimited") {
    return {
      api: unlimitedQuota(defaults.api),
      nzb: unlimitedQuota(defaults.nzb),
    };
  }
  const quotas: IndexerQuotas = {};
  if (configured.api !== undefined) {
    quotas.api = resolveQuotaUnit(configured.api, defaults.api, index, "api");
  }
  if (configured.nzb !== undefined) {
    quotas.nzb = resolveQuotaUnit(configured.nzb, defaults.nzb, index, "nzb");
  }
  return quotas.api === undefined && quotas.nzb === undefined ? undefined : quotas;
}

type ResolvedIndexerCredentials =
  | { provider: "newznab"; apiKey: string }
  | { provider: "easynews"; username: string; password: string };

function resolveIndexerCredentials(
  configured: z.infer<typeof IndexerSchema>,
  entry: SecretsIndexerEntry | undefined,
): ResolvedIndexerCredentials {
  if (configured.provider === "easynews") {
    if (entry !== undefined && "apiKey" in entry) {
      throw new ConfigError(
        `Invalid secrets: indexer "${configured.name}" uses provider easynews but its secrets entry has an unexpected key 'apiKey'; expected EasyNews credentials 'username' and 'password'`,
      );
    }
    const username = entry?.username ?? "";
    const password = entry?.password ?? "";
    if (configured.enabled) {
      const missing: string[] = [];
      if (username.trim().length === 0) {
        missing.push("username");
      }
      if (password.trim().length === 0) {
        missing.push("password");
      }
      if (missing.length > 0) {
        throw new ConfigError(
          `Enabled indexer "${configured.name}" is missing EasyNews credentials: ${missing.join(" and ")}`,
        );
      }
    }
    return { provider: "easynews", username, password };
  }
  if (entry !== undefined && "username" in entry) {
    throw new ConfigError(
      `Invalid secrets: indexer "${configured.name}" uses provider newznab but its secrets entry has unexpected keys 'username' and 'password'; expected an 'apiKey' entry`,
    );
  }
  const apiKey = entry?.apiKey ?? "";
  if (configured.enabled && apiKey.trim().length === 0) {
    throw new ConfigError(`Enabled indexer "${configured.name}" is missing an API key`);
  }
  return { provider: "newznab", apiKey };
}

function resolveIndexer(
  configured: z.infer<typeof IndexerSchema>,
  aggregator: z.infer<typeof AggregatorSchema>,
  credentials: ResolvedIndexerCredentials,
  quotas: IndexerQuotas | undefined,
): ResolvedIndexer {
  const parsedUrl = new URL(configured.url);
  const globalProxy =
    aggregator.proxyUrl === undefined || aggregator.proxyUrl === ""
      ? undefined
      : aggregator.proxyUrl;
  let proxyUrl: string | undefined;
  if (configured.proxyUrl !== undefined) {
    proxyUrl = configured.proxyUrl === "" ? undefined : configured.proxyUrl;
  } else {
    proxyUrl = globalProxy;
  }

  return {
    name: configured.name,
    provider: configured.provider,
    url: parsedUrl.origin,
    apiPath: configured.apiPath,
    enabled: configured.enabled,
    timeoutMs: configured.timeoutMs ?? aggregator.searchTimeoutMs,
    userAgent: configured.userAgent ?? aggregator.upstreamUserAgent,
    proxyUrl,
    priority: configured.priority,
    catMode: configured.catMode,
    catMap: configured.catMap,
    grabHosts: Array.from(new Set(configured.grabHosts.map((host) => host.toLowerCase()))),
    maxUpstreamLimit: configured.maxUpstreamLimit ?? aggregator.maxResults,
    ...(credentials.provider === "easynews"
      ? {
          easynews: configured.easynews ?? { ...DEFAULT_EASYNEWS_SETTINGS },
        }
      : {}),
    ...(quotas !== undefined ? { quotas } : {}),
    apiKey: credentials.provider === "newznab" ? credentials.apiKey : "",
    ...(credentials.provider === "easynews"
      ? { username: credentials.username, password: credentials.password }
      : {}),
  };
}

export function warnIfPublicBaseUrlUnset(
  config: Pick<RuntimeConfig, "server">,
  logger: ConfigWarningLogger,
): void {
  if (config.server.publicBaseUrl === undefined) {
    logger.warn(PUBLIC_BASE_URL_UNSET_WARNING, { field: "server.publicBaseUrl" });
  }
}

/**
 * Load and validate configuration and secrets from YAML files resolved from
 * the environment. Throws `ConfigError` with secret-free messages on any
 * failure. Side-effect-free apart from reading files and the optional
 * `publicBaseUrl` startup warning.
 */
export function loadRuntimeConfig(
  env: Record<string, string | undefined> = process.env,
  logger?: ConfigWarningLogger,
): RuntimeConfig {
  const configPath =
    env.CONFIG_PATH && env.CONFIG_PATH.length > 0 ? env.CONFIG_PATH : "./config.yaml";
  const secretsPath =
    env.SECRETS_PATH && env.SECRETS_PATH.length > 0 ? env.SECRETS_PATH : "/secrets/secrets.yaml";

  const configRaw = readYamlFile(configPath, "configuration");
  const config = loadConfigDocument(configRaw);

  const secretsRaw = readYamlFile(secretsPath, "secrets");
  const secrets = loadSecretsDocument(secretsRaw);

  const secretEntries = new Map<string, SecretsIndexerEntry>();
  for (const entry of secrets.indexers) {
    secretEntries.set(entry.name, entry);
  }

  const indexers: ResolvedIndexer[] = config.indexers.map((configured, index) => {
    const credentials = resolveIndexerCredentials(configured, secretEntries.get(configured.name));
    const quotas = resolveQuotas(configured.quotas, config.aggregator.quotaDefaults, index);
    return resolveIndexer(configured, config.aggregator, credentials, quotas);
  });

  const finiteQuotasConfigured = indexers.some(
    (indexer) =>
      indexer.enabled &&
      indexer.quotas !== undefined &&
      ((indexer.quotas.api !== undefined && indexer.quotas.api.limit !== null) ||
        (indexer.quotas.nzb !== undefined && indexer.quotas.nzb.limit !== null)),
  );
  if (finiteQuotasConfigured && secrets.redisUrl === undefined) {
    throw new ConfigError(
      "Invalid secrets: redisUrl is required when enabled indexers configure finite quotas",
    );
  }

  let port = config.server.port;
  if (env.PORT !== undefined) {
    if (!/^[0-9]+$/u.test(env.PORT)) {
      throw new ConfigError("PORT must be an integer between 1 and 65535");
    }
    const parsedPort = Number(env.PORT);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      throw new ConfigError("PORT must be an integer between 1 and 65535");
    }
    port = parsedPort;
  }

  let logLevel: LogLevel = config.logging.level;
  if (env.LOG_LEVEL !== undefined && env.LOG_LEVEL !== "") {
    if (!isLogLevel(env.LOG_LEVEL)) {
      throw new ConfigError("LOG_LEVEL must be one of debug, info, warn, error");
    }
    logLevel = env.LOG_LEVEL;
  }

  const publicBaseUrl =
    config.server.publicBaseUrl === undefined
      ? undefined
      : normalizePublicBaseUrl(config.server.publicBaseUrl);

  const runtimeConfig: RuntimeConfig = {
    server: {
      port,
      ...(publicBaseUrl !== undefined ? { publicBaseUrl } : {}),
      name: config.server.name,
    },
    aggregator: {
      searchTimeoutMs: config.aggregator.searchTimeoutMs,
      maxResults: config.aggregator.maxResults,
      maxUpstreamPages: config.aggregator.maxUpstreamPages,
      pagingBudgetMs: config.aggregator.pagingBudgetMs,
      quotaStoreTimeoutMs: config.aggregator.quotaStoreTimeoutMs,
      grabLinkTtlHours: config.aggregator.grabLinkTtlHours,
      upstreamUserAgent: config.aggregator.upstreamUserAgent,
      ...(config.aggregator.proxyUrl !== undefined && config.aggregator.proxyUrl !== ""
        ? { proxyUrl: config.aggregator.proxyUrl }
        : {}),
      defaultCats: DEFAULT_CATS,
      dedupAcrossIndexers: config.aggregator.dedupAcrossIndexers,
      languageInference: {
        enabled: config.aggregator.languageInference.enabled,
        minConfidence: config.aggregator.languageInference.minConfidence,
      },
      titleNormalisation: {
        enabled: config.aggregator.titleNormalisation.enabled,
      },
    },
    indexers,
    auth: {
      apiKeys: [...secrets.auth.apiKeys],
    },
    grabSecret: secrets.grabSecret,
    ...(secrets.redisUrl !== undefined ? { redisUrl: secrets.redisUrl } : {}),
    logLevel,
    logTitles: config.logging.logTitles,
  };

  if (logger) {
    warnIfPublicBaseUrlUnset(runtimeConfig, logger);
  }

  return runtimeConfig;
}

/**
 * Validate a `Host` header/fallback value against a strict `hostname[:port]`
 * grammar. Returns the host unchanged when valid, otherwise `null`.
 */
export function validateHost(host: string | null | undefined): string | null {
  if (typeof host !== "string" || host.length === 0 || host.length > 255) {
    return null;
  }
  if (hasWhitespaceOrControl(host)) {
    return null;
  }

  if (host.startsWith("[")) {
    const match = /^\[([0-9A-Fa-f:.]+)\](?::([0-9]{1,5}))?$/u.exec(host);
    if (!match) {
      return null;
    }
    const address = match[1];
    if (!address.includes(":")) {
      return null;
    }
    try {
      const parsed = new URL(`http://[${address}]`);
      if (parsed.hostname === "") {
        return null;
      }
    } catch {
      return null;
    }
    if (match[2] !== undefined) {
      const port = Number(match[2]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return null;
      }
    }
    return host;
  }

  const match = /^([^:]+)(?::([0-9]{1,5}))?$/u.exec(host);
  if (!match) {
    return null;
  }
  const hostname = match[1];
  if (hostname.length > 253) {
    return null;
  }
  const labels = hostname.split(".");
  const labelPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u;
  if (!labels.every((label) => labelPattern.test(label))) {
    return null;
  }
  if (match[2] !== undefined) {
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return null;
    }
  }
  return host;
}
