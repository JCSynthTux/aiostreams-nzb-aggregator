import { EASYNEWS_BASE_URL } from "./config";
import type { AggregatorMetrics, UpstreamErrorReason, UpstreamStatus } from "./metrics";

export const EASYNEWS_SEARCH_PATH = "/2.0/search/solr-search/advanced";
export const EASYNEWS_NZB_PATH = "/2.0/api/dl-nzb";
export const EASYNEWS_SERVICE_ORIGIN = new URL(EASYNEWS_BASE_URL).origin;

export type EasynewsQueryMode = "gps" | "fil";

export interface EasynewsQueryTerms {
  q?: string;
  imdbid?: string;
  tmdbid?: string;
  tvdbid?: string;
  season?: string;
  ep?: string;
  year?: string;
}

export interface EasynewsEpisodeFilter {
  season?: number;
  episode?: number;
}

export type EasynewsFilenameSource = "service" | "derived";

export interface EasynewsSearchRow {
  hash: string;
  subject: string;
  extension: string;
  filename: string;
  /** Whether `filename` was supplied by the service or derived from `subject`. */
  filenameSource: EasynewsFilenameSource;
  sig: string;
  sizeBytes?: number;
  sizeDisplay?: string;
  timestamp?: number;
  pubDate?: string;
  poster?: string;
  groups?: string;
  mid?: string;
}

export interface EasynewsSearchResponse {
  results?: number;
  numPages?: number;
  page?: number;
  perPage?: number;
  returned?: number;
  rawCount: number;
  rows: EasynewsSearchRow[];
  droppedRows: number;
}

export class EasynewsResponseError extends Error {
  readonly code: string;

  constructor(message: string, code = "invalid_response") {
    super(message);
    this.name = "EasynewsResponseError";
    this.code = code;
  }
}

export class EasynewsError extends Error {
  readonly reason: UpstreamErrorReason;
  readonly status?: number;
  readonly contentType?: string;
  readonly durationMs?: number;
  readonly code: string;
  /** True when the request/error metric for this failure was already recorded. */
  readonly recorded: boolean;

  constructor(
    reason: UpstreamErrorReason,
    message: string,
    options: {
      status?: number;
      contentType?: string;
      durationMs?: number;
      code?: string;
      recorded?: boolean;
    } = {},
  ) {
    super(message);
    this.name = "EasynewsError";
    this.reason = reason;
    this.status = options.status;
    this.contentType = options.contentType;
    this.durationMs = options.durationMs;
    this.code = options.code ?? reason;
    this.recorded = options.recorded ?? false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function scalarString(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

function parseNonNegativeCount(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
  }
  if (typeof value === "string" && /^\d+$/u.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
  return undefined;
}

function parseNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  }
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/u.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function parseSizeToBytes(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const value = Number(trimmed);
    return Number.isFinite(value) ? value : undefined;
  }
  const match = /^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|TB)$/iu.exec(trimmed);
  if (!match) {
    return undefined;
  }
  const multipliers: Record<string, number> = {
    B: 1,
    KB: 1024,
    MB: 1024 ** 2,
    GB: 1024 ** 3,
    TB: 1024 ** 4,
  };
  const multiplier = multipliers[match[2].toUpperCase()];
  const numeric = Number(match[1]);
  if (multiplier === undefined || !Number.isFinite(numeric)) {
    return undefined;
  }
  return numeric * multiplier;
}

function acceptText(raw: string): string | undefined {
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function acceptHash(raw: string): string | undefined {
  const trimmed = raw.trim();
  return /^[A-Za-z0-9_-]+$/u.test(trimmed) ? trimmed : undefined;
}

function acceptExtension(raw: string): string | undefined {
  const trimmed = raw.trim();
  return /^\.[A-Za-z0-9][A-Za-z0-9._+-]*$/u.test(trimmed) ? trimmed : undefined;
}

function acceptSignature(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || /\s/u.test(trimmed)) {
    return undefined;
  }
  for (const character of trimmed) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f)) {
      return undefined;
    }
  }
  return trimmed;
}

