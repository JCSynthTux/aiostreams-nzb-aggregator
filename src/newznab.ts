import { XMLParser, XMLValidator } from "fast-xml-parser";
import type { LanguageInferenceMinConfidence, ResolvedIndexer } from "./config";
import { inferLanguages, resolveMediaKind, type SearchKind } from "./language";
import { normaliseTitle } from "./title-normalise";
import { isTrustedUpstreamUrl } from "./upstream-client";

export const NEWZNAB_NAMESPACE = "http://www.newznab.com/DTD/2010/feeds/attributes/";

export interface InvalidResponseOptions {
  code?: string;
  description?: string;
  bodyBytes?: number;
  /** True when the response was a Newznab `<error>` document. */
  newznabError?: boolean;
}

export class InvalidResponseError extends Error {
  readonly code: string;
  readonly description: string;
  readonly bodyBytes?: number;
  readonly newznabError: boolean;

  constructor(message = "Malformed upstream XML response", options: InvalidResponseOptions = {}) {
    super(message);
    this.name = "InvalidResponseError";
    this.code = options.code ?? "parse_error";
    this.description = options.description ?? message;
    this.bodyBytes = options.bodyBytes;
    this.newznabError = options.newznabError ?? false;
  }
}

export interface ParsedAttr {
  name: string;
  value: string;
}

export interface ParsedEnclosure {
  url?: string;
  type?: string;
  length?: string;
}

export interface ParsedItem {
  title: string;
  guid?: string;
  link?: string;
  comments?: string;
  pubDate?: string;
  size?: string;
  enclosure?: ParsedEnclosure;
  attrs: ParsedAttr[];
}

export interface MappedItem {
  title: string;
  guid: string;
  comments?: string;
  pubDate?: string;
  size?: string;
  enclosureUrl: string;
  enclosureType: string;
  enclosureLength?: string;
  attrs: ParsedAttr[];
  sourceIndexerName: string;
  indexerPriority: number;
  upstreamGuid: string;
  upstreamUrl: string;
  sizeBytes?: number;
}

export interface GrabUrlBuilderInput {
  indexer: ResolvedIndexer;
  url: string;
}

export type GrabUrlBuilder = (input: GrabUrlBuilderInput) => string | null | undefined;

export interface ReferenceGrabUrlBuilderInput {
  indexer: ResolvedIndexer;
  reference: string;
}

export type ReferenceGrabUrlBuilder = (
  input: ReferenceGrabUrlBuilderInput,
) => string | null | undefined;

export interface LanguageInferenceMapOptions {
  enabled: boolean;
  minConfidence: LanguageInferenceMinConfidence;
  kind: SearchKind;
}

export interface TitleNormalisationMapOptions {
  enabled: boolean;
  kind: SearchKind;
}

export interface MapItemOptions {
  indexer: ResolvedIndexer;
  grabUrlBuilder?: GrabUrlBuilder;
  /** Builder used when the item carries a provider-owned download reference. */
  referenceGrabUrlBuilder?: ReferenceGrabUrlBuilder;
  /**
   * Provider-owned download reference. When present the item is not subject to
   * upstream enclosure URL validation or the enclosure origin check.
   */
  downloadReference?: string;
  languageInference?: LanguageInferenceMapOptions;
  titleNormalisation?: TitleNormalisationMapOptions;
}

export interface CapsXmlOptions {
  name: string;
  maxResults: number;
  defaultLimit: number;
  defaultCats: string;
}

export interface RssXmlOptions {
  title: string;
  link: string;
  items: MappedItem[];
  offset: number;
  total: number;
}

export function stripIllegalXmlChars(input: string): string {
  const source = typeof input === "string" ? input : input == null ? "" : String(input);
  let output = "";
  for (const character of source) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined) {
      continue;
    }
    const allowed =
      codePoint === 0x9 ||
      codePoint === 0xa ||
      codePoint === 0xd ||
      (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
      (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
      (codePoint >= 0x10000 && codePoint <= 0x10ffff);
    if (allowed) {
      output += character;
    }
  }
  return output;
}

