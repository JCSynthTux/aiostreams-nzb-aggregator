/**
 * Title-based audio/subtitle language inference modelled on the design of
 * Sonarr's TV `LanguageParser` and Radarr's movie `LanguageParser`.
 *
 * Licence note: this repository is MIT-licensed while Sonarr/Radarr are GPLv3
 * and guessit is LGPLv3. No source code, regexes, or tables were copied from
 * those projects; the marker tables below are re-derived from public ISO 639 /
 * BCP 47 language-code facts and commonly observed scene release conventions.
 * Sonarr and Radarr are cited as design references only.
 *
 * Output names are Newznab-style English names that AIOStreams' own
 * `normaliseLanguage` accepts: `Portuguese (Brazil)` (not "Brazilian
 * Portuguese") and `Latino` (not "Spanish (Latino)", which AIOStreams
 * normalises to plain `Spanish`).
 */

export type MediaKind = "tv" | "movie";
export type SearchKind = MediaKind | "auto";
export type LanguageInferenceConfidence = "high" | "medium" | "none";

export interface InferredLanguages {
  /** Newznab-style audio language names; empty when unknown. */
  audio: string[];
  /** Newznab-style subtitle language names; empty when unknown. */
  subs: string[];
  confidence: LanguageInferenceConfidence;
  /** Markers that fired, e.g. `["GERMAN.DL"]`; empty when abstaining. */
  matched: string[];
  source: "regex";
}

export interface KindTokenRule {
  readonly token: string;
  readonly language: string;
  readonly caseSensitive: boolean;
  /** True for ambiguity/original-version markers that never name a language. */
  readonly ambiguous?: boolean;
}

/**
 * Kind-specific token additions. The shared core table (below) covers both
 * kinds; these are the Radarr-style movie-only extras. `ES` is guarded against
 * the `DTS.ES` codec tag, and `VO` is an original-version marker (abstains).
 */
export const MEDIA_KIND_TOKENS: Record<MediaKind, readonly KindTokenRule[]> = {
  tv: [],
  movie: [
    { token: "EN", language: "English", caseSensitive: true },
    { token: "ES", language: "Spanish", caseSensitive: true },
    { token: "VO", language: "", caseSensitive: true, ambiguous: true },
    { token: "tel", language: "Telugu", caseSensitive: true },
  ],
};

/** Full names and 3+-letter abbreviations: matched case-insensitively. */
const BARE_LANGUAGE_TOKENS: Readonly<Record<string, string>> = {
  english: "English",
  eng: "English",
  german: "German",
  deutsch: "German",
  ger: "German",
  french: "French",
  truefrench: "French",
  fre: "French",
  fra: "French",
  vff: "French",
  vf2: "French",
  vfq: "French",
  vfi: "French",
  italian: "Italian",
  ita: "Italian",
  spanish: "Spanish",
  español: "Spanish",
  espanol: "Spanish",
  esp: "Spanish",
  japanese: "Japanese",
  jap: "Japanese",
  jpn: "Japanese",
  korean: "Korean",
  kor: "Korean",
  chinese: "Chinese",
  chi: "Chinese",
  chs: "Chinese",
  cht: "Chinese",
  big5: "Chinese",
  polish: "Polish",
  pol: "Polish",
  lek: "Polish",
  hungarian: "Hungarian",
  hun: "Hungarian",
  czech: "Czech",
  cze: "Czech",
  slovak: "Slovak",
  slk: "Slovak",
  bulgarian: "Bulgarian",
  bul: "Bulgarian",
  russian: "Russian",
  rus: "Russian",
  ukrainian: "Ukrainian",
  ukr: "Ukrainian",
  romanian: "Romanian",
  rom: "Romanian",
  greek: "Greek",
  gre: "Greek",
  hebrew: "Hebrew",
  heb: "Hebrew",
  turkish: "Turkish",
  tur: "Turkish",
  thai: "Thai",
  tha: "Thai",
  vietnamese: "Vietnamese",
  vie: "Vietnamese",
  dutch: "Dutch",
  nld: "Dutch",
  danish: "Danish",
  dan: "Danish",
  swedish: "Swedish",
  swe: "Swedish",
  norwegian: "Norwegian",
  nor: "Norwegian",
  finnish: "Finnish",
  fin: "Finnish",
  portuguese: "Portuguese",
  por: "Portuguese",
  hindi: "Hindi",
  hin: "Hindi",
  malayalam: "Malayalam",
  mal: "Malayalam",
  telugu: "Telugu",
  tamil: "Tamil",
  tam: "Tamil",
};

