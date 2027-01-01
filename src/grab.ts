import { createHmac, timingSafeEqual } from "node:crypto";
import type { ResolvedIndexer, RuntimeConfig } from "./config";
import { type Logger, sanitizeUpstreamDetail } from "./logger";
import type { AggregatorMetrics, UpstreamErrorReason } from "./metrics";
import { errorXml, isQuotaExhaustedNewznabError, parseNewznabErrorXml } from "./newznab";
import type { ProviderOverrides, UpstreamProvider } from "./provider";
import { type QuotaDecision, type QuotaManager, quotaLimitLabel } from "./quota";
import { formatInTimezone, type QuotaUnit } from "./quota-window";
import {
  followRedirectsSafe,
  isTrustedUpstreamUrl,
  RedirectError,
  type UpstreamClient,
  UpstreamError,
} from "./upstream-client";

export const MAX_GRAB_TOKEN_LENGTH = 2048;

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

/** A signed grab target: either an upstream URL or a provider-owned reference. */
export type GrabTarget =
  { kind: "url"; url: string | URL } | { kind: "reference"; reference: string };

export type VerifiedGrabTarget =
  | { kind: "url"; indexer: ResolvedIndexer; url: URL }
  | { kind: "reference"; indexer: ResolvedIndexer; reference: string };

export interface BuildGrabEnclosureUrlInput {
  indexer: ResolvedIndexer;
  publicOrigin: string;
  callerKey: string;
  target: GrabTarget;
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
  /** Optional quota manager; absent when no quotas are configured. */
  quotas?: QuotaManager;
  /** Resolved providers keyed by indexer name; used to dispatch grabs to provider protocols. */
  providers?: ProviderOverrides;
  /** Returns milliseconds since the Unix epoch. */
  now?: () => number;
}

export interface GrabService {
  signTarget(input: { indexer: ResolvedIndexer; url: string | URL }): string;
  signReference(input: { indexer: ResolvedIndexer; reference: string }): string;
  /** Turn a grab target into the aggregator's signed enclosure URL. */
  buildEnclosureUrl(input: BuildGrabEnclosureUrlInput): string;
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

const GRAB_ERROR_XML_CAP_BYTES = 64 * 1024;
const GRAB_PEEK_MAX_BYTES = 16 * 1024;

type GrabBodyClassification =
  | { kind: "error"; code: string; description: string }
  | { kind: "stream"; body: ReadableStream<Uint8Array> };

async function classifyGrabBody(body: ReadableStream<Uint8Array>): Promise<GrabBodyClassification> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  const decoder = new TextDecoder();
  let text = "";

  const decodeAll = (): string => {
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(merged);
  };

  const rebuild = (): ReadableStream<Uint8Array> => {
    let index = 0;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (index < chunks.length) {
            controller.enqueue(chunks[index]);
            index += 1;
            return;
          }
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          controller.enqueue(value);
        } catch (error) {
          controller.error(error);
        }
      },
      async cancel(reason) {
        try {
          await reader.cancel(reason);
        } catch {
          // Ignore cancel errors on an already errored stream.
        }
      },
    });
  };

  const classifyPrefix = (): "need-more" | "other" | "error" => {
    let stripped = text.replace(/^\uFEFF?[\s\uFEFF]*/u, "");
    if (stripped.length === 0) {
      return "need-more";
    }
    if (stripped.startsWith("<?xml")) {
      const end = stripped.indexOf("?>");
      if (end < 0) {
        return stripped.length > 200 ? "other" : "need-more";
      }
      stripped = stripped.slice(end + 2).replace(/^[\s\uFEFF]*/u, "");
      if (stripped.length === 0) {
        return "need-more";
      }
    } else if ("<?xml".startsWith(stripped)) {
      return "need-more";
    }
    if (stripped.startsWith("<error")) {
      if (stripped.length < "<error".length) {
        return "need-more";
      }
      if (/^<error\b[^>]*\/>/iu.test(stripped) || /<\/error\s*>/iu.test(stripped)) {
        return "error";
      }
      return totalBytes > GRAB_ERROR_XML_CAP_BYTES ? "other" : "need-more";
    }
    if ("<error".startsWith(stripped) && stripped.length < "<error".length) {
      return "need-more";
    }
    return "other";
  };

  const tryError = (): GrabBodyClassification | undefined => {
    const parsed = parseNewznabErrorXml(decodeAll());
    if (parsed) {
      return { kind: "error", ...parsed };
    }
    return undefined;
  };

  while (true) {
    const decision = classifyPrefix();
    if (decision === "other") {
      return { kind: "stream", body: rebuild() };
    }
    if (decision === "error" || totalBytes > GRAB_ERROR_XML_CAP_BYTES) {
      const parsed = tryError();
      if (parsed) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel errors on the already-complete error body.
        }
        return parsed;
      }
      return { kind: "stream", body: rebuild() };
    }

    const { done, value } = await reader.read();
    if (done) {
      const parsed = tryError();
      if (parsed) {
        return parsed;
      }
      return { kind: "stream", body: rebuild() };
    }
    chunks.push(value);
    totalBytes += value.byteLength;
    text += decoder.decode(value, { stream: true });
    if (totalBytes > GRAB_PEEK_MAX_BYTES && classifyPrefix() === "need-more") {
      const parsed = tryError();
      if (parsed) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel errors on the already-complete error body.
        }
        return parsed;
      }
      return { kind: "stream", body: rebuild() };
    }
  }
}