export function xmlEscape(input: string): string {
  const clean = stripIllegalXmlChars(input);
  return clean
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function errorXml(code: number | string, description: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<error code="${xmlEscape(String(code))}" description="${xmlEscape(description)}"/>\n`;
}

/**
 * Standard Newznab/NNTMUX movie and TV category tree. Some indexers swap
 * individual ids (for example Miatrix swaps 2050/2060); the aggregator
 * advertises the standard meanings so clients can route by them.
 */
export const NEWZNAB_CATEGORY_NAMES: Readonly<Record<string, string>> = {
  "2000": "Movies",
  "2010": "Movies/Foreign",
  "2020": "Movies/Other",
  "2030": "Movies/SD",
  "2040": "Movies/HD",
  "2045": "Movies/UHD",
  "2050": "Movies/BluRay",
  "2060": "Movies/3D",
  "2070": "Movies/DVD",
  "2080": "Movies/WEB-DL",
  "2090": "Movies/x265",
  "5000": "TV",
  "5010": "TV/WEB-DL",
  "5020": "TV/Foreign",
  "5030": "TV/SD",
  "5040": "TV/HD",
  "5045": "TV/UHD",
  "5050": "TV/Other",
  "5060": "TV/Sport",
  "5070": "TV/Anime",
  "5080": "TV/Documentary",
  "5090": "TV/x265",
};

export function capsXml(options: CapsXmlOptions): string {
  const codes = options.defaultCats
    .split(",")
    .map((code) => code.trim())
    .filter((code) => code.length > 0);

  const movieSubcats = codes.filter((code) => code.startsWith("2") && code !== "2000");
  const tvSubcats = codes.filter((code) => code.startsWith("5") && code !== "5000");

  const categoryLines: string[] = [];
  const renderCategory = (id: string, name: string, subcats: string[]): void => {
    if (subcats.length === 0) {
      categoryLines.push(`    <category id="${xmlEscape(id)}" name="${xmlEscape(name)}"/>`);
      return;
    }
    categoryLines.push(`    <category id="${xmlEscape(id)}" name="${xmlEscape(name)}">`);
    for (const subcat of subcats) {
      const subName = NEWZNAB_CATEGORY_NAMES[subcat] ?? subcat;
      categoryLines.push(`      <subcat id="${xmlEscape(subcat)}" name="${xmlEscape(subName)}"/>`);
    }
    categoryLines.push("    </category>");
  };

  if (codes.includes("2000") || movieSubcats.length > 0) {
    renderCategory("2000", NEWZNAB_CATEGORY_NAMES["2000"], movieSubcats);
  }
  if (codes.includes("5000") || tvSubcats.length > 0) {
    renderCategory("5000", NEWZNAB_CATEGORY_NAMES["5000"], tvSubcats);
  }
  for (const code of codes) {
    if (code.startsWith("2") || code.startsWith("5")) {
      continue;
    }
    categoryLines.push(
      `    <category id="${xmlEscape(code)}" name="${xmlEscape(NEWZNAB_CATEGORY_NAMES[code] ?? code)}"/>`,
    );
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<caps>",
    `  <server title="${xmlEscape(options.name)}" strapline="${xmlEscape(options.name)}" email="" url="" version="1.0"/>`,
    `  <limits max="${xmlEscape(String(options.maxResults))}" default="${xmlEscape(String(options.defaultLimit))}"/>`,
    "  <searching>",
    '    <search available="yes" supportedParams="q,year,cat"/>',
    '    <movie-search available="yes" supportedParams="q,imdbid,tmdbid,year,cat"/>',
    '    <tv-search available="yes" supportedParams="q,imdbid,tvdbid,tmdbid,season,ep,year,cat"/>',
    '    <audio-search available="no" supportedParams="q"/>',
    '    <book-search available="no" supportedParams="q"/>',
    "  </searching>",
    "  <categories>",
    ...categoryLines,
    "  </categories>",
    "</caps>",
    "",
  ].join("\n");
}

export function isAbsoluteHttpUrl(value: string): boolean {
  if (!/^https?:\/\//i.test(value)) {
    return false;
  }
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname !== "";
  } catch {
    return false;
  }
}

export function rssXml(options: RssXmlOptions): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<rss version="2.0" xmlns:newznab="${NEWZNAB_NAMESPACE}">`,
    "  <channel>",
    `    <title>${xmlEscape(options.title)}</title>`,
    `    <link>${xmlEscape(options.link)}</link>`,
    `    <description>${xmlEscape(options.title)}</description>`,
  ];

  for (const item of options.items) {
    lines.push("    <item>");
    lines.push(`      <title>${xmlEscape(item.title)}</title>`);
    lines.push(`      <link>${xmlEscape(item.enclosureUrl)}</link>`);
    const permaLink = isAbsoluteHttpUrl(item.guid);
    lines.push(
      `      <guid isPermaLink="${permaLink ? "true" : "false"}">${xmlEscape(item.guid)}</guid>`,
    );
    if (item.comments !== undefined) {
      lines.push(`      <comments>${xmlEscape(item.comments)}</comments>`);
    }
    if (item.pubDate !== undefined) {
      lines.push(`      <pubDate>${xmlEscape(item.pubDate)}</pubDate>`);
    }
    if (item.size !== undefined) {
      lines.push(`      <size>${xmlEscape(item.size)}</size>`);
    }

    const enclosureType = item.enclosureType.toLowerCase().includes("nzb")
      ? item.enclosureType
      : "application/x-nzb";
    const enclosureAttributes = [`url="${xmlEscape(item.enclosureUrl)}"`];
    if (item.enclosureLength !== undefined) {
      enclosureAttributes.push(`length="${xmlEscape(item.enclosureLength)}"`);
    }
    enclosureAttributes.push(`type="${xmlEscape(enclosureType)}"`);
    lines.push(`      <enclosure ${enclosureAttributes.join(" ")}/>`);

    for (const attr of item.attrs) {
      lines.push(
        `      <newznab:attr name="${xmlEscape(attr.name)}" value="${xmlEscape(attr.value)}"/>`,
      );
    }
    lines.push("    </item>");
  }

  lines.push(
    `    <newznab:response offset="${xmlEscape(String(options.offset))}" total="${xmlEscape(String(options.total))}"/>`,
  );
  lines.push("  </channel>");
  lines.push("</rss>");
  lines.push("");
  return lines.join("\n");
}