/** Two-letter and other case-sensitive codes: must match this exact case. */
const CASE_SENSITIVE_BARE_TOKENS: Readonly<Record<string, string>> = {
  DE: "German",
  PL: "Polish",
  CZ: "Czech",
  SK: "Slovak",
  BG: "Bulgarian",
  LT: "Lithuanian",
  UA: "Ukrainian",
  JA: "Japanese",
  TEL: "Telugu",
};

/** Explicit single-token audio markers (P0, case-insensitive). */
const EXPLICIT_AUDIO_TOKENS: Readonly<Record<string, string>> = {
  swissgerman: "German",
  videomann: "German",
  pldub: "Polish",
  hundub: "Hungarian",
  rodubbed: "Romanian",
  rodub: "Romanian",
  hebdub: "Hebrew",
  bgaudio: "Bulgarian",
  dublado: "Portuguese (Brazil)",
  brazilian: "Portuguese (Brazil)",
  latino: "Latino",
  castilian: "Spanish",
  castellano: "Spanish",
};

/**
 * Languages where a scene `DL` (dual-language) marker conventionally means
 * "local language + English" (e.g. `German.DL` -> German + English). Used
 * only for non-adjacent `DL` markers after a single concrete DL language;
 * adjacent `German.DL`/`Ger.DL` stays on the P0 path above.
 */
export const DL_LANGUAGES: ReadonlySet<string> = new Set([
  "German",
  "French",
  "Italian",
  "Spanish",
  "Polish",
]);

/** Subtitle markers that classify preceding language tokens as subtitles. */
const SUBTITLE_MARKERS = new Set([
  "sub",
  "subs",
  "subtitled",
  "subtitle",
  "subtitles",
  "forced",
  "subforced",
  "hardsub",
  "fansub",
  "esub",
  "esubs",
  "legenda",
  "legendado",
]);

/** Short codes understood inside `VOST<lang>` / `VOST.<lang>` markers. */
const VOST_LANGUAGE_TOKENS: Readonly<Record<string, string>> = {
  fr: "French",
  en: "English",
  eng: "English",
  english: "English",
  es: "Spanish",
  esp: "Spanish",
  spanish: "Spanish",
  it: "Italian",
  ita: "Italian",
  de: "German",
  ger: "German",
  german: "German",
  ja: "Japanese",
  jap: "Japanese",
  ko: "Korean",
  kor: "Korean",
  ru: "Russian",
  rus: "Russian",
  pt: "Portuguese",
  por: "Portuguese",
};

const EPISODE_TOKEN_PATTERN = /^(?:s\d{1,2}e\d{1,3}(?:e\d{1,3})*|\d{1,2}x\d{1,3})$/iu;
const YEAR_TOKEN_PATTERN = /^(?:19|20)\d{2}$/u;
const TOKEN_PATTERN = /[^\s._()[\]-]+/gu;

interface Token {
  readonly raw: string;
  readonly lower: string;
  readonly start: number;
  readonly end: number;
  readonly delimiterBefore: string;
  readonly delimiterAfter: string;
}

function tokenize(title: string): Token[] {
  const matches: Array<{ raw: string; start: number; end: number }> = [];
  for (const match of title.matchAll(TOKEN_PATTERN)) {
    const raw = match[0];
    const start = match.index ?? 0;
    matches.push({ raw, start, end: start + raw.length });
  }
  return matches.map((entry, index) => {
    const previous = index === 0 ? undefined : matches[index - 1];
    const next = index === matches.length - 1 ? undefined : matches[index + 1];
    return {
      raw: entry.raw,
      lower: entry.raw.toLowerCase(),
      start: entry.start,
      end: entry.end,
      delimiterBefore: previous === undefined ? "" : title.slice(previous.end, entry.start),
      delimiterAfter: next === undefined ? "" : title.slice(entry.end, next.start),
    };
  });
}

function findAnchorIndex(tokens: readonly Token[], kind: MediaKind): number {
  if (kind === "tv") {
    return tokens.findIndex((token) => EPISODE_TOKEN_PATTERN.test(token.raw));
  }
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    if (YEAR_TOKEN_PATTERN.test(tokens[index].raw)) {
      return index;
    }
  }
  return -1;
}

/** True when the title contains an `SxxExx` or `1x19` episode anchor. */
export function hasEpisodeAnchor(title: string): boolean {
  return tokenize(title).some((token) => EPISODE_TOKEN_PATTERN.test(token.raw));
}

