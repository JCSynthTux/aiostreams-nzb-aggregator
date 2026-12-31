/**
 * Opt-in, conservative title normalisation for AIOStreams.
 *
 * AIOStreams (v2.39.2) reads ONLY the Newznab `language` and `subs`
 * attributes. Every other property (resolution, source/quality, codec, audio
 * format, audio channels, visual tags) is parsed from the release TITLE with
 * its own whole-token regexes, whose boundaries require a delimiter
 * (whitespace or one of `. _ - , ( ) [ ]`) before and after a token.
 *
 * This module rewrites ONLY whole tokens after the anchor (movie year or TV
 * `SxxExx`/`1x19`, the same anchor rule as `src/language.ts`) that AIOStreams
 * provably cannot parse, preserving the title's delimiters, release group,
 * season/episode, year, and language tokens. Rules are re-derived for this
 * MIT-licensed project from observed AIOStreams v2.39.2 behaviour; no
 * AIOStreams (AGPL-3.0) source code is copied. Each rule below states the
 * observed gap and its justification:
 *
 * 1. `EAC3D` / `AC3D` -> `EAC3` / `AC3` (+ `5.1` when no explicit channel):
 *    AIOStreams' `DD+` regex is `e[ .\-_]?ac[ .\-_]?3` with a delimiter/end
 *    lookahead, and its `DD` regex is `ac[ .\-_]?3` with the same boundary
 *    requirement. The trailing `D` in `EAC3D`/`AC3D` breaks that boundary, so
 *    the audio tag is dropped entirely. These German dual-language releases
 *    imply 5.1 channels when no explicit channel token (`2.0`, `5.1`, `6.1`,
 *    `7.1`, `stereo`, `mono`) is present; inserting `5.1` makes the channel
 *    regex match as well. When a channel token is already present only the
 *    audio token is rewritten.
 * 2. Attached channels (`AAC2.0`, `AAC5.1`, `DTS5.1`, `TrueHD5.1`, `FLAC2.0`,
 *    ...) -> `<codec><delimiter><channel>`:
 *    AIOStreams' audio-channel regexes require a delimiter before `2.0`,
 *    `5.1`, `6.1`, `7.1` (only a `DD`/`Dolby Digital` prefix may attach), so
 *    a channel glued to `AAC`, `AC3`, `EAC3`, `DTS`, `TrueHD`, `FLAC`, `Opus`,
 *    or `PCM` is not detected; `AAC5.1`, `DTS5.1`, `TrueHD5.1`, and `EAC3D`-
 *    style glued forms also lose the audio tag because the codec regex sees
 *    the digit instead of a delimiter. Inserting the title's delimiter fixes
 *    both. `DD`/`DDP` attached channels (`DD5.1`, `DDP5.1`) are already
 *    parsed by AIOStreams and are intentionally left untouched.
 *
 * Verified as already understood by AIOStreams (and therefore NOT rewritten):
 * `DOVI`/`Dolby.Vision` -> DV, `HDR10PLUS`/`HDR10-PLUS` -> HDR10+, `HEVC10`,
 * `H265`/`H.265`/`x265`, `AVC`/`H264`, `VC-1`, `XVID`, `AV1`, `WEBDL`/
 * `WEB-DL`/`WEB.DL`, `WEBRIP`, `BLURAY`/`BLU-RAY`, `REMUX`, `BDRip`, `HDTV`,
 * `DVDRip`, `CAM`, `TS`, `TC`, `SCR`, `4K`, `UHD`, `2160p`, `1080i`, `720p`,
 * `DD5.1`, `DDP5.1`, `DD+5.1`, `DTS-HD.MA`, `EAC3`, `AC3`, etc.
 */

import type { MediaKind } from "./language";

export interface TitleNormalisationResult {
  /** Rewritten title (byte-identical to the input when unchanged). */
  title: string;
  changed: boolean;
  /** Human-readable rewrite trace, e.g. `["EAC3D→EAC3", "+5.1"]`. */
  rewrites: string[];
}

interface Token {
  readonly raw: string;
  readonly lower: string;
  readonly start: number;
  readonly end: number;
  readonly delimiterBefore: string;
  readonly delimiterAfter: string;
}

const DELIMITERS = new Set([".", "_", "-", "(", ")", "[", "]"]);
const EPISODE_TOKEN_PATTERN = /^(?:s\d{1,2}e\d{1,3}(?:e\d{1,3})*|\d{1,2}x\d{1,3})$/iu;
const YEAR_TOKEN_PATTERN = /^(?:19|20)\d{2}$/u;

/** Whole-token audio markers whose trailing `D` breaks AIOStreams' boundary. */
const TRAILING_DUAL_AUDIO: Readonly<Record<string, string>> = {
  eac3d: "EAC3",
  ac3d: "AC3",
};

/** Audio codec immediately glued to a channel token AIOStreams cannot see. */
const ATTACHED_CHANNEL_PATTERN =
  /^(AAC|AC3|EAC3|DTS|TrueHD|FLAC|Opus|PCM)(2\.0|5\.1|6\.1|7\.1)(ch)?$/iu;