// fast-xml-parser expects a predicate; this emulates the spec's
// `isArray: ["item"]` configuration by forcing only `<item>` elements to arrays.
const FORCE_ARRAY_TAGS = ["item"] as const;

const upstreamParser = new XMLParser({
  processEntities: true,
  htmlEntities: false,
  parseTagValue: false,
  ignoreAttributes: false,
  isArray: (tagName: string) => (FORCE_ARRAY_TAGS as readonly string[]).includes(tagName),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const text = textOf(entry);
      if (text !== undefined) {
        return text;
      }
    }
    return undefined;
  }
  if (isRecord(value)) {
    if ("#text" in value) {
      return textOf(value["#text"]);
    }
    if ("__cdata" in value) {
      return textOf(value.__cdata);
    }
  }
  return undefined;
}

function attrOfRecord(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const raw = value[key];
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw === "string") {
    return raw;
  }
  if (typeof raw === "number" || typeof raw === "boolean") {
    return String(raw);
  }
  return textOf(raw);
}

function parseEnclosure(value: unknown): ParsedEnclosure | undefined {
  let enclosure = value;
  if (Array.isArray(enclosure)) {
    enclosure = enclosure[0];
  }
  if (!isRecord(enclosure)) {
    return undefined;
  }
  const url = attrOfRecord(enclosure, "@_url");
  const type = attrOfRecord(enclosure, "@_type");
  const length = attrOfRecord(enclosure, "@_length");
  if (url === undefined && type === undefined && length === undefined) {
    return undefined;
  }
  return { url, type, length };
}

function findItemAttrs(rawItem: Record<string, unknown>): unknown {
  if (rawItem["newznab:attr"] !== undefined) {
    return rawItem["newznab:attr"];
  }
  if (rawItem.attr !== undefined) {
    return rawItem.attr;
  }
  for (const [key, value] of Object.entries(rawItem)) {
    if (key.endsWith(":attr")) {
      return value;
    }
  }
  return undefined;
}

function parseAttrs(value: unknown): ParsedAttr[] {
  const entries = Array.isArray(value) ? value : value === undefined ? [] : [value];
  const attrs: ParsedAttr[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) {
      continue;
    }
    const name = attrOfRecord(entry, "@_name");
    if (name === undefined || name.length === 0) {
      continue;
    }
    const attrValue = attrOfRecord(entry, "@_value") ?? "";
    attrs.push({ name, value: attrValue });
  }
  return attrs;
}

export interface ParsedUpstreamRss {
  items: ParsedItem[];
  /** Upstream `<newznab:response total>` when present and a non-negative integer. */
  total?: number;
  /** Upstream `<newznab:response offset>` when present and a non-negative integer. */
  offset?: number;
}

