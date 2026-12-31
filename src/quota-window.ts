export type QuotaUnit = "api" | "nzb";

/**
 * Wire-level cap passed to the quota Lua scripts for unlimited units: 2^53 - 1
 * (Number.MAX_SAFE_INTEGER). Reservations still INCR the counter for usage
 * metrics but can never legitimately reach the sentinel and are never denied.
 */
export const UNLIMITED_LIMIT = 9007199254740991;

export interface DailyWindow {
  /** Unix seconds of the current window start (inclusive). */
  windowStart: number;
  /** Unix seconds of the next reset boundary (exclusive end of the window). */
  resetsAt: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone);
  if (cached) {
    return cached;
  }
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  formatterCache.set(timeZone, formatter);
  return formatter;
}

export function isValidTimeZone(value: string): boolean {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }
  try {
    getFormatter(value).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function zonedParts(epochSec: number, timeZone: string): LocalParts {
  const parts = getFormatter(timeZone).formatToParts(new Date(epochSec * 1000));
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    if (part.type === "year") {
      year = Number(part.value);
    } else if (part.type === "month") {
      month = Number(part.value);
    } else if (part.type === "day") {
      day = Number(part.value);
    } else if (part.type === "hour") {
      hour = Number(part.value);
    } else if (part.type === "minute") {
      minute = Number(part.value);
    } else if (part.type === "second") {
      second = Number(part.value);
    }
  }
  if (hour === 24) {
    hour = 0;
  }
  return { year, month, day, hour, minute, second };
}

function addLocalDays(
  year: number,
  month: number,
  day: number,
  delta: number,
): { year: number; month: number; day: number } {
  const date = new Date(Date.UTC(year, month - 1, day + delta));
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

/**
 * Convert a local calendar date/time in `timeZone` to Unix seconds. Iterates
 * the timezone offset because DST transitions make the local->UTC mapping
 * non-linear.
 */
function localToEpochSeconds(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const naive = Date.UTC(year, month - 1, day, hour, minute, 0) / 1000;
  let candidate = naive;
  for (let iteration = 0; iteration < 4; iteration += 1) {
    const parts = zonedParts(candidate, timeZone);
    const asUtc =
      Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) /
      1000;
    const offset = asUtc - candidate;
    const next = naive - offset;
    if (next === candidate) {
      break;
    }
    candidate = next;
  }
  return candidate;
}

const RESET_TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/u;

export function parseResetTime(resetTime: string): { hour: number; minute: number } {
  const match = RESET_TIME_PATTERN.exec(resetTime);
  if (!match) {
    throw new Error(`Invalid resetTime: ${resetTime}`);
  }
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

/**
 * Compute the daily quota window containing `nowSec` for a reset time
 * (`HH:MM`) interpreted in `timeZone`. DST transitions yield 23-hour and
 * 25-hour windows without skewing the local reset wall-clock time.
 */
export function dailyWindow(nowSec: number, resetTime: string, timeZone: string): DailyWindow {
  const { hour, minute } = parseResetTime(resetTime);
  const local = zonedParts(nowSec, timeZone);
  const todayBoundary = localToEpochSeconds(
    local.year,
    local.month,
    local.day,
    hour,
    minute,
    timeZone,
  );

  if (nowSec >= todayBoundary) {
    const next = addLocalDays(local.year, local.month, local.day, 1);
    return {
      windowStart: todayBoundary,
      resetsAt: localToEpochSeconds(next.year, next.month, next.day, hour, minute, timeZone),
    };
  }

  const previous = addLocalDays(local.year, local.month, local.day, -1);
  return {
    windowStart: localToEpochSeconds(
      previous.year,
      previous.month,
      previous.day,
      hour,
      minute,
      timeZone,
    ),
    resetsAt: todayBoundary,
  };
}

function pad(value: number, length = 2): string {
  return String(value).padStart(length, "0");
}

/**
 * Format an instant as ISO-8601 local time in `timeZone` with its UTC offset,
 * for example `2027-01-01T00:00:00+02:00`.
 */
export function formatInTimezone(epochSec: number, timeZone: string): string {
  const parts = zonedParts(epochSec, timeZone);
  const asUtc =
    Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) / 1000;
  const offsetSeconds = asUtc - epochSec;
  const sign = offsetSeconds >= 0 ? "+" : "-";
  const absolute = Math.abs(offsetSeconds);
  const offsetHours = Math.floor(absolute / 3600);
  const offsetMinutes = Math.floor((absolute % 3600) / 60);
  return `${pad(parts.year, 4)}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}${sign}${pad(offsetHours)}:${pad(offsetMinutes)}`;
}