function resolveInBandQuotaUnit(description: string): QuotaUnit {
  if (/\b(?:nzb|download)\b/iu.test(description)) {
    return "nzb";
  }
  return "api";
}

export function quotaExceededDescription(unit: QuotaUnit, decision: QuotaDecision | null): string {
  if (decision !== null) {
    const resetsAt = formatInTimezone(decision.resetsAt, decision.timezone);
    return `Indexer quota exceeded (${unit}); resets at ${resetsAt}`;
  }
  return `Indexer quota exceeded (${unit})`;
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

function encodeGrabEnclosureUrl(publicOrigin: string, callerKey: string, token: string): string {
  const base = publicOrigin.replace(/\/+$/u, "");
  const encodedToken = encodeURIComponent(token);
  return `${base}/api?t=get&guid=${encodedToken}&id=${encodedToken}&apikey=${encodeURIComponent(callerKey)}`;
}

function lookupProvider(
  providers: ProviderOverrides | undefined,
  indexerName: string,
): UpstreamProvider | undefined {
  if (providers === undefined) {
    return undefined;
  }
  if (typeof (providers as ReadonlyMap<string, UpstreamProvider>).get === "function") {
    return (providers as ReadonlyMap<string, UpstreamProvider>).get(indexerName);
  }
  return (providers as Readonly<Record<string, UpstreamProvider>>)[indexerName];
}

function configuredProvider(indexer: ResolvedIndexer): string {
  return indexer.provider ?? "newznab";
}

export function createGrabService(deps: GrabServiceDeps): GrabService {
  const { config, metrics, logger, upstream, quotas } = deps;
  const nowMs = (): number => (deps.now ? deps.now() : Date.now());

  const signGrabTarget = (input: { indexer: ResolvedIndexer; target: GrabTarget }): string => {
    const { indexer, target } = input;
    const exp = Math.floor(nowMs() / 1000 + config.aggregator.grabLinkTtlHours * 3600);
    let payload: string;
    if (target.kind === "url") {
      if (configuredProvider(indexer) !== "newznab") {
        throw new GrabTokenError(
          "invalid_payload",
          "Grab target URL is not valid for this provider",
        );
      }
      let parsed: URL;
      try {
        parsed = target.url instanceof URL ? new URL(target.url.href) : new URL(target.url);
      } catch {
        throw new GrabTokenError("malformed", "Invalid grab target URL");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new GrabTokenError("scheme", "Invalid grab target scheme");
      }
      parsed.username = "";
      parsed.password = "";
      parsed.searchParams.delete("apikey");
      parsed.hash = "";

      const configuredOrigin = new URL(indexer.url);
      if (!isTrustedUpstreamUrl(parsed, configuredOrigin, indexer.grabHosts ?? [])) {
        throw new GrabTokenError("origin", "Grab target origin mismatch");
      }
      payload = JSON.stringify({ indexer: indexer.name, url: parsed.href, exp });
    } else {
      if (configuredProvider(indexer) === "newznab") {
        throw new GrabTokenError(
          "invalid_payload",
          "Grab reference is not valid for this provider",
        );
      }
      if (typeof target.reference !== "string" || target.reference.length === 0) {
        throw new GrabTokenError("invalid_payload", "Invalid download reference");
      }
      payload = JSON.stringify({ indexer: indexer.name, ref: target.reference, exp });
    }
    const payloadPart = base64UrlEncode(payload);
    const signature = createHmac("sha256", config.grabSecret).update(payloadPart).digest();
    const token = `${payloadPart}.${base64UrlEncode(signature)}`;
    if (token.length > MAX_GRAB_TOKEN_LENGTH) {
      throw new GrabTokenError("invalid_payload", "Grab token exceeds maximum length");
    }
    return token;
  };

  const signTarget = (input: { indexer: ResolvedIndexer; url: string | URL }): string =>
    signGrabTarget({ indexer: input.indexer, target: { kind: "url", url: input.url } });

  const signReference = (input: { indexer: ResolvedIndexer; reference: string }): string =>
    signGrabTarget({
      indexer: input.indexer,
      target: { kind: "reference", reference: input.reference },
    });

  const buildEnclosureUrl = (input: BuildGrabEnclosureUrlInput): string => {
    const token = signGrabTarget({ indexer: input.indexer, target: input.target });
    return encodeGrabEnclosureUrl(input.publicOrigin, input.callerKey, token);
  };

  const verifyToken = (token: string): VerifiedGrabTarget | GrabTokenError => {
    if (typeof token !== "string" || token.length === 0) {
      return new GrabTokenError("malformed");
    }
    if (token.length > MAX_GRAB_TOKEN_LENGTH) {
      return new GrabTokenError("malformed", "Grab token too long");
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
    const indexerName = payload.indexer;
    const exp = payload.exp;
    if (
      typeof indexerName !== "string" ||
      indexerName.length === 0 ||
      typeof exp !== "number" ||
      !Number.isFinite(exp)
    ) {
      return new GrabTokenError("invalid_payload");
    }

    const hasUrl = Object.hasOwn(payload, "url") && payload.url !== undefined;
    const hasRef =
      (Object.hasOwn(payload, "ref") && payload.ref !== undefined) ||
      (Object.hasOwn(payload, "reference") && payload.reference !== undefined);
    if (hasUrl === hasRef) {
      return new GrabTokenError("invalid_payload");
    }
    let rawUrl: string | undefined;
    let rawRef: string | undefined;
    if (hasUrl) {
      if (typeof payload.url !== "string" || payload.url.length === 0) {
        return new GrabTokenError("invalid_payload");
      }
      rawUrl = payload.url;
    } else {
      const candidate = payload.ref !== undefined ? payload.ref : payload.reference;
      if (typeof candidate !== "string" || candidate.length === 0) {
        return new GrabTokenError("invalid_payload");
      }
      rawRef = candidate;
    }

    const nowSeconds = Math.floor(nowMs() / 1000);
    if (exp <= nowSeconds) {
      return new GrabTokenError("expired", "Grab token expired");
    }

    const indexer = config.indexers.find((candidate) => candidate.name === indexerName);
    if (!indexer?.enabled) {
      return new GrabTokenError("indexer", "Grab indexer unavailable");
    }

    if (rawRef !== undefined) {
      if (configuredProvider(indexer) === "newznab") {
        return new GrabTokenError("invalid_payload", "Grab reference not valid for this provider");
      }
      return { kind: "reference", indexer, reference: rawRef };
    }

    let target: URL;
    try {
      target = new URL(rawUrl as string);
    } catch {
      return new GrabTokenError("invalid_payload");
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      return new GrabTokenError("scheme", "Grab target scheme rejected");
    }
    if (target.username !== "" || target.password !== "") {
      return new GrabTokenError("invalid_payload");
    }
    if (configuredProvider(indexer) !== "newznab") {
      return new GrabTokenError("invalid_payload", "Grab target URL not valid for this provider");
    }
    const configuredOrigin = new URL(indexer.url);
    if (!isTrustedUpstreamUrl(target, configuredOrigin, indexer.grabHosts ?? [])) {
      return new GrabTokenError("origin", "Grab target origin rejected");
    }

    return { kind: "url", indexer, url: target };
  };

  const handleUrlGrab = async (
    verified: Extract<VerifiedGrabTarget, { kind: "url" }>,
    opts: { signal?: AbortSignal } = {},
  ): Promise<GrabResult> => {
    const { indexer, url } = verified;
    const startedAt = Date.now();

    if (quotas) {
      const reservation = await quotas.reserve(indexer.name, "nzb");
      if (reservation !== null && !reservation.allowed) {
        logger.warn("indexer quota exceeded", {
          indexer: indexer.name,
          unit: reservation.unit,
          used: reservation.used,
          limit: quotaLimitLabel(reservation.limit),
          resetsAt: reservation.resetsAt,
        });
        return {
          ok: false,
          status: 200,
          errorXml: errorXml(900, quotaExceededDescription(reservation.unit, reservation)),
        };
      }
    }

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

      const classified = await classifyGrabBody(response.body);
      if (classified.kind === "error") {
        const { code, description } = classified;
        if (isQuotaExhaustedNewznabError(code, description)) {
          const unit = resolveInBandQuotaUnit(description);
          const decision = quotas ? await quotas.markExhausted(indexer.name, unit) : null;
          metrics.indexerErrorsTotal.inc(indexer.name, "quota_exhausted");
          logger.warn("upstream quota exhausted", {
            indexer: indexer.name,
            reason: "quota_exhausted",
            status: response.status,
            contentType: response.headers.get("content-type"),
            elapsedMs: Math.max(0, Date.now() - startedAt),
            upstreamCode: code,
            upstreamDescription: sanitizeUpstreamDetail(description, [indexer.apiKey]),
            ...(decision !== null && !Number.isFinite(decision.limit)
              ? { configured: "unlimited" }
              : {}),
            ...(decision !== null
              ? {
                  quota: {
                    unit: decision.unit,
                    used: decision.used,
                    limit: quotaLimitLabel(decision.limit),
                  },
                }
              : {}),
          });
          return {
            ok: false,
            status: 200,
            errorXml: errorXml(900, quotaExceededDescription(decision?.unit ?? unit, decision)),
          };
        }
        const safeDescription = sanitizeUpstreamDetail(description, [indexer.apiKey]);
        metrics.indexerErrorsTotal.inc(indexer.name, "invalid_response");
        logger.warn("grab failed", {
          indexer: indexer.name,
          reason: "invalid_response",
          status: response.status,
          contentType: response.headers.get("content-type"),
          bodyBytes: 0,
          elapsedMs: Math.max(0, Date.now() - startedAt),
          upstreamCode: code,
          detail: sanitizeUpstreamDetail(
            `Newznab error ${code}: ${safeDescription}`,
            [indexer.apiKey],
            200,
          ),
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
        body: classified.body,
      };
    } catch (error) {
      if (
        error instanceof UpstreamError &&
        error.reason === "http_status" &&
        error.status === 429
      ) {
        const unit = resolveInBandQuotaUnit("HTTP 429");
        const decision = quotas ? await quotas.markExhausted(indexer.name, unit) : null;
        logger.warn("upstream quota exhausted", {
          indexer: indexer.name,
          reason: "quota_exhausted",
          status: 429,
          contentType: error.contentType ?? null,
          elapsedMs: error.durationMs ?? Math.max(0, Date.now() - startedAt),
          upstreamCode: "429",
          upstreamDescription: "HTTP 429 Too Many Requests",
          ...(decision !== null && !Number.isFinite(decision.limit)
            ? { configured: "unlimited" }
            : {}),
          ...(decision !== null
            ? {
                quota: {
                  unit: decision.unit,
                  used: decision.used,
                  limit: quotaLimitLabel(decision.limit),
                },
              }
            : {}),
        });
        return {
          ok: false,
          status: 200,
          errorXml: errorXml(900, quotaExceededDescription(decision?.unit ?? unit, decision)),
        };
      }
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

    const provider = lookupProvider(deps.providers, verified.indexer.name);
    if (verified.kind === "reference") {
      if (provider === undefined) {
        metrics.indexerErrorsTotal.inc(verified.indexer.name, "invalid_response");
        logger.warn("grab failed", {
          indexer: verified.indexer.name,
          reason: "invalid_response",
          detail: "No provider available for download reference",
        });
        return {
          ok: false,
          status: 500,
          errorXml: errorXml(900, "Upstream grab failed"),
        };
      }
      return provider.grab({
        reference: verified.reference,
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      });
    }

    if (provider === undefined) {
      return handleUrlGrab(verified, opts);
    }
    return provider.grab({
      token,
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });
  };

  return {
    signTarget,
    signReference,
    buildEnclosureUrl,
    verifyToken,
    handleGrab,
  };
}