/**
 * Resolve the media kind used for inference. Explicit `tv`/`movie` win;
 * `"auto"` and `undefined` inspect the title (episode anchor -> TV, else the
 * movie table, where a year anchors the scan or it falls back to a whole-title
 * scan at medium confidence).
 */
export function resolveMediaKind(kind: SearchKind | undefined, title: string): MediaKind {
  if (kind === "tv" || kind === "movie") {
    return kind;
  }
  return hasEpisodeAnchor(title) ? "tv" : "movie";
}

function lookupExplicitSingle(raw: string): string | undefined {
  return EXPLICIT_AUDIO_TOKENS[raw.toLowerCase()];
}

function findKindRule(raw: string, lower: string, kind: MediaKind): KindTokenRule | undefined {
  return MEDIA_KIND_TOKENS[kind].find((rule) =>
    rule.caseSensitive ? raw === rule.token : lower === rule.token.toLowerCase(),
  );
}

function lookupBareLanguage(
  raw: string,
  kind: MediaKind,
  previousLower: string | undefined,
): string | undefined {
  const caseSensitive = CASE_SENSITIVE_BARE_TOKENS[raw];
  if (caseSensitive !== undefined) {
    return caseSensitive;
  }
  const lower = raw.toLowerCase();
  const insensitive = BARE_LANGUAGE_TOKENS[lower];
  if (insensitive !== undefined) {
    return insensitive;
  }
  const rule = findKindRule(raw, lower, kind);
  if (rule === undefined || rule.ambiguous) {
    return undefined;
  }
  // Sonarr/Radarr guard: `DTS.ES` (and `DTS-ES`) is a codec tag, not Spanish.
  if (rule.token === "ES" && previousLower === "dts") {
    return undefined;
  }
  return rule.language;
}

function lookupConcreteLanguage(
  raw: string,
  kind: MediaKind,
  previousLower: string | undefined,
): string | undefined {
  return lookupExplicitSingle(raw) ?? lookupBareLanguage(raw, kind, previousLower);
}

function lookupVostLanguage(raw: string, kind: MediaKind): string | undefined {
  const lower = raw.toLowerCase();
  return (
    VOST_LANGUAGE_TOKENS[lower] ??
    lookupBareLanguage(raw, kind, undefined) ??
    lookupExplicitSingle(raw)
  );
}

function addUnique(list: string[], value: string): void {
  if (!list.includes(value)) {
    list.push(value);
  }
}

function addUniqueMarker(list: string[], value: string): void {
  if (!list.includes(value)) {
    list.push(value);
  }
}

function noMatch(): InferredLanguages {
  return { audio: [], subs: [], confidence: "none", matched: [], source: "regex" };
}

/**
 * Infer audio and subtitle languages from a release title.
 *
 * Precedence (first matching class wins per class):
 * 1. Subtitle markers classify preceding language tokens (and VOST/SUBFRENCH
 *    markers) as subtitles, never audio.
 * 2. Explicit audio markers (P0) win the audio class over bare tokens.
 * 3. Bare whole-token language names/codes (P1).
 * 4. A bare DUB/DUBBED marker yields `Dubbed` only when no concrete language
 *    matched; `-DUB` is treated as a release-group suffix and ignored.
 * 5. A non-adjacent whole-token `DL` (not `WEB-DL`/`WEB.DL`/`-DL`) adds
 *    English when exactly one concrete audio language from `DL_LANGUAGES`
 *    matched; marker `DL(non-adjacent)` is recorded.
 * 6. Ambiguous markers (MULTI, ML, Dual.Audio, Original, VO, ...) and
 *    absent markers abstain: `confidence: "none"`, empty audio/subs/matched.
 *    English is never inferred from the absence of markers.
 */