function parseNonNegativeIntegerAttr(value: unknown, key: string): number | undefined {
  const raw = attrOfRecord(value, key);
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) {
    return undefined;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function findResponseElement(channel: Record<string, unknown>): unknown {
  if (channel["newznab:response"] !== undefined) {
    return channel["newznab:response"];
  }
  if (channel.response !== undefined) {
    return channel.response;
  }
  for (const [key, value] of Object.entries(channel)) {
    if (key.endsWith(":response")) {
      return value;
    }
  }
  return undefined;
}

const QUOTA_DESCRIPTION_PATTERN =
  /(?:request|api|daily|download|nzb|query|rate)\s+limit(?:\s+(?:reached|exceeded))?|\blimit\s+(?:reached|exceeded)\b|\bquota\s+(?:exceeded|exhausted)\b/iu;

export function isQuotaLimitDescription(description: string): boolean {
  return QUOTA_DESCRIPTION_PATTERN.test(description);
}

export function isQuotaExhaustedNewznabError(code: string, description: string): boolean {
  if (code.trim() === "429") {
    return true;
  }
  return isQuotaLimitDescription(description);
}

export function parseNewznabErrorXml(
  xmlText: string,
): { code: string; description: string } | undefined {
  const normalized = xmlText.replace(/^\uFEFF?[\s\uFEFF]*/u, "");
  const stripped = normalized.replace(/^<\?xml[^>]*\?>\s*/u, "");
  if (!stripped.startsWith("<error")) {
    return undefined;
  }
  if (XMLValidator.validate(stripped) !== true) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = upstreamParser.parse(stripped);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !isRecord(parsed.error)) {
    return undefined;
  }
  const code = attrOfRecord(parsed.error, "@_code") ?? "unknown";
  const description =
    attrOfRecord(parsed.error, "@_description") ?? "Upstream returned a Newznab error";
  return { code, description };
}

export function parseUpstreamRssWithMeta(xmlText: string): ParsedUpstreamRss {
  if (typeof xmlText !== "string" || xmlText.trim().length === 0) {
    throw new InvalidResponseError("Empty upstream XML response", { code: "empty_response" });
  }

  // Tolerate a UTF-8 BOM and whitespace before the XML declaration (common
  // when PHP emits a stray newline before `<?xml`). The XML declaration is
  // only valid at the very start of the document.
  const normalized = xmlText.replace(/^\uFEFF?[\s\uFEFF]*/u, "");
  if (normalized.length === 0) {
    throw new InvalidResponseError("Empty upstream XML response", { code: "empty_response" });
  }

  const validation = XMLValidator.validate(normalized);
  if (validation !== true) {
    throw new InvalidResponseError("Upstream XML is malformed", { code: "invalid_xml" });
  }

  let parsed: unknown;
  try {
    parsed = upstreamParser.parse(normalized);
  } catch {
    throw new InvalidResponseError("Upstream XML is malformed", { code: "invalid_xml" });
  }

  if (isRecord(parsed) && isRecord(parsed.error)) {
    const code = attrOfRecord(parsed.error, "@_code") ?? "unknown";
    const description =
      attrOfRecord(parsed.error, "@_description") ?? "Upstream returned a Newznab error";
    throw new InvalidResponseError(`Upstream returned Newznab error ${code}: ${description}`, {
      code,
      description,
      newznabError: true,
    });
  }

  if (!isRecord(parsed) || !isRecord(parsed.rss)) {
    throw new InvalidResponseError("Upstream XML is not an RSS document", { code: "not_rss" });
  }
  const rss = parsed.rss;
  if (!("channel" in rss)) {
    throw new InvalidResponseError("Upstream RSS document has no channel", {
      code: "missing_channel",
    });
  }
  const channel = rss.channel;
  if (channel === "" || channel === null || channel === undefined) {
    return { items: [] };
  }
  if (!isRecord(channel)) {
    throw new InvalidResponseError("Upstream RSS channel is malformed", {
      code: "malformed_channel",
    });
  }

  const rawItems = channel.item;
  const itemList = Array.isArray(rawItems) ? rawItems : rawItems === undefined ? [] : [rawItems];

  const items: ParsedItem[] = [];
  for (const rawItem of itemList) {
    if (!isRecord(rawItem)) {
      throw new InvalidResponseError("Upstream RSS item is malformed", { code: "malformed_item" });
    }
    const item: ParsedItem = {
      title: textOf(rawItem.title) ?? "",
      guid: textOf(rawItem.guid),
      link: textOf(rawItem.link),
      comments: textOf(rawItem.comments),
      pubDate: textOf(rawItem.pubDate),
      size: textOf(rawItem.size),
      enclosure: parseEnclosure(rawItem.enclosure),
      attrs: parseAttrs(findItemAttrs(rawItem)),
    };
    items.push(item);
  }

  let response = findResponseElement(channel);
  if (Array.isArray(response)) {
    response = response[0];
  }
  const result: ParsedUpstreamRss = { items };
  if (isRecord(response)) {
    const total = parseNonNegativeIntegerAttr(response, "@_total");
    const offset = parseNonNegativeIntegerAttr(response, "@_offset");
    if (total !== undefined) {
      result.total = total;
    }
    if (offset !== undefined) {
      result.offset = offset;
    }
  }
  return result;
}

