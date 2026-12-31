import { createHash } from "node:crypto";

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

export const TITLE_HASH_LENGTH = 12;

/**
 * Hash a decoded search title query for privacy-preserving request logs:
 * SHA-256 of the exact received value (UTF-8), truncated to 12 lowercase hex
 * characters.
 */
export function hashSearchTitle(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, TITLE_HASH_LENGTH);
}

export type LogLevel = (typeof LOG_LEVELS)[number];

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === "string" && (LOG_LEVELS as readonly string[]).includes(value);
}

export interface LogFields {
  [key: string]: unknown;
}

export interface Logger {
  readonly level: LogLevel;
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}

export interface WritableSink {
  write(chunk: string): unknown;
}

const ALLOWED_PATH_PARAMS = new Set(["t", "limit", "offset"]);

/**
 * Redact a path with query string down to the path plus the allowlisted
 * `t`, `limit`, and `offset` query parameters. Every other parameter
 * (including `apikey` and `guid`) is dropped entirely.
 */
export function redactPath(pathWithQuery: string): string {
  let input = pathWithQuery;
  const hashIndex = input.indexOf("#");
  if (hashIndex >= 0) {
    input = input.slice(0, hashIndex);
  }

  const queryIndex = input.indexOf("?");
  const rawPath = queryIndex >= 0 ? input.slice(0, queryIndex) : input;
  const rawQuery = queryIndex >= 0 ? input.slice(queryIndex + 1) : "";
  const path = rawPath.length > 0 ? rawPath : "/";

  if (!rawQuery) {
    return path;
  }

  const source = new URLSearchParams(rawQuery);
  const kept = new URLSearchParams();
  for (const [key, value] of source) {
    if (ALLOWED_PATH_PARAMS.has(key)) {
      kept.append(key, value);
    }
  }

  const query = kept.toString();
  return query.length > 0 ? `${path}?${query}` : path;
}

const ACCESS_TOKEN_PATTERN = /[A-Za-z0-9_-]{24,}/gu;
const URL_QUERY_PATTERN = /(https?:\/\/[^\s"'<>?]+)\?[^\s"'<>]*/giu;
const REDIS_URL_PATTERN = /\b(?:redis|rediss|valkey|valkeys):\/\/[^\s"'<>]*/giu;
const SENSITIVE_PARAM_PATTERN =
  /(?:\b(?:apikey|api_key|api-key|rsstoken|token|key|password|passwd|secret|cookie|proxy|r)=)[^\s&"'<>]*/giu;

/**
 * Sanitize an upstream error detail or response body preview for logging:
 * strip control characters, redact configured secrets, drop URL query
 * strings, redact credential-like query parameters, bearer tokens, and long
 * opaque tokens, then cap the result at 120 characters.
 */
export function sanitizeUpstreamDetail(
  input: string,
  secrets: readonly string[] = [],
  maxLength = 120,
): string {
  let text = input.slice(0, 1024);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) {
      text = text.split(secret).join("[REDACTED]");
    }
  }
  for (const character of text) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f)) {
      text = text.replaceAll(character, " ");
    }
  }
  text = text
    .replace(URL_QUERY_PATTERN, "$1?[REDACTED]")
    .replace(REDIS_URL_PATTERN, "[REDACTED]")
    .replace(SENSITIVE_PARAM_PATTERN, "[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [REDACTED]")
    .replace(ACCESS_TOKEN_PATTERN, "[REDACTED]");
  return text.replace(/\s+/gu, " ").trim().slice(0, maxLength);
}

function sanitizeValue(value: unknown, stack: Set<object>): unknown {
  if (value === null) {
    return null;
  }

  const type = typeof value;
  if (type === "string" || type === "number" || type === "boolean") {
    return value;
  }
  if (type === "bigint") {
    return String(value);
  }
  if (type === "undefined" || type === "function" || type === "symbol") {
    return undefined;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
    };
  }
  if (typeof value === "object" && value !== null) {
    if (stack.has(value)) {
      return "[Circular]";
    }
    stack.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((entry) => {
          const sanitized = sanitizeValue(entry, stack);
          return sanitized === undefined ? null : sanitized;
        });
      }
      const output: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        const sanitized = sanitizeValue(entry, stack);
        if (sanitized !== undefined) {
          output[key] = sanitized;
        }
      }
      return output;
    } finally {
      stack.delete(value);
    }
  }
  return String(value);
}