export function inferLanguages(title: string, kind: MediaKind): InferredLanguages {
  const tokens = tokenize(title);
  const anchorIndex = findAnchorIndex(tokens, kind);
  const anchored = anchorIndex >= 0;
  const start = anchored ? anchorIndex + 1 : 0;
  const end = tokens.length;

  const subs: string[] = [];
  const subsMatched: string[] = [];
  const subIndices = new Set<number>();
  const consumed = new Set<number>();

  // ---- Subtitle class first: those tokens must never become audio. ----
  for (let index = start; index < end; index += 1) {
    if (consumed.has(index)) {
      continue;
    }
    const token = tokens[index];
    const lower = token.lower;

    if (lower === "vostfr" || lower === "subfrench") {
      addUnique(subs, "French");
      addUniqueMarker(subsMatched, token.raw.toUpperCase());
      consumed.add(index);
      continue;
    }

    if (lower === "vost") {
      const next = index + 1 < end ? tokens[index + 1] : undefined;
      const nextAvailable = next !== undefined && !consumed.has(index + 1);
      const language = nextAvailable ? lookupVostLanguage(next.raw, kind) : undefined;
      if (next !== undefined && language !== undefined) {
        addUnique(subs, language);
        addUniqueMarker(subsMatched, `VOST.${next.raw.toUpperCase()}`);
        subIndices.add(index + 1);
        consumed.add(index);
        consumed.add(index + 1);
        index += 1;
      } else {
        // VOST alone: subtitles are known to exist but their language is unknown.
        consumed.add(index);
      }
      continue;
    }

    if (lower.startsWith("vost") && lower.length > 4) {
      const language = lookupVostLanguage(token.raw.slice(4), kind);
      if (language !== undefined) {
        addUnique(subs, language);
        addUniqueMarker(subsMatched, token.raw.toUpperCase());
      }
      consumed.add(index);
      continue;
    }

    if (SUBTITLE_MARKERS.has(lower)) {
      const found: number[] = [];
      let cursor = index - 1;
      while (cursor >= start) {
        if (consumed.has(cursor) || subIndices.has(cursor)) {
          break;
        }
        const previous = tokens[cursor];
        const previousLower = cursor > 0 ? tokens[cursor - 1].lower : undefined;
        const language = lookupConcreteLanguage(previous.raw, kind, previousLower);
        if (language === undefined) {
          break;
        }
        found.push(cursor);
        cursor -= 1;
      }
      found.reverse();
      for (const foundIndex of found) {
        const foundToken = tokens[foundIndex];
        const language = lookupConcreteLanguage(
          foundToken.raw,
          kind,
          foundIndex > 0 ? tokens[foundIndex - 1].lower : undefined,
        );
        if (language === undefined) {
          continue;
        }
        addUnique(subs, language);
        addUniqueMarker(subsMatched, foundToken.raw.toUpperCase());
        subIndices.add(foundIndex);
        consumed.add(foundIndex);
      }
      if (found.length > 0) {
        addUniqueMarker(subsMatched, token.raw.toUpperCase());
      }
      consumed.add(index);
    }
  }

  // ---- Audio class. ----
  const p0Audio: string[] = [];
  const p0Matched: string[] = [];
  const p1Audio: string[] = [];
  const p1Matched: string[] = [];
  let dubMarker: string | undefined;
  const nonAdjacentDlMarkers: string[] = [];

  for (let index = start; index < end; index += 1) {
    if (consumed.has(index) || subIndices.has(index)) {
      continue;
    }
    const token = tokens[index];
    const lower = token.lower;
    const next = index + 1 < end ? tokens[index + 1] : undefined;
    const nextLower = next?.lower;
    const nextAvailable =
      next !== undefined && !consumed.has(index + 1) && !subIndices.has(index + 1);

    // P0 multi-token explicit markers.
    if ((lower === "german" || lower === "ger") && nextAvailable && nextLower === "dl") {
      addUnique(p0Audio, "German");
      addUnique(p0Audio, "English");
      if (next !== undefined) {
        addUniqueMarker(p0Matched, `${token.raw.toUpperCase()}.${next.raw.toUpperCase()}`);
      }
      consumed.add(index);
      consumed.add(index + 1);
      index += 1;
      continue;
    }

    if ((lower === "german" || lower === "ger") && nextAvailable && nextLower === "dubbed") {
      addUnique(p0Audio, "German");
      if (next !== undefined) {
        addUniqueMarker(p0Matched, `${token.raw.toUpperCase()}.${next.raw.toUpperCase()}`);
      }
      consumed.add(index);
      consumed.add(index + 1);
      index += 1;
      continue;
    }

    if (
      (lower === "german" || lower === "ger") &&
      nextAvailable &&
      nextLower === "dub" &&
      next !== undefined &&
      !next.delimiterBefore.includes("-")
    ) {
      addUnique(p0Audio, "German");
      addUniqueMarker(p0Matched, `${token.raw.toUpperCase()}.${next.raw.toUpperCase()}`);
      consumed.add(index);
      consumed.add(index + 1);
      index += 1;
      continue;
    }

    if (lower === "japanese" && nextAvailable && nextLower === "audio") {
      addUnique(p0Audio, "Japanese");
      if (next !== undefined) {
        addUniqueMarker(p0Matched, `${token.raw.toUpperCase()}.${next.raw.toUpperCase()}`);
      }
      consumed.add(index);
      consumed.add(index + 1);
      index += 1;
      continue;
    }

    if (
      lower === "pt" &&
      nextAvailable &&
      nextLower === "br" &&
      next?.delimiterBefore.includes("-")
    ) {
      addUnique(p0Audio, "Portuguese (Brazil)");
      addUniqueMarker(p0Matched, "PT-BR");
      consumed.add(index);
      consumed.add(index + 1);
      index += 1;
      continue;
    }

    // P0 single-token explicit markers.
    const explicit = lookupExplicitSingle(token.raw);
    if (explicit !== undefined) {
      addUnique(p0Audio, explicit);
      addUniqueMarker(p0Matched, token.raw.toUpperCase());
      consumed.add(index);
      continue;
    }

    // Generic dub markers.
    if (lower === "dub") {
      // `-DUB` is a release-group suffix, not a dubbed-release marker.
      if (!token.delimiterBefore.includes("-")) {
        dubMarker = token.raw.toUpperCase();
      }
      consumed.add(index);
      continue;
    }
    if (lower === "dubbed") {
      dubMarker = token.raw.toUpperCase();
      consumed.add(index);
      continue;
    }

    // Ambiguous markers: never produce a language.
    if (lower === "multi" || lower === "ml" || lower === "orig" || lower === "original") {
      consumed.add(index);
      continue;
    }
    if (lower === "dual" && nextAvailable && nextLower === "audio") {
      consumed.add(index);
      consumed.add(index + 1);
      index += 1;
      continue;
    }
    if (lower === "dual") {
      consumed.add(index);
      continue;
    }
    if (lower === "dl") {
      const previous = index > 0 ? tokens[index - 1] : undefined;
      if (previous !== undefined && previous.lower === "web") {
        // WEB-DL / WEB.DL is a source tag, never the `DL` marker.
        consumed.add(index);
        continue;
      }
      if (!token.delimiterBefore.includes("-")) {
        // Standalone whole-token `DL` (e.g. `German.1080p.DL` or
        // `French.1080p.WEB-DL.DL`): dual-language marker recognised after
        // the audio pass. `-DL` is a release-group suffix and ignored.
        nonAdjacentDlMarkers.push(token.raw.toUpperCase());
      }
      consumed.add(index);
      continue;
    }

    const kindRule = findKindRule(token.raw, lower, kind);
    if (kindRule?.ambiguous) {
      consumed.add(index);
      continue;
    }

    // P1 bare language tokens.
    const bare = lookupBareLanguage(
      token.raw,
      kind,
      index > 0 ? tokens[index - 1].lower : undefined,
    );
    if (bare !== undefined) {
      addUnique(p1Audio, bare);
      addUniqueMarker(p1Matched, token.raw.toUpperCase());
    }
  }

  let audio: string[] = [];
  let audioMatched: string[] = [];
  if (p0Audio.length > 0) {
    audio = p0Audio;
    audioMatched = p0Matched;
  } else if (p1Audio.length > 0) {
    audio = p1Audio;
    audioMatched = p1Matched;
  } else if (dubMarker !== undefined) {
    audio = ["Dubbed"];
    audioMatched = [dubMarker];
  }

  // Non-adjacent dual-language marker: a standalone `DL` anywhere after the
  // anchor paired with exactly one known DL language adds English (the scene
  // `DL` convention). Explicit multi-language lists (length > 1) and titles
  // without a concrete language are left untouched; `ML` stays an abstain
  // marker. Precedence and anchor confidence rules are unchanged.
  if (
    nonAdjacentDlMarkers.length > 0 &&
    audio.length === 1 &&
    DL_LANGUAGES.has(audio[0]) &&
    !audio.includes("English")
  ) {
    audio = [...audio, "English"];
    audioMatched = [...audioMatched, "DL(non-adjacent)"];
  }

  if (audio.length === 0 && subs.length === 0) {
    return noMatch();
  }

  const matched: string[] = [];
  for (const marker of [...subsMatched, ...audioMatched]) {
    addUniqueMarker(matched, marker);
  }

  return {
    audio,
    subs,
    confidence: anchored ? "high" : "medium",
    matched,
    source: "regex",
  };
}