export function parseUpstreamRss(xmlText: string): ParsedItem[] {
  return parseUpstreamRssWithMeta(xmlText).items;
}

function parseSizeBytes(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const numeric = Number(trimmed);
    return Number.isFinite(numeric) ? numeric : undefined;
  }
  const match = /^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|TB)$/iu.exec(trimmed);
  if (!match) {
    return undefined;
  }
  const unit = match[2].toUpperCase();
  const multipliers: Record<string, number> = {
    B: 1,
    KB: 1024,
    MB: 1024 ** 2,
    GB: 1024 ** 3,
    TB: 1024 ** 4,
  };
  const multiplier = multipliers[unit];
  const numeric = Number(match[1]);
  if (multiplier === undefined || !Number.isFinite(numeric)) {
    return undefined;
  }
  return numeric * multiplier;
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return value.trim().length > 0 ? value : undefined;
}

export type MapItemDropReason =
  | "missing_enclosure"
  | "malformed_enclosure"
  | "scheme"
  | "host"
  | "reference"
  | "signing"
  | "url_too_long";

export interface MapItemOutcome {
  item: MappedItem | null;
  dropReason?: MapItemDropReason;
  enclosureHost?: string;
}

/**
 * Append inferred `language`/`subs` and provenance attributes when inference
 * is enabled and the upstream item has no `language` attribute. Returns the
 * original array untouched (no copy) when inference is disabled, upstream
 * already supplied `language`, or inference abstains / misses `minConfidence`.
 */
export function withInferredLanguageAttrs(
  attrs: ParsedAttr[],
  title: string,
  options: LanguageInferenceMapOptions,
): ParsedAttr[] {
  if (!options.enabled) {
    return attrs;
  }
  if (attrs.some((attr) => attr.name.toLowerCase() === "language")) {
    return attrs;
  }
  const inferred = inferLanguages(title, resolveMediaKind(options.kind, title));
  if (inferred.confidence === "none") {
    return attrs;
  }
  if (options.minConfidence === "high" && inferred.confidence !== "high") {
    return attrs;
  }
  if (inferred.audio.length === 0 && inferred.subs.length === 0) {
    return attrs;
  }
  const next = [...attrs];
  if (inferred.audio.length > 0) {
    next.push({ name: "language", value: inferred.audio.join(",") });
  }
  if (inferred.subs.length > 0) {
    next.push({ name: "subs", value: inferred.subs.join(",") });
  }
  next.push({ name: "aggregatorLanguageSource", value: inferred.source });
  next.push({ name: "aggregatorLanguageConfidence", value: inferred.confidence });
  next.push({ name: "aggregatorLanguageMatched", value: inferred.matched.join("|") });
  return next;
}