/** Explicit channel markers recognised anywhere in the title. */
const STANDALONE_CHANNEL_PATTERN = /^(?:2\.0|5\.1|6\.1|7\.1)(?:ch)?$/u;
const ATTACHED_CHANNEL_CHECK_PATTERN =
  /^(?:aac|ac3|eac3|ddp|dd\+|dd|dts|truehd|flac|opus|pcm)(?:2\.0|5\.1|6\.1|7\.1)(?:ch)?$/u;

function isDelimiter(title: string, index: number): boolean {
  const character = title[index];
  if (/\s/u.test(character)) {
    return true;
  }
  if (!DELIMITERS.has(character)) {
    return false;
  }
  if (character === ".") {
    // Keep channel notation (`2.0`, `5.1`, `6.1`, `7.1`, optionally inside
    // `AAC2.0` / `DDP5.1` / `5.1ch`) as part of one token so channel rules
    // can see the codec and channel together. Dots after other digits such
    // as `2024.1080p` stay delimiters.
    const previous = title[index - 1];
    const next = title[index + 1];
    const afterNext = title[index + 2];
    if (
      previous !== undefined &&
      next !== undefined &&
      (previous === "2" || previous === "5" || previous === "6" || previous === "7") &&
      (next === "0" || next === "1") &&
      (afterNext === undefined || !/\d/u.test(afterNext))
    ) {
      return false;
    }
  }
  return true;
}

function tokenize(title: string): Token[] {
  const spans: Array<{ raw: string; start: number; end: number }> = [];
  let start = -1;
  for (let index = 0; index <= title.length; index += 1) {
    const delimiter = index === title.length || isDelimiter(title, index);
    if (!delimiter) {
      if (start < 0) {
        start = index;
      }
      continue;
    }
    if (start >= 0) {
      spans.push({ raw: title.slice(start, index), start, end: index });
      start = -1;
    }
  }
  return spans.map((span, index) => {
    const previous = index === 0 ? undefined : spans[index - 1];
    const next = index === spans.length - 1 ? undefined : spans[index + 1];
    return {
      raw: span.raw,
      lower: span.raw.toLowerCase(),
      start: span.start,
      end: span.end,
      delimiterBefore:
        previous === undefined ? title.slice(0, span.start) : title.slice(previous.end, span.start),
      delimiterAfter:
        next === undefined ? title.slice(span.end) : title.slice(span.end, next.start),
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

function hasExplicitChannels(tokens: readonly Token[]): boolean {
  for (const token of tokens) {
    if (token.lower === "stereo" || token.lower === "mono") {
      return true;
    }
    if (STANDALONE_CHANNEL_PATTERN.test(token.lower)) {
      return true;
    }
    if (ATTACHED_CHANNEL_CHECK_PATTERN.test(token.lower)) {
      return true;
    }
  }
  return false;
}

/**
 * Delimiter used inside a rewritten token so the title's separator style is
 * preserved (`EAC3D.DL` -> `EAC3.5.1.DL`, `EAC3D DL` -> `EAC3 5.1 DL`).
 */
function separatorFor(token: Token): string {
  const after = token.delimiterAfter;
  if (after.startsWith(".")) {
    return ".";
  }
  if (after.startsWith("_")) {
    return "_";
  }
  if (after.startsWith("-")) {
    return "-";
  }
  if (after.length > 0 && /^\s/u.test(after)) {
    return " ";
  }
  return ".";
}

export function normaliseTitle(title: string, kind: MediaKind): TitleNormalisationResult {
  const tokens = tokenize(title);
  if (tokens.length === 0) {
    return { title, changed: false, rewrites: [] };
  }
  const anchorIndex = findAnchorIndex(tokens, kind);
  const start = anchorIndex >= 0 ? anchorIndex + 1 : 0;
  const channelsPresent = hasExplicitChannels(tokens);
  const replacements = new Map<number, string>();
  const rewrites: string[] = [];

  for (let index = start; index < tokens.length; index += 1) {
    const token = tokens[index];
    // The release group (`-GROUP` at the end) is never rewritten.
    if (index === tokens.length - 1 && token.delimiterBefore.includes("-")) {
      continue;
    }

    const base = TRAILING_DUAL_AUDIO[token.lower];
    if (base !== undefined) {
      const separator = separatorFor(token);
      const replacement = channelsPresent ? base : `${base}${separator}5.1`;
      replacements.set(index, replacement);
      rewrites.push(`${token.raw}→${base}`);
      if (!channelsPresent) {
        rewrites.push("+5.1");
      }
      continue;
    }

    const attached = ATTACHED_CHANNEL_PATTERN.exec(token.raw);
    if (attached !== null) {
      const replacement = `${attached[1]}${separatorFor(token)}${attached[2]}${attached[3] ?? ""}`;
      replacements.set(index, replacement);
      rewrites.push(`${token.raw}→${replacement}`);
    }
  }

  if (replacements.size === 0) {
    return { title, changed: false, rewrites: [] };
  }

  let output = "";
  let cursor = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    output += title.slice(cursor, token.start);
    output += replacements.get(index) ?? token.raw;
    cursor = token.end;
  }
  output += title.slice(cursor);
  return { title: output, changed: output !== title, rewrites };
}
