import { expect, test } from "bun:test";
import { dailyWindow, formatInTimezone, isValidTimeZone, parseResetTime } from "./quota-window";

function sec(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}

function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

function expectWindow(
  nowIso: string,
  resetTime: string,
  timeZone: string,
  expected: {
    windowStartIso: string;
    resetsAtIso: string;
  },
): void {
  const window = dailyWindow(sec(nowIso), resetTime, timeZone);
  expect(iso(window.windowStart)).toBe(expected.windowStartIso);
  expect(iso(window.resetsAt)).toBe(expected.resetsAtIso);
}

test("UTC daily window before, after, and exactly at reset time", () => {
  expectWindow("2026-06-15T10:00:00Z", "00:00", "UTC", {
    windowStartIso: "2026-06-15T00:00:00.000Z",
    resetsAtIso: "2026-06-16T00:00:00.000Z",
  });
  expectWindow("2026-06-15T04:29:00Z", "04:30", "UTC", {
    windowStartIso: "2026-06-14T04:30:00.000Z",
    resetsAtIso: "2026-06-15T04:30:00.000Z",
  });
  expectWindow("2026-06-15T04:30:00Z", "04:30", "UTC", {
    windowStartIso: "2026-06-15T04:30:00.000Z",
    resetsAtIso: "2026-06-16T04:30:00.000Z",
  });
});

test("Africa/Johannesburg window follows local midnight (UTC+2)", () => {
  expectWindow("2026-06-15T21:59:00Z", "00:00", "Africa/Johannesburg", {
    windowStartIso: "2026-06-14T22:00:00.000Z",
    resetsAtIso: "2026-06-15T22:00:00.000Z",
  });
  const window = dailyWindow(sec("2026-06-15T22:00:00Z"), "00:00", "Africa/Johannesburg");
  expect(iso(window.windowStart)).toBe("2026-06-15T22:00:00.000Z");
  expect(iso(window.resetsAt)).toBe("2026-06-16T22:00:00.000Z");
});

test("America/New_York spring-forward day has a 23-hour window", () => {
  const window = dailyWindow(sec("2026-03-08T16:00:00Z"), "00:00", "America/New_York");
  expect(iso(window.windowStart)).toBe("2026-03-08T05:00:00.000Z");
  expect(iso(window.resetsAt)).toBe("2026-03-09T04:00:00.000Z");
  expect(window.resetsAt - window.windowStart).toBe(23 * 3600);
});

test("America/New_York fall-back day has a 25-hour window", () => {
  const window = dailyWindow(sec("2026-11-01T17:00:00Z"), "00:00", "America/New_York");
  expect(iso(window.windowStart)).toBe("2026-11-01T04:00:00.000Z");
  expect(iso(window.resetsAt)).toBe("2026-11-02T05:00:00.000Z");
  expect(window.resetsAt - window.windowStart).toBe(25 * 3600);
});

test("Australia/Lord_Howe 30-minute DST transitions keep local reset time", () => {
  const end = dailyWindow(sec("2026-04-05T05:00:00Z"), "00:00", "Australia/Lord_Howe");
  expect(iso(end.windowStart)).toBe("2026-04-04T13:00:00.000Z");
  expect(iso(end.resetsAt)).toBe("2026-04-05T13:30:00.000Z");
  expect(end.resetsAt - end.windowStart).toBe(24.5 * 3600);

  const start = dailyWindow(sec("2026-10-04T05:00:00Z"), "00:00", "Australia/Lord_Howe");
  expect(iso(start.windowStart)).toBe("2026-10-03T13:30:00.000Z");
  expect(iso(start.resetsAt)).toBe("2026-10-04T13:00:00.000Z");
  expect(start.resetsAt - start.windowStart).toBe(23.5 * 3600);
});

test("month boundary window stays anchored to resetTime in the configured zone", () => {
  expectWindow("2026-07-01T01:00:00Z", "04:30", "Africa/Johannesburg", {
    windowStartIso: "2026-06-30T02:30:00.000Z",
    resetsAtIso: "2026-07-01T02:30:00.000Z",
  });
});

test("formatInTimezone renders local ISO time with numeric UTC offset", () => {
  expect(formatInTimezone(sec("2026-12-31T22:00:00Z"), "Africa/Johannesburg")).toBe(
    "2027-01-01T00:00:00+02:00",
  );
  expect(formatInTimezone(sec("2026-07-01T16:00:00Z"), "America/New_York")).toBe(
    "2026-07-01T12:00:00-04:00",
  );
  expect(formatInTimezone(sec("2026-07-01T00:00:00Z"), "Australia/Lord_Howe")).toBe(
    "2026-07-01T10:30:00+10:30",
  );
});

test("timezone validation and resetTime parsing reject invalid values", () => {
  expect(isValidTimeZone("UTC")).toBe(true);
  expect(isValidTimeZone("Africa/Johannesburg")).toBe(true);
  expect(isValidTimeZone("Not/AZone")).toBe(false);
  expect(isValidTimeZone("")).toBe(false);
  expect(parseResetTime("04:30")).toEqual({ hour: 4, minute: 30 });
  expect(() => parseResetTime("24:00")).toThrow();
  expect(() => parseResetTime("4:30")).toThrow();
});