export function mapItemWithOutcome(parsed: ParsedItem, options: MapItemOptions): MapItemOutcome {
  const { indexer, grabUrlBuilder, referenceGrabUrlBuilder, downloadReference } = options;
  let cleanedUrl: string;
  let signedUrl: string | null | undefined;
  if (downloadReference !== undefined) {
    if (downloadReference.trim().length === 0) {
      return { item: null, dropReason: "reference" };
    }
    if (referenceGrabUrlBuilder === undefined) {
      return { item: null, dropReason: "signing" };
    }
    try {
      signedUrl = referenceGrabUrlBuilder({ indexer, reference: downloadReference });
    } catch {
      return { item: null, dropReason: "signing" };
    }
    if (typeof signedUrl !== "string" || signedUrl.length === 0) {
      return { item: null, dropReason: "signing" };
    }
    if (signedUrl.length > 2048) {
      return { item: null, dropReason: "url_too_long" };
    }
    cleanedUrl = downloadReference;
  } else {
    const rawEnclosureUrl = parsed.enclosure?.url;
    if (rawEnclosureUrl === undefined || rawEnclosureUrl.trim().length === 0) {
      return { item: null, dropReason: "missing_enclosure" };
    }
    const candidateEnclosureUrl = rawEnclosureUrl.trim();
    if (/\s/u.test(candidateEnclosureUrl)) {
      return { item: null, dropReason: "malformed_enclosure" };
    }
    for (const character of candidateEnclosureUrl) {
      const codePoint = character.codePointAt(0);
      if (codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f)) {
        return { item: null, dropReason: "malformed_enclosure" };
      }
    }

    let resolved: URL;
    try {
      resolved = new URL(candidateEnclosureUrl, `${indexer.url}/`);
    } catch {
      return { item: null, dropReason: "malformed_enclosure" };
    }
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      return { item: null, dropReason: "scheme", enclosureHost: resolved.hostname.toLowerCase() };
    }
    const configuredOrigin = new URL(indexer.url);
    if (!isTrustedUpstreamUrl(resolved, configuredOrigin, indexer.grabHosts ?? [])) {
      return { item: null, dropReason: "host", enclosureHost: resolved.hostname.toLowerCase() };
    }

    const cleaned = new URL(resolved.href);
    cleaned.searchParams.delete("apikey");
    cleaned.username = "";
    cleaned.password = "";
    cleaned.hash = "";
    cleanedUrl = cleaned.href;

    if (grabUrlBuilder === undefined) {
      return { item: null, dropReason: "signing" };
    }
    try {
      signedUrl = grabUrlBuilder({ indexer, url: cleanedUrl });
    } catch {
      return { item: null, dropReason: "signing" };
    }
    if (typeof signedUrl !== "string" || signedUrl.length === 0) {
      return { item: null, dropReason: "signing" };
    }
    if (signedUrl.length > 2048) {
      return { item: null, dropReason: "url_too_long" };
    }
  }

  const baseAttrs = (parsed.attrs ?? [])
    .filter((attr) => attr.name !== "sourceIndexerName")
    .map((attr) => ({ name: attr.name, value: attr.value }));
  baseAttrs.push({ name: "sourceIndexerName", value: indexer.name });
  // Language inference always reads the ORIGINAL title, never a normalised one.
  let attrs =
    options.languageInference === undefined
      ? baseAttrs
      : withInferredLanguageAttrs(baseAttrs, parsed.title, options.languageInference);
  let emittedTitle = parsed.title;
  if (options.titleNormalisation?.enabled === true) {
    const normalisationKind = resolveMediaKind(options.titleNormalisation.kind, parsed.title);
    const normalised = normaliseTitle(parsed.title, normalisationKind);
    if (normalised.changed) {
      emittedTitle = normalised.title;
      attrs = [
        ...attrs,
        { name: "aggregatorTitleNormalised", value: "true" },
        { name: "aggregatorTitleRewrites", value: normalised.rewrites.join(";") },
      ];
    }
  }

  const upstreamType = nonEmpty(parsed.enclosure?.type);
  const enclosureType = upstreamType?.toLowerCase().includes("nzb")
    ? upstreamType
    : "application/x-nzb";

  const sizeText = nonEmpty(parsed.size);
  const enclosureLength = nonEmpty(parsed.enclosure?.length) ?? sizeText;
  const sizeBytes = parseSizeBytes(sizeText) ?? parseSizeBytes(enclosureLength);

  const upstreamGuid = parsed.guid !== undefined && parsed.guid.length > 0 ? parsed.guid : "";
  const guid = upstreamGuid.length > 0 ? upstreamGuid : cleanedUrl;

  return {
    item: {
      title: emittedTitle,
      guid,
      comments: parsed.comments,
      pubDate: parsed.pubDate,
      size: sizeText,
      enclosureUrl: signedUrl,
      enclosureType,
      enclosureLength,
      attrs,
      sourceIndexerName: indexer.name,
      indexerPriority: indexer.priority,
      upstreamGuid,
      upstreamUrl: cleanedUrl,
      sizeBytes,
    },
  };
}

export function mapItem(parsed: ParsedItem, options: MapItemOptions): MappedItem | null {
  return mapItemWithOutcome(parsed, options).item;
}