function serializeEntry(entry: Record<string, unknown>): string {
  try {
    const sanitized = sanitizeValue(entry, new Set<object>());
    return JSON.stringify(sanitized);
  } catch {
    return JSON.stringify({
      ts: typeof entry.ts === "string" ? entry.ts : new Date().toISOString(),
      level: typeof entry.level === "string" ? entry.level : "error",
      msg: typeof entry.msg === "string" ? entry.msg : "log serialization failed",
    });
  }
}

export function createLogger(level: LogLevel, stream: WritableSink = process.stdout): Logger {
  if (!isLogLevel(level)) {
    throw new Error("Invalid log level");
  }

  const threshold = LEVEL_WEIGHT[level];

  const emit = (entryLevel: LogLevel, msg: string, fields?: LogFields): void => {
    if (LEVEL_WEIGHT[entryLevel] < threshold) {
      return;
    }
    const entry: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level: entryLevel,
      msg,
      ...(fields ?? {}),
    };
    const line = `${serializeEntry(entry)}\n`;
    try {
      stream.write(line);
    } catch {
      // Logging must never crash request handling.
    }
  };

  return {
    level,
    debug: (msg, fields) => emit("debug", msg, fields),
    info: (msg, fields) => emit("info", msg, fields),
    warn: (msg, fields) => emit("warn", msg, fields),
    error: (msg, fields) => emit("error", msg, fields),
  };
}

export interface IndexerOutcomeQuotaLog {
  unit: "api" | "nzb";
  used: number;
  /** Numeric cap, or "unlimited" for an unlimited unit reported limited in-band. */
  limit: number | "unlimited";
}

export interface IndexerOutcomeLog {
  status: "success" | "error" | "skipped" | "partial";
  items?: number;
  reason?: string;
  /** Upstream pages successfully fetched for this indexer in this search. */
  pages?: number;
  /** True when more upstream rows remained than were fetched. */
  partial?: boolean;
  /** Upstream `<newznab:response total>` when reported. */
  upstreamTotal?: number;
  /** Quota counters for quota denials and partial quota outcomes. */
  quota?: IndexerOutcomeQuotaLog;
}

/**
 * Extra fields populated by route handlers for `/api` requests. Never put
 * `apikey`, `guid`, headers, or raw titles here unless `logging.logTitles` is
 * enabled by the caller.
 */
export interface LanguageInferenceLogSummary {
  inferred: number;
  high: number;
  medium: number;
  abstained: number;
}

export interface RequestLogContext {
  tvdbid?: string;
  imdbid?: string;
  tmdbid?: string;
  season?: string;
  ep?: string;
  year?: string;
  cat?: string;
  qHash?: string;
  q?: string;
  items?: number;
  total?: number;
  indexer?: string;
  indexers?: Record<string, IndexerOutcomeLog>;
  languages?: LanguageInferenceLogSummary;
  /** Number of returned items whose title was rewritten by title normalisation. */
  titleRewrites?: number;
}

export interface RequestLogInput {
  method: string;
  path: string;
  status: number;
  durationMs: number;
  level?: LogLevel;
  context?: RequestLogContext;
}

/**
 * Emit a structured request log line with allowlist-redacted path, optional
 * search identity context, and no headers or credentials. Core fields
 * (`method`, `path`, `status`, `duration_ms`) cannot be overridden by context.
 */
export function logRequest(logger: Logger, input: RequestLogInput): void {
  const level = input.level ?? "info";
  const context: LogFields = { ...(input.context ?? {}) };
  for (const key of ["ts", "level", "msg", "method", "path", "status", "duration_ms"]) {
    delete context[key];
  }
  const fields: LogFields = {
    method: input.method,
    path: redactPath(input.path),
    status: input.status,
    duration_ms: input.durationMs,
    ...context,
  };
  switch (level) {
    case "debug":
      logger.debug("request", fields);
      break;
    case "warn":
      logger.warn("request", fields);
      break;
    case "error":
      logger.error("request", fields);
      break;
    default:
      logger.info("request", fields);
      break;
  }
}
