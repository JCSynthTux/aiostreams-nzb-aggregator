export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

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

export interface RequestLogInput {
  method: string;
  path: string;
  status: number;
  durationMs: number;
  level?: LogLevel;
}

/**
 * Emit a structured request log line with allowlist-redacted path and no
 * headers or credentials.
 */
export function logRequest(logger: Logger, input: RequestLogInput): void {
  const level = input.level ?? "info";
  const fields: LogFields = {
    method: input.method,
    path: redactPath(input.path),
    status: input.status,
    duration_ms: input.durationMs,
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
