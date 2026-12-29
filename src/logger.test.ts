import { expect, test } from "bun:test";
import {
  createLogger,
  type LogLevel,
  logRequest,
  redactPath,
  sanitizeUpstreamDetail,
  type WritableSink,
} from "./logger";

function captureSink(): { sink: WritableSink; lines: () => unknown[]; raw: () => string } {
  let buffer = "";
  return {
    sink: {
      write(chunk: string) {
        buffer += chunk;
        return true;
      },
    },
    lines: () =>
      buffer
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line)),
    raw: () => buffer,
  };
}

test("logger writes parseable JSON lines with timestamp, level, and msg", () => {
  const capture = captureSink();
  const logger = createLogger("info", capture.sink);
  logger.info("hello", { indexer: "alpha", count: 2 });
  const lines = capture.lines() as Array<Record<string, unknown>>;
  expect(lines).toHaveLength(1);
  expect(lines[0].level).toBe("info");
  expect(lines[0].msg).toBe("hello");
  expect(lines[0].indexer).toBe("alpha");
  expect(lines[0].count).toBe(2);
  expect(typeof lines[0].ts).toBe("string");
  expect(Number.isNaN(Date.parse(lines[0].ts as string))).toBe(false);
});

test("logger filters levels below configured severity", () => {
  const capture = captureSink();
  const logger = createLogger("warn", capture.sink);
  logger.debug("hidden debug");
  logger.info("hidden info");
  logger.warn("visible warn");
  logger.error("visible error");
  const lines = capture.lines() as Array<{ level: string; msg: string }>;
  expect(lines.map((line) => line.msg)).toEqual(["visible warn", "visible error"]);
});

test("logger supports debug level and filters error below threshold not possible", () => {
  const capture = captureSink();
  const logger = createLogger("debug", capture.sink);
  logger.debug("dbg", { value: undefined, nil: null });
  const lines = capture.lines() as Array<Record<string, unknown>>;
  expect(lines).toHaveLength(1);
  expect(lines[0].msg).toBe("dbg");
  expect("value" in lines[0]).toBe(false);
  expect(lines[0].nil).toBeNull();
});

test("createLogger rejects an invalid level", () => {
  expect(() => createLogger("verbose" as LogLevel)).toThrow(/log level/i);
});

test("logger does not throw on circular, bigint, or error fields", () => {
  const capture = captureSink();
  const logger = createLogger("info", capture.sink);
  const circular: Record<string, unknown> = { name: "loop" };
  circular.self = circular;
  const arrayCircular: unknown[] = [];
  arrayCircular.push(arrayCircular);
  logger.info("tricky", {
    circular,
    arrayCircular,
    big: 123n,
    err: new Error("boom"),
    undef: undefined,
  });
  const lines = capture.lines() as Array<Record<string, unknown>>;
  expect(lines).toHaveLength(1);
  expect((lines[0].circular as Record<string, unknown>).self).toBe("[Circular]");
  expect((lines[0].arrayCircular as unknown[])[0]).toBe("[Circular]");
  expect(lines[0].big).toBe("123");
  expect(lines[0].err).toEqual({ name: "Error", message: "boom" });
  expect("undef" in lines[0]).toBe(false);
});

test("redactPath keeps only the path and allowlisted t/limit/offset params", () => {
  expect(redactPath("/api?t=caps&apikey=super-secret-client-key")).toBe("/api?t=caps");
  expect(
    redactPath("/api?t=movie&q=matrix&limit=25&offset=5&guid=secret-token&custom=secret-value"),
  ).toBe("/api?t=movie&limit=25&offset=5");
  expect(redactPath("/api?apikey=only-secret&guid=token")).toBe("/api");
  expect(redactPath("/api")).toBe("/api");
  expect(redactPath("/api?offset=0&limit=100&t=search#fragment")).toBe(
    "/api?offset=0&limit=100&t=search",
  );
});

test("logRequest emits required fields with redacted path and no secrets", () => {
  const capture = captureSink();
  const logger = createLogger("info", capture.sink);
  logRequest(logger, {
    method: "GET",
    path: "/api?t=caps&apikey=super-secret-client-key&guid=secret-guid",
    status: 401,
    durationMs: 12.5,
  });
  const lines = capture.lines() as Array<Record<string, unknown>>;
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    level: "info",
    method: "GET",
    path: "/api?t=caps",
    status: 401,
    duration_ms: 12.5,
  });
  expect(typeof lines[0].msg).toBe("string");
  expect(typeof lines[0].ts).toBe("string");
  expect(capture.raw()).not.toContain("super-secret-client-key");
  expect(capture.raw()).not.toContain("secret-guid");
  expect(capture.raw()).not.toContain("X-Api-Key");
});

test("logRequest respects configured log level", () => {
  const capture = captureSink();
  const logger = createLogger("warn", capture.sink);
  logRequest(logger, { method: "GET", path: "/api?t=caps", status: 200, durationMs: 5 });
  expect(capture.lines()).toHaveLength(0);
  logger.warn("warning", { detail: "kept" });
  expect(capture.lines()).toHaveLength(1);
});

test("logger keeps JSON valid even with fields containing special characters", () => {
  const capture = captureSink();
  const logger = createLogger("info", capture.sink);
  logger.info("line\nbreak", { text: 'quote " and \\ slash' });
  const lines = capture.lines() as Array<Record<string, unknown>>;
  expect(lines).toHaveLength(1);
  expect(lines[0].msg).toBe("line\nbreak");
  expect(lines[0].text).toBe('quote " and \\ slash');
});

test("sanitizeUpstreamDetail redacts secrets, URL queries, tokens, and caps length", () => {
  const secret = "upstream-secret-key-value";
  const detail = sanitizeUpstreamDetail(
    `Here https://api.example/api?t=search&apikey=${secret}&q=x apikey=${secret} Bearer abc.def.ghi ${"a".repeat(40)} \u0000 tail`,
    [secret],
  );
  expect(detail).not.toContain(secret);
  expect(detail).not.toContain("?t=");
  expect(detail).not.toContain("apikey");
  expect(detail).not.toContain("abc.def.ghi");
  expect(detail).not.toContain("a".repeat(40));
  expect(detail).not.toContain("\u0000");
  expect(detail).toContain("[REDACTED]");
  expect(detail.length).toBeLessThanOrEqual(120);
  expect(sanitizeUpstreamDetail("word ".repeat(100), [], 200).length).toBe(200);
});
