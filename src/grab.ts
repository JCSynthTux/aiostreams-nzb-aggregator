import { createHmac, timingSafeEqual } from "node:crypto";
import type { ResolvedIndexer, RuntimeConfig } from "./config";
import { type Logger, sanitizeUpstreamDetail } from "./logger";
import type { AggregatorMetrics, UpstreamErrorReason } from "./metrics";
import { errorXml } from "./newznab";
import {
  followRedirectsSafe,
  isTrustedUpstreamUrl,
  RedirectError,
  type UpstreamClient,
  UpstreamError,
} from "./upstream-client";

export type GrabTokenErrorReason =
  "malformed" | "signature" | "expired" | "invalid_payload" | "scheme" | "indexer" | "origin";

export class GrabTokenError extends Error {
  readonly reason: GrabTokenErrorReason;

  constructor(reason: GrabTokenErrorReason, message = "Invalid grab token") {
    super(message);
    this.name = "GrabTokenError";
    this.reason = reason;
  }
}

export interface VerifiedGrabTarget {
  indexer: ResolvedIndexer;
  url: URL;
}

export interface GrabSuccess {
  ok: true;
  status: 200;
  headers: Record<string, string>;
  body: ReadableStream<Uint8Array>;
}

export interface GrabFailure {
  ok: false;
  status: number;
  errorXml: string;
}

export type GrabResult = GrabSuccess | GrabFailure;

export interface GrabServiceDeps {
  config: RuntimeConfig;
  metrics: AggregatorMetrics;
  logger: Logger;
  upstream: UpstreamClient;
  /** Returns milliseconds since the Unix epoch. */
  now?: () => number;
}

export interface GrabService {
  signTarget(input: { indexer: ResolvedIndexer; url: string | URL }): string;
  verifyToken(token: string): VerifiedGrabTarget | GrabTokenError;
  handleGrab(
    token: string | null | undefined,
    opts?: { signal?: AbortSignal },
  ): Promise<GrabResult>;
}

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/u;

function base64UrlEncode(input: string | Buffer): string {
  const buffer = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/u, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractContentDispositionFilename(header: string | null): string | undefined {
  if (!header) {
    return undefined;
  }
  const extended = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;]+)/iu.exec(header);
  if (extended) {
    const raw = extended[1].trim().replace(/^"|"$/gu, "");
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  const quoted = /filename\s*=\s*"((?:\\.|[^"])*)"/iu.exec(header);
  if (quoted) {
    return quoted[1].replace(/\\(.)/gu, "$1");
  }
  const bare = /filename\s*=\s*([^;]+)/iu.exec(header);
  if (bare) {
    return bare[1].trim();
  }
  return undefined;
}

function stripControlCharacters(input: string): string {
  let output = "";
  for (const character of input) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f)) {
      continue;
    }
    output += character;
  }
  return output;
}