type FieldLabels = {
  hash: readonly string[];
  extension: readonly string[];
  subject: readonly string[];
  filename: readonly string[];
  size: readonly string[];
  postDate: readonly string[];
  poster: readonly string[];
  groups: readonly string[];
  mid: readonly string[];
};

const FIELD_LABELS: FieldLabels = {
  hash: ["hash", "identifier"],
  extension: ["extension", "ext"],
  subject: ["subject", "release subject"],
  filename: ["filename", "file name"],
  size: ["size"],
  postDate: ["post date", "postdate", "posted", "date"],
  poster: ["poster"],
  groups: ["group", "groups"],
  mid: ["mid", "message-id", "message id"],
};

const DEFAULT_POSITIONS: Record<keyof FieldLabels, string> = {
  hash: "0",
  extension: "2",
  subject: "6",
  filename: "10",
  size: "4",
  postDate: "5",
  poster: "7",
  groups: "9",
  mid: "8",
};

function buildFieldPositions(fields: unknown): Map<string, string> {
  const positions = new Map<string, string>();
  if (!isRecord(fields)) {
    return positions;
  }
  for (const [position, label] of Object.entries(fields)) {
    if (typeof label !== "string") {
      continue;
    }
    const normalized = label.trim().toLowerCase();
    if (normalized.length > 0 && !positions.has(normalized)) {
      positions.set(normalized, position);
    }
  }
  return positions;
}

function resolvePosition(positions: Map<string, string>, field: keyof FieldLabels): string {
  for (const label of FIELD_LABELS[field]) {
    const found = positions.get(label);
    if (found !== undefined) {
      return found;
    }
  }
  return DEFAULT_POSITIONS[field];
}

type ValueAcceptor = (raw: string) => string | undefined;

function readField(
  row: Record<string, unknown>,
  positions: Map<string, string>,
  field: keyof FieldLabels,
  namedKeys: readonly string[],
  accept: ValueAcceptor,
): string | undefined {
  for (const key of namedKeys) {
    const raw = scalarString(row[key]);
    if (raw !== undefined) {
      const accepted = accept(raw);
      if (accepted !== undefined) {
        return accepted;
      }
    }
  }
  const position = resolvePosition(positions, field);
  const raw = scalarString(row[position]);
  if (raw !== undefined) {
    return accept(raw);
  }
  return undefined;
}

function parsePostDateToEpochSeconds(raw: string): number | undefined {
  const match = /^(\d{1,2})-(\d{1,2})-(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})$/u.exec(raw.trim());
  if (match) {
    const [, month, day, year, hour, minute, second] = match;
    const ms = Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      Number(second),
    );
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
  }
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? undefined : Math.floor(parsed / 1000);
}

function deriveFilename(subject: string, extension: string, resolved: string | undefined): string {
  if (resolved !== undefined) {
    return resolved;
  }
  if (extension.length > 0 && subject.toLowerCase().endsWith(extension.toLowerCase())) {
    const stripped = subject.slice(0, -extension.length).trim();
    if (stripped.length > 0) {
      return stripped;
    }
  }
  return subject;
}

function parseRow(value: unknown, positions: Map<string, string>): EasynewsSearchRow | null {
  if (!isRecord(value)) {
    return null;
  }
  const hash = readField(value, positions, "hash", ["hash"], acceptHash);
  if (hash === undefined) {
    return null;
  }
  const extension = readField(value, positions, "extension", ["extension"], acceptExtension);
  if (extension === undefined) {
    return null;
  }
  const subject = readField(value, positions, "subject", ["subject"], acceptText);
  if (subject === undefined) {
    return null;
  }
  const namedSig = scalarString(value.sig);
  const sig = namedSig === undefined ? undefined : acceptSignature(namedSig);
  if (sig === undefined) {
    return null;
  }

  const resolvedFilename = readField(value, positions, "filename", ["fn", "filename"], acceptText);
  const filename = deriveFilename(subject, extension, resolvedFilename);
  const filenameSource: EasynewsFilenameSource =
    resolvedFilename !== undefined ? "service" : "derived";

  const namedSize = parseNonNegativeNumber(value.size) ?? parseNonNegativeNumber(value.rawSize);
  const displayRaw = scalarString(value[resolvePosition(positions, "size")]);
  const sizeDisplay = displayRaw === undefined ? undefined : acceptText(displayRaw);
  const sizeBytes =
    namedSize ?? (sizeDisplay === undefined ? undefined : parseSizeToBytes(sizeDisplay));

  let timestamp = parseNonNegativeNumber(value.timestamp) ?? parseNonNegativeNumber(value.ts);
  if (timestamp === undefined) {
    const dateRaw = scalarString(value[resolvePosition(positions, "postDate")]);
    if (dateRaw !== undefined) {
      timestamp = parsePostDateToEpochSeconds(dateRaw);
    }
  }
  const pubDate =
    timestamp !== undefined && Number.isFinite(timestamp)
      ? new Date(timestamp * 1000).toISOString()
      : undefined;

  const poster = readField(value, positions, "poster", ["poster"], acceptText);
  const groups = readField(value, positions, "groups", ["groups"], acceptText);
  const mid = readField(value, positions, "mid", ["mid"], acceptText);

  return {
    hash,
    subject,
    extension,
    filename,
    filenameSource,
    sig,
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    ...(sizeDisplay !== undefined ? { sizeDisplay } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
    ...(pubDate !== undefined ? { pubDate } : {}),
    ...(poster !== undefined ? { poster } : {}),
    ...(groups !== undefined ? { groups } : {}),
    ...(mid !== undefined ? { mid } : {}),
  };
}

/**
 * Parse an EasyNews search response body. The body is JSON even when the
 * service labels it `text/html; charset=utf-8`, so caller must not branch on
 * the advertised content type. Unusable individual rows are dropped and
 * counted; only a malformed response container throws.
 */
export function parseEasynewsSearchResponse(value: unknown): EasynewsSearchResponse {
  if (!isRecord(value)) {
    throw new EasynewsResponseError("EasyNews search response was not a JSON object", "not_object");
  }
  const data = value.data;
  if (!Array.isArray(data)) {
    throw new EasynewsResponseError(
      "EasyNews search response is missing the data result container",
      "missing_results",
    );
  }
  const positions = buildFieldPositions(value.fields);
  const rows: EasynewsSearchRow[] = [];
  let droppedRows = 0;
  for (const rawRow of data) {
    const parsed = parseRow(rawRow, positions);
    if (parsed === null) {
      droppedRows += 1;
    } else {
      rows.push(parsed);
    }
  }
  const results = parseNonNegativeCount(value.results);
  const numPages = parseNonNegativeCount(value.numPages);
  const page = parseNonNegativeCount(value.page);
  const perPage = parseNonNegativeCount(value.perPage);
  const returned = parseNonNegativeCount(value.returned);
  return {
    ...(results !== undefined ? { results } : {}),
    ...(numPages !== undefined ? { numPages } : {}),
    ...(page !== undefined ? { page } : {}),
    ...(perPage !== undefined ? { perPage } : {}),
    ...(returned !== undefined ? { returned } : {}),
    rawCount: data.length,
    rows,
    droppedRows,
  };
}

export interface EasynewsSearchUrlOptions {
  query: string;
  mode?: EasynewsQueryMode;
  pageSize: number;
  /** 1-based page number. */
  page: number;
  /** Service base URL; defaults to the pinned EasyNews base URL. */
  baseUrl?: string;
}

export function buildEasynewsSearchUrl(options: EasynewsSearchUrlOptions): URL {
  const url = new URL(EASYNEWS_SEARCH_PATH, options.baseUrl ?? EASYNEWS_BASE_URL);
  const params = url.searchParams;
  params.set("fly", "2");
  params.set("sb", "1");
  params.set("st", "adv");
  params.set("safeO", "0");
  params.set("u", "1");
  params.set("gx", "1");
  params.set("fty[]", "VIDEO");
  params.set("s1", "relevance");
  params.set("s1d", "-");
  params.set("s2", "dsize");
  params.set("s2d", "-");
  params.set("s3", "dtime");
  params.set("s3d", "-");
  params.set("pby", String(options.pageSize));
  params.set("pno", String(options.page));
  const mode = options.mode ?? "gps";
  params.set(mode, options.query);
  // Keep the documented array-parameter spelling `fty[]=VIDEO` on the wire.
  url.search = params.toString().replace("fty%5B%5D=VIDEO", "fty[]=VIDEO");
  return url;
}

export interface EasynewsNzbItem {
  hash: string;
  /** Filename without its extension. */
  filename: string;
  /** Extension including its leading dot. */
  extension: string;
  sig: string;
}

export function buildEasynewsNzbUrl(baseUrl?: string): URL {
  return new URL(EASYNEWS_NZB_PATH, baseUrl ?? EASYNEWS_BASE_URL);
}

function base64StandardNoPadding(input: string): string {
  return Buffer.from(input, "utf8").toString("base64").replace(/=+$/u, "");
}

export function buildEasynewsNzbForm(items: readonly EasynewsNzbItem[]): URLSearchParams {
  const form = new URLSearchParams();
  form.append("autoNZB", "1");
  items.forEach((item, index) => {
    const value = `${item.hash}|${base64StandardNoPadding(item.filename)}:${base64StandardNoPadding(item.extension)}`;
    form.append(`${index}&sig=${item.sig}`, value);
  });
  return form;
}

function base64UrlEncode(input: string): string {
  return Buffer.from(input, "utf8").toString("base64url");
}

function base64UrlDecode(input: string): string | undefined {
  if (input.length === 0 || !/^[A-Za-z0-9_-]+$/u.test(input)) {
    return undefined;
  }
  try {
    const decoded = Buffer.from(input, "base64url").toString("utf8");
    return base64UrlEncode(decoded) === input ? decoded : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Self-contained download reference for one EasyNews item. Only URL-safe
 * characters are used so it can be embedded directly in a signed grab token
 * or URL without double-encoding expansion.
 */
export function encodeEasynewsReference(item: EasynewsNzbItem): string {
  return [
    "v1",
    item.hash,
    base64UrlEncode(item.filename),
    base64UrlEncode(item.extension),
    base64UrlEncode(item.sig),
  ].join(".");
}

export function decodeEasynewsReference(reference: string): EasynewsNzbItem | undefined {
  const parts = reference.split(".");
  if (parts.length !== 5 || parts[0] !== "v1") {
    return undefined;
  }
  const hash = acceptHash(parts[1]);
  const filename = base64UrlDecode(parts[2]);
  const extension = base64UrlDecode(parts[3]);
  const sig = base64UrlDecode(parts[4]);
  if (
    hash === undefined ||
    filename === undefined ||
    extension === undefined ||
    sig === undefined
  ) {
    return undefined;
  }
  if (acceptExtension(extension) !== extension || acceptSignature(sig) !== sig) {
    return undefined;
  }
  return { hash, filename, extension, sig };
}

export function buildEasynewsReferenceUrl(item: EasynewsNzbItem): URL {
  const url = new URL(EASYNEWS_NZB_PATH, EASYNEWS_BASE_URL);
  url.searchParams.set("ref", encodeEasynewsReference(item));
  return url;
}

export function parseEasynewsEpisodeFilter(terms: EasynewsQueryTerms): EasynewsEpisodeFilter {
  const parse = (raw: string | undefined): number | undefined => {
    const trimmed = raw?.trim();
    if (trimmed === undefined || trimmed.length === 0 || !/^\d+$/u.test(trimmed)) {
      return undefined;
    }
    const value = Number(trimmed);
    return Number.isSafeInteger(value) ? value : undefined;
  };
  const season = parse(terms.season);
  const episode = parse(terms.ep);
  return {
    ...(season !== undefined ? { season } : {}),
    ...(episode !== undefined ? { episode } : {}),
  };
}

function padEpisode(value: number): string {
  return String(value).padStart(2, "0");
}

function episodeQueryForms(season: number | undefined, episode: number | undefined): string[] {
  const forms: string[] = [];
  if (season !== undefined && episode !== undefined) {
    const e = padEpisode(episode);
    forms.push(`S${padEpisode(season)}E${e}`, `${season}x${e}`, e);
    if (String(episode) !== e) {
      forms.push(String(episode));
    }
  } else if (episode !== undefined) {
    const e = padEpisode(episode);
    forms.push(`E${e}`, e);
    if (String(episode) !== e) {
      forms.push(String(episode));
    }
  } else if (season !== undefined) {
    forms.push(`S${padEpisode(season)}`);
  }
  return forms;
}

/**
 * Build the EasyNews query text: the release/name terms plus, for a
 * season/episode search, the `SxxEyy`, compact `SxEE` and absolute episode
 * forms in one query expression.
 */
export function buildEasynewsQuery(terms: EasynewsQueryTerms): string {
  const parts: string[] = [];
  const q = terms.q?.trim();
  if (q !== undefined && q.length > 0) {
    parts.push(q);
  }
  if (parts.length === 0) {
    const identifier = terms.imdbid?.trim() || terms.tmdbid?.trim() || terms.tvdbid?.trim();
    if (identifier !== undefined && identifier.length > 0) {
      parts.push(identifier);
    }
  }
  const year = terms.year?.trim();
  if (year !== undefined && year.length > 0 && !parts.some((part) => part.includes(year))) {
    parts.push(year);
  }
  const { season, episode } = parseEasynewsEpisodeFilter(terms);
  const forms = episodeQueryForms(season, episode);
  if (forms.length > 0) {
    const expression = `(${forms.join(" OR ")})`;
    return parts.length > 0 ? `${parts.join(" ")} ${expression}` : expression;
  }
  return parts.join(" ");
}

function matchExplicitEpisode(
  title: string,
  filter: EasynewsEpisodeFilter,
): { matched: boolean; found: boolean } {
  const pairs: Array<{ season: number; episode: number }> = [];
  const sxePattern = /(?:^|[^A-Za-z0-9])s(\d{1,2})[\s._-]*e(\d{1,4})(?=$|[^0-9])/giu;
  for (const match of title.matchAll(sxePattern)) {
    pairs.push({ season: Number(match[1]), episode: Number(match[2]) });
  }
  const compactPattern = /(?:^|[^A-Za-z0-9])(\d{1,2})x(\d{1,4})(?=$|[^0-9])/giu;
  for (const match of title.matchAll(compactPattern)) {
    pairs.push({ season: Number(match[1]), episode: Number(match[2]) });
  }
  if (pairs.length === 0) {
    return { matched: false, found: false };
  }
  const matched = pairs.some(
    (pair) =>
      (filter.season === undefined || pair.season === filter.season) &&
      (filter.episode === undefined || pair.episode === filter.episode),
  );
  return { matched, found: true };
}

function absoluteEpisodeNumbers(title: string): number[] {
  const numbers: number[] = [];
  const prefixed = /(?:^|[^A-Za-z0-9])(?:e|ep|episode)[\s._-]*0*(\d{1,4})(?=$|[^0-9])/giu;
  for (const match of title.matchAll(prefixed)) {
    numbers.push(Number(match[1]));
  }
  const dashed = /(?:^|[^A-Za-z0-9])-\s*[._]?\s*0*(\d{1,4})(?=$|\s|\(|\[|\.)/gu;
  for (const match of title.matchAll(dashed)) {
    numbers.push(Number(match[1]));
  }
  const delimited =
    /(?:^|\s)0*(\d{1,4})(?=$|\s*\[|\s*\(|\s*\.|\s+(?:v\d|1080|720|2160|480p?|web|bluray|hdtv|x264|x265|hevc|avc|aac|ddp|dts|remux)\b)/giu;
  for (const match of title.matchAll(delimited)) {
    numbers.push(Number(match[1]));
  }
  return numbers;
}

/**
 * The title for a parsed row: the posting's own filename with its extension,
 * the release's actual file name, or the release subject when the row carried
 * no filename of its own.
 */
export function easynewsItemTitle(row: EasynewsSearchRow): string {
  if (row.filenameSource === "derived") {
    return row.subject;
  }
  if (row.filename.toLowerCase().endsWith(row.extension.toLowerCase())) {
    return row.filename;
  }
  return `${row.filename}${row.extension}`;
}

export function titleMatchesEpisode(title: string, filter: EasynewsEpisodeFilter): boolean {
  if (filter.season === undefined && filter.episode === undefined) {
    return true;
  }
  const explicit = matchExplicitEpisode(title, filter);
  if (explicit.found) {
    return explicit.matched;
  }
  if (filter.episode === undefined) {
    const seasonPattern = /(?:^|[^A-Za-z0-9])s(\d{1,2})(?=$|[^0-9])/giu;
    for (const match of title.matchAll(seasonPattern)) {
      if (Number(match[1]) === filter.season) {
        return true;
      }
    }
    return false;
  }
  // Absolute episode numbering carries no season token; it can only be
  // matched against a season-less or season-one search.
  if (filter.season !== undefined && filter.season !== 1) {
    return false;
  }
  return absoluteEpisodeNumbers(title).includes(filter.episode);
}

export type EasynewsFetch = (url: URL, init: RequestInit & { proxy?: string }) => Promise<Response>;

export interface EasynewsObserver {
  metrics: AggregatorMetrics;
  indexer: string;
  now?: () => number;
}

export interface EasynewsClientDeps {
  username: string;
  password: string;
  fetch?: EasynewsFetch;
  observer?: EasynewsObserver;
  userAgent?: string;
  /** Service base URL; defaults to the pinned EasyNews base URL. */
  baseUrl?: string;
  /** Effective upstream proxy URL; absent for a direct connection. */
  proxyUrl?: string;
  /** Hosts the provider's protocol is known to contact; defaults to `baseUrl`. */
  allowedOrigins?: readonly string[];
}

export interface EasynewsSearchRequest extends EasynewsSearchUrlOptions {
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface EasynewsNzbRequest {
  items: readonly EasynewsNzbItem[];
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface EasynewsClient {
  search(request: EasynewsSearchRequest): Promise<EasynewsSearchResponse>;
  fetchNzb(request: EasynewsNzbRequest): Promise<Uint8Array>;
}

export function isEasynewsServiceUrl(
  url: URL,
  allowedOrigins: readonly string[] = [EASYNEWS_SERVICE_ORIGIN],
): boolean {
  return allowedOrigins.some((origin) => url.origin === origin);
}

interface RawResponse {
  status: number;
  contentType?: string;
  bytes: Uint8Array;
}

export function createEasynewsClient(deps: EasynewsClientDeps): EasynewsClient {
  const fetchImpl: EasynewsFetch = deps.fetch ?? ((url, init) => fetch(url, init));
  const baseUrl = deps.baseUrl ?? EASYNEWS_BASE_URL;
  const allowedOrigins = deps.allowedOrigins ?? [new URL(baseUrl).origin];
  const authorization = `Basic ${Buffer.from(`${deps.username}:${deps.password}`, "utf8").toString("base64")}`;
  const observer = deps.observer;
  const nowMs = (): number => observer?.now?.() ?? Date.now();

  const recordError = (reason: UpstreamErrorReason): void => {
    if (observer !== undefined) {
      observer.metrics.indexerErrorsTotal.inc(observer.indexer, reason);
    }
  };

  const rawRequest = async (
    url: URL,
    init: RequestInit,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<RawResponse> => {
    if (!isEasynewsServiceUrl(url, allowedOrigins)) {
      throw new EasynewsError("invalid_response", "Refused to contact a non-EasyNews host", {
        code: "untrusted_host",
      });
    }
    const startedAt = nowMs();
    if (observer !== undefined) {
      observer.metrics.activeUpstreamRequests.inc(observer.indexer);
    }
    let finished = false;
    const finish = (
      status: UpstreamStatus,
      errorReason?: UpstreamErrorReason,
      skipError = false,
    ): void => {
      if (finished) {
        return;
      }
      finished = true;
      if (observer === undefined) {
        return;
      }
      const elapsedSeconds = Math.max(0, (nowMs() - startedAt) / 1000);
      observer.metrics.activeUpstreamRequests.dec(observer.indexer);
      observer.metrics.indexerRequestDurationSeconds.observe(observer.indexer, elapsedSeconds);
      observer.metrics.indexerRequestsTotal.inc(observer.indexer, status);
      if (errorReason !== undefined && !skipError) {
        observer.metrics.indexerErrorsTotal.inc(observer.indexer, errorReason);
      }
    };

    const controller = new AbortController();
    let timedOut = false;
    let callerAborted = false;
    const onCallerAbort = (): void => {
      callerAborted = true;
      controller.abort();
    };
    if (signal !== undefined) {
      if (signal.aborted) {
        onCallerAbort();
      } else {
        signal.addEventListener("abort", onCallerAbort, { once: true });
      }
    }
    const timer = setTimeout(
      () => {
        timedOut = true;
        controller.abort();
      },
      Math.max(1, timeoutMs),
    );
    try {
      const requestInit: RequestInit & { proxy?: string } = {
        ...init,
        redirect: "manual",
        signal: controller.signal,
      };
      if (deps.proxyUrl !== undefined) {
        requestInit.proxy = deps.proxyUrl;
      }
      let response: Response;
      try {
        response = await fetchImpl(url, requestInit);
      } catch {
        const durationMs = Math.max(0, nowMs() - startedAt);
        if (timedOut) {
          finish("timeout", "timeout");
          throw new EasynewsError("timeout", "EasyNews request timed out", {
            durationMs,
            recorded: true,
          });
        }
        if (callerAborted) {
          finish("error", "network", true);
          throw new EasynewsError("network", "EasyNews request aborted", {
            durationMs,
            recorded: true,
          });
        }
        finish("error", "network");
        throw new EasynewsError("network", "EasyNews request failed", {
          durationMs,
          recorded: true,
        });
      }
      const contentType = response.headers.get("content-type") ?? undefined;
      if (!response.ok) {
        try {
          await response.body?.cancel();
        } catch {
          // Ignore cancel errors on an already-closed body.
        }
        const durationMs = Math.max(0, nowMs() - startedAt);
        finish("error", "http_status");
        throw new EasynewsError("http_status", `EasyNews returned HTTP ${response.status}`, {
          status: response.status,
          ...(contentType !== undefined ? { contentType } : {}),
          durationMs,
          recorded: true,
        });
      }
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await response.arrayBuffer());
      } catch {
        const durationMs = Math.max(0, nowMs() - startedAt);
        if (timedOut) {
          finish("timeout", "timeout");
          throw new EasynewsError("timeout", "EasyNews response body timed out", {
            durationMs,
            recorded: true,
          });
        }
        if (callerAborted) {
          finish("error", "network", true);
          throw new EasynewsError("network", "EasyNews request aborted", {
            durationMs,
            recorded: true,
          });
        }
        finish("error", "network");
        throw new EasynewsError("network", "EasyNews response body failed", {
          durationMs,
          recorded: true,
        });
      }
      finish("success");
      return {
        status: response.status,
        ...(contentType !== undefined ? { contentType } : {}),
        bytes,
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onCallerAbort);
    }
  };

  const search = async (request: EasynewsSearchRequest): Promise<EasynewsSearchResponse> => {
    const url = buildEasynewsSearchUrl({
      query: request.query,
      ...(request.mode !== undefined ? { mode: request.mode } : {}),
      pageSize: request.pageSize,
      page: request.page,
      baseUrl,
    });
    const headers: Record<string, string> = {
      Authorization: authorization,
      Accept: "application/json, text/plain, */*",
    };
    if (deps.userAgent !== undefined && deps.userAgent.length > 0) {
      headers["User-Agent"] = deps.userAgent;
    }
    const raw = await rawRequest(
      url,
      { method: "GET", headers },
      request.timeoutMs,
      request.signal,
    );
    const text = new TextDecoder().decode(raw.bytes);
    if (text.trim().length === 0) {
      recordError("quota_exhausted");
      throw new EasynewsError("quota_exhausted", "EasyNews search response was empty", {
        status: raw.status,
        ...(raw.contentType !== undefined ? { contentType: raw.contentType } : {}),
        code: "allowance_exhausted",
        recorded: true,
      });
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(text);
    } catch {
      recordError("invalid_response");
      throw new EasynewsError("invalid_response", "EasyNews search response was not valid JSON", {
        status: raw.status,
        ...(raw.contentType !== undefined ? { contentType: raw.contentType } : {}),
        code: "invalid_json",
        recorded: true,
      });
    }
    try {
      return parseEasynewsSearchResponse(parsedJson);
    } catch (error) {
      recordError("invalid_response");
      const message = error instanceof Error ? error.message : "Invalid EasyNews search response";
      throw new EasynewsError("invalid_response", message, {
        status: raw.status,
        ...(raw.contentType !== undefined ? { contentType: raw.contentType } : {}),
        code: error instanceof EasynewsResponseError ? error.code : "parse_error",
        recorded: true,
      });
    }
  };

  const fetchNzb = async (request: EasynewsNzbRequest): Promise<Uint8Array> => {
    const url = buildEasynewsNzbUrl(baseUrl);
    const form = buildEasynewsNzbForm(request.items);
    const headers: Record<string, string> = {
      Authorization: authorization,
      Accept: "text/nzb, application/xml, */*",
      "Content-Type": "application/x-www-form-urlencoded",
    };
    if (deps.userAgent !== undefined && deps.userAgent.length > 0) {
      headers["User-Agent"] = deps.userAgent;
    }
    const raw = await rawRequest(
      url,
      { method: "POST", headers, body: form.toString() },
      request.timeoutMs,
      request.signal,
    );
    if (raw.bytes.byteLength === 0) {
      recordError("invalid_response");
      throw new EasynewsError("invalid_response", "EasyNews NZB response was empty", {
        status: raw.status,
        ...(raw.contentType !== undefined ? { contentType: raw.contentType } : {}),
        code: "empty_nzb",
        recorded: true,
      });
    }
    const text = new TextDecoder("latin1").decode(raw.bytes);
    if (!/<nzb(?:\s|>)/iu.test(text) || !/<segment(?:\s|>)/iu.test(text)) {
      recordError("invalid_response");
      throw new EasynewsError("invalid_response", "EasyNews NZB response was malformed", {
        status: raw.status,
        ...(raw.contentType !== undefined ? { contentType: raw.contentType } : {}),
        code: "invalid_nzb",
        recorded: true,
      });
    }
    return raw.bytes;
  };

  return { search, fetchNzb };
}