export function sanitizeFilename(input: string | undefined): string {
  let candidate = input ?? "";
  candidate = stripControlCharacters(candidate);
  candidate = candidate.replace(/[^\x20-\x7e]/gu, "_");
  candidate = candidate.replace(/["']/gu, "");
  candidate = candidate.replace(/\\/gu, "/");
  const segments = candidate.split("/");
  candidate = (segments[segments.length - 1] ?? "").trim();
  if (candidate.length === 0 || candidate === "." || candidate === "..") {
    candidate = "download";
  }
  if (candidate.length > 200) {
    candidate = candidate.slice(0, 200);
  }
  if (/\.nzb$/iu.test(candidate)) {
    candidate = `${candidate.slice(0, -4)}.nzb`;
  } else {
    candidate = `${candidate}.nzb`;
  }
  return candidate;
}

function deriveFilename(headers: Headers, finalUrl: URL): string {
  const fromHeader = extractContentDispositionFilename(headers.get("content-disposition"));
  if (fromHeader !== undefined && fromHeader.trim().length > 0) {
    return sanitizeFilename(fromHeader);
  }
  const segments = finalUrl.pathname.split("/").filter((segment) => segment.length > 0);
  const lastSegment = segments.length > 0 ? segments[segments.length - 1] : undefined;
  if (lastSegment !== undefined) {
    try {
      return sanitizeFilename(decodeURIComponent(lastSegment));
    } catch {
      return sanitizeFilename(lastSegment);
    }
  }
  return sanitizeFilename(undefined);
}

export function createGrabService(deps: GrabServiceDeps): GrabService {
  const { config, metrics, logger, upstream } = deps;
  const nowMs = (): number => (deps.now ? deps.now() : Date.now());

  const signTarget = (input: { indexer: ResolvedIndexer; url: string | URL }): string => {
    const { indexer } = input;
    let target: URL;
    try {
      target = input.url instanceof URL ? new URL(input.url.href) : new URL(input.url);
    } catch {
      throw new GrabTokenError("malformed", "Invalid grab target URL");
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      throw new GrabTokenError("scheme", "Invalid grab target scheme");
    }
    target.username = "";
    target.password = "";
    target.searchParams.delete("apikey");
    target.hash = "";

    const configuredOrigin = new URL(indexer.url);
    if (!isTrustedUpstreamUrl(target, configuredOrigin, indexer.grabHosts ?? [])) {
      throw new GrabTokenError("origin", "Grab target origin mismatch");
    }

    const exp = Math.floor(nowMs() / 1000 + config.aggregator.grabLinkTtlHours * 3600);
    const payload = JSON.stringify({
      indexer: indexer.name,
      url: target.href,
      exp,
    });
    const payloadPart = base64UrlEncode(payload);
    const signature = createHmac("sha256", config.grabSecret).update(payloadPart).digest();
    return `${payloadPart}.${base64UrlEncode(signature)}`;
  };

  const verifyToken = (token: string): VerifiedGrabTarget | GrabTokenError => {
    if (typeof token !== "string" || token.length === 0) {
      return new GrabTokenError("malformed");
    }
    const parts = token.split(".");
    if (parts.length !== 2 || parts[0].length === 0 || parts[1].length === 0) {
      return new GrabTokenError("malformed");
    }
    const [payloadPart, signaturePart] = parts;
    if (!BASE64URL_PATTERN.test(payloadPart) || !BASE64URL_PATTERN.test(signaturePart)) {
      return new GrabTokenError("malformed");
    }

    const expectedSignature = createHmac("sha256", config.grabSecret).update(payloadPart).digest();
    let providedSignature: Buffer;
    try {
      providedSignature = Buffer.from(signaturePart, "base64url");
    } catch {
      return new GrabTokenError("malformed");
    }
    if (providedSignature.length !== expectedSignature.length) {
      return new GrabTokenError("signature", "Grab token signature length mismatch");
    }
    if (!timingSafeEqual(providedSignature, expectedSignature)) {
      return new GrabTokenError("signature", "Grab token signature mismatch");
    }

    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
    } catch {
      return new GrabTokenError("invalid_payload");
    }
    if (!isRecord(payload)) {
      return new GrabTokenError("invalid_payload");
    }
    const { indexer: indexerName, url: rawUrl, exp } = payload;
    if (
      typeof indexerName !== "string" ||
      indexerName.length === 0 ||
      typeof rawUrl !== "string" ||
      rawUrl.length === 0 ||
      typeof exp !== "number" ||
      !Number.isFinite(exp)
    ) {
      return new GrabTokenError("invalid_payload");
    }

    const nowSeconds = Math.floor(nowMs() / 1000);
    if (exp <= nowSeconds) {
      return new GrabTokenError("expired", "Grab token expired");
    }

    let target: URL;
    try {
      target = new URL(rawUrl);
    } catch {
      return new GrabTokenError("invalid_payload");
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      return new GrabTokenError("scheme", "Grab target scheme rejected");
    }
    if (target.username !== "" || target.password !== "") {
      return new GrabTokenError("invalid_payload");
    }

    const indexer = config.indexers.find((candidate) => candidate.name === indexerName);
    if (!indexer?.enabled) {
      return new GrabTokenError("indexer", "Grab indexer unavailable");
    }
    const configuredOrigin = new URL(indexer.url);
    if (!isTrustedUpstreamUrl(target, configuredOrigin, indexer.grabHosts ?? [])) {
      return new GrabTokenError("origin", "Grab target origin rejected");
    }

    return { indexer, url: target };
  };

  const handleGrab = async (
    token: string | null | undefined,
    opts: { signal?: AbortSignal } = {},
  ): Promise<GrabResult> => {
    if (token === undefined || token === null || token === "") {
      return {
        ok: false,
        status: 400,
        errorXml: errorXml(200, "Missing parameter: guid"),
      };
    }

    const verified = verifyToken(token);
    if (verified instanceof GrabTokenError) {
      logger.warn("grab token rejected", { reason: verified.reason });
      return {
        ok: false,
        status: 400,
        errorXml: errorXml(900, "Invalid or expired grab token"),
      };
    }

    const { indexer, url } = verified;
    const startedAt = Date.now();

    try {
      const { response, url: finalUrl } = await followRedirectsSafe(url, indexer, {
        max: 3,
        signal: opts.signal,
        fetchIndexer: upstream.fetchIndexer,
      });

      if (response.body === null) {
        metrics.indexerErrorsTotal.inc(indexer.name, "invalid_response");
        logger.warn("grab failed", {
          indexer: indexer.name,
          reason: "invalid_response",
          status: response.status,
          contentType: response.headers.get("content-type"),
          bodyBytes: 0,
          elapsedMs: Math.max(0, Date.now() - startedAt),
          detail: "Upstream grab response had no body",
        });
        return {
          ok: false,
          status: 500,
          errorXml: errorXml(900, "Upstream grab failed"),
        };
      }

      metrics.grabsTotal.inc(indexer.name);
      metrics.grabDurationSeconds.observe(
        indexer.name,
        Math.max(0, (Date.now() - startedAt) / 1000),
      );

      const filename = deriveFilename(response.headers, finalUrl);
      return {
        ok: true,
        status: 200,
        headers: {
          "Content-Type": "application/x-nzb",
          "Content-Disposition": `attachment; filename="${filename}"`,
        },
        body: response.body,
      };
    } catch (error) {
      let reason: UpstreamErrorReason = "network";
      if (error instanceof RedirectError) {
        reason = "invalid_response";
        metrics.indexerErrorsTotal.inc(indexer.name, "invalid_response");
      } else if (error instanceof UpstreamError) {
        reason = error.reason;
      } else {
        metrics.indexerErrorsTotal.inc(indexer.name, "network");
      }
      const status =
        error instanceof UpstreamError || error instanceof RedirectError
          ? (error.status ?? null)
          : null;
      const contentType =
        error instanceof UpstreamError || error instanceof RedirectError
          ? (error.contentType ?? null)
          : null;
      const elapsedMs =
        error instanceof UpstreamError
          ? (error.durationMs ?? Math.max(0, Date.now() - startedAt))
          : error instanceof RedirectError
            ? (error.elapsedMs ?? Math.max(0, Date.now() - startedAt))
            : Math.max(0, Date.now() - startedAt);
      const detail = sanitizeUpstreamDetail(
        error instanceof Error ? error.message : "Unknown grab failure",
        [indexer.apiKey],
      );
      logger.warn("grab failed", {
        indexer: indexer.name,
        reason,
        status,
        contentType,
        bodyBytes: 0,
        elapsedMs,
        detail,
      });
      return {
        ok: false,
        status: 500,
        errorXml: errorXml(900, "Upstream grab failed"),
      };
    }
  };

  return {
    signTarget,
    verifyToken,
    handleGrab,
  };
}
