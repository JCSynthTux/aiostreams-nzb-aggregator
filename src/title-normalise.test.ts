import { expect, test } from "bun:test";
import type { MediaKind } from "./language";
import { normaliseTitle } from "./title-normalise";

interface NormaliseCase {
  title: string;
  kind: MediaKind;
  expected: string;
  rewrites: string[];
}

function makeCase(
  title: string,
  kind: MediaKind,
  expected: string,
  rewrites: string[],
): NormaliseCase {
  return { title, kind, expected, rewrites };
}

const CASES: NormaliseCase[] = [
  // ---- EAC3D / AC3D (+ implicit 5.1 when no explicit channel present) ----
  makeCase(
    "Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K",
    "tv",
    "Breaking.Bad.S01E01.German.EAC3.5.1.DL.2160p.WEB.SDR.HEVC-NIMA4K",
    ["EAC3D→EAC3", "+5.1"],
  ),
  makeCase("Show S01E01 EAC3D DL 1080p WEB-DL", "tv", "Show S01E01 EAC3 5.1 DL 1080p WEB-DL", [
    "EAC3D→EAC3",
    "+5.1",
  ]),
  makeCase("Movie.2024.AC3D.1080p.WEB-DL", "movie", "Movie.2024.AC3.5.1.1080p.WEB-DL", [
    "AC3D→AC3",
    "+5.1",
  ]),
  makeCase("Show.S01E01.EAC3D.2.0.1080p.WEB-DL", "tv", "Show.S01E01.EAC3.2.0.1080p.WEB-DL", [
    "EAC3D→EAC3",
  ]),
  makeCase("Movie.2024.EAC3D.5.1.1080p.WEB-DL", "movie", "Movie.2024.EAC3.5.1.1080p.WEB-DL", [
    "EAC3D→EAC3",
  ]),
  makeCase("Movie.2024.EAC3D.7.1.1080p.WEB-DL", "movie", "Movie.2024.EAC3.7.1.1080p.WEB-DL", [
    "EAC3D→EAC3",
  ]),
  makeCase("Movie.2024.EAC3D.Stereo.1080p.WEB-DL", "movie", "Movie.2024.EAC3.Stereo.1080p.WEB-DL", [
    "EAC3D→EAC3",
  ]),
  makeCase("Movie.2024.AC3D.Mono.720p.WEB-DL", "movie", "Movie.2024.AC3.Mono.720p.WEB-DL", [
    "AC3D→AC3",
  ]),
  makeCase("Movie.2024.EAC3D.1080p.WEB-DL", "movie", "Movie.2024.EAC3.5.1.1080p.WEB-DL", [
    "EAC3D→EAC3",
    "+5.1",
  ]),
  makeCase("Show.S01E01.[EAC3D].1080p.WEB-DL", "tv", "Show.S01E01.[EAC3.5.1].1080p.WEB-DL", [
    "EAC3D→EAC3",
    "+5.1",
  ]),
  // ---- Audio codec with an attached channel token ----
  makeCase(
    "Movie.2024.1080p.WEBRip.AAC2.0.H264-GRP",
    "movie",
    "Movie.2024.1080p.WEBRip.AAC.2.0.H264-GRP",
    ["AAC2.0→AAC.2.0"],
  ),
  makeCase(
    "Show.S01E01.AMZN.WEB-DL.AAC2.0.H.264-NTb",
    "tv",
    "Show.S01E01.AMZN.WEB-DL.AAC.2.0.H.264-NTb",
    ["AAC2.0→AAC.2.0"],
  ),
  makeCase("Show S01E01 AAC2.0 H264", "tv", "Show S01E01 AAC 2.0 H264", ["AAC2.0→AAC 2.0"]),
  makeCase(
    "Movie.2024.1080p.WEB-DL.AAC5.1.H264-GRP",
    "movie",
    "Movie.2024.1080p.WEB-DL.AAC.5.1.H264-GRP",
    ["AAC5.1→AAC.5.1"],
  ),
  makeCase(
    "Movie.2024.1080p.WEB-DL.AC32.0.H264-GRP",
    "movie",
    "Movie.2024.1080p.WEB-DL.AC3.2.0.H264-GRP",
    ["AC32.0→AC3.2.0"],
  ),
  makeCase(
    "Movie.2024.1080p.WEB-DL.EAC35.1.H264-GRP",
    "movie",
    "Movie.2024.1080p.WEB-DL.EAC3.5.1.H264-GRP",
    ["EAC35.1→EAC3.5.1"],
  ),
  makeCase(
    "Movie.2024.1080p.WEB-DL.DTS5.1.H264-GRP",
    "movie",
    "Movie.2024.1080p.WEB-DL.DTS.5.1.H264-GRP",
    ["DTS5.1→DTS.5.1"],
  ),
  makeCase(
    "Movie.2024.1080p.WEB-DL.DTS7.1.H264-GRP",
    "movie",
    "Movie.2024.1080p.WEB-DL.DTS.7.1.H264-GRP",
    ["DTS7.1→DTS.7.1"],
  ),
  makeCase(
    "Movie.2024.1080p.WEB-DL.TrueHD5.1.H264-GRP",
    "movie",
    "Movie.2024.1080p.WEB-DL.TrueHD.5.1.H264-GRP",
    ["TrueHD5.1→TrueHD.5.1"],
  ),
  makeCase(
    "Movie.2024.1080p.WEB-DL.FLAC2.0.H264-GRP",
    "movie",
    "Movie.2024.1080p.WEB-DL.FLAC.2.0.H264-GRP",
    ["FLAC2.0→FLAC.2.0"],
  ),
  makeCase(
    "Movie.2024.1080p.WEB-DL.Opus5.1.H264-GRP",
    "movie",
    "Movie.2024.1080p.WEB-DL.Opus.5.1.H264-GRP",
    ["Opus5.1→Opus.5.1"],
  ),
  makeCase(
    "Movie.2024.1080p.WEB-DL.PCM2.0.H264-GRP",
    "movie",
    "Movie.2024.1080p.WEB-DL.PCM.2.0.H264-GRP",
    ["PCM2.0→PCM.2.0"],
  ),
  makeCase(
    "Movie.2024.1080p.WEB-DL.aac2.0.h264-GRP",
    "movie",
    "Movie.2024.1080p.WEB-DL.aac.2.0.h264-GRP",
    ["aac2.0→aac.2.0"],
  ),
  makeCase("Show.S01E01.[AAC2.0].1080p.WEB-DL", "tv", "Show.S01E01.[AAC.2.0].1080p.WEB-DL", [
    "AAC2.0→AAC.2.0",
  ]),
  makeCase("Movie.2024.1080p.AC3D.EAC3D.AAC2.0", "movie", "Movie.2024.1080p.AC3.EAC3.AAC.2.0", [
    "AC3D→AC3",
    "EAC3D→EAC3",
    "AAC2.0→AAC.2.0",
  ]),
  // ---- No anchor: whole title is scanned (same anchor rule as inference) ----
  makeCase("EAC3D.1080p.WEB-DL", "movie", "EAC3.5.1.1080p.WEB-DL", ["EAC3D→EAC3", "+5.1"]),
  makeCase("Show.EAC3D.1080p", "tv", "Show.EAC3.5.1.1080p", ["EAC3D→EAC3", "+5.1"]),
  // ---- Tokens before the anchor are never rewritten ----
  makeCase("EAC3D.Movie.2024.1080p.WEB-DL", "movie", "EAC3D.Movie.2024.1080p.WEB-DL", []),
  makeCase("EAC3D.Show.S01E01.1080p.WEB-DL", "tv", "EAC3D.Show.S01E01.1080p.WEB-DL", []),
  makeCase("AAC2.0.Movie.2024.1080p.WEB-DL", "movie", "AAC2.0.Movie.2024.1080p.WEB-DL", []),
  makeCase(
    "Movie.1999.Special.2020.EAC3D.1080p.WEB-DL",
    "movie",
    "Movie.1999.Special.2020.EAC3.5.1.1080p.WEB-DL",
    ["EAC3D→EAC3", "+5.1"],
  ),
  // ---- Release group suffix is never rewritten ----
  makeCase("Movie.2024.1080p.x264-EAC3D", "movie", "Movie.2024.1080p.x264-EAC3D", []),
  makeCase("Movie.2024.1080p.x264-AAC2.0", "movie", "Movie.2024.1080p.x264-AAC2.0", []),
  // ---- Already parseable forms are left byte-identical ----
  makeCase("Movie.2024.1080p.BluRay.x264-GROUP", "movie", "Movie.2024.1080p.BluRay.x264-GROUP", []),
  makeCase(
    "Movie.2024.1080p.WEB-DL.DDP5.1.H.264-GRP",
    "movie",
    "Movie.2024.1080p.WEB-DL.DDP5.1.H.264-GRP",
    [],
  ),
  makeCase(
    "Movie.2024.1080p.WEB-DL.DD5.1.H264-GRP",
    "movie",
    "Movie.2024.1080p.WEB-DL.DD5.1.H264-GRP",
    [],
  ),
  makeCase(
    "Movie.2024.1080p.WEB-DL.DD+5.1.H264-GRP",
    "movie",
    "Movie.2024.1080p.WEB-DL.DD+5.1.H264-GRP",
    [],
  ),
  makeCase(
    "Movie.2024.1080p.WEB-DL.DD5 1.x264-GRP",
    "movie",
    "Movie.2024.1080p.WEB-DL.DD5 1.x264-GRP",
    [],
  ),
  makeCase(
    "Movie.2024.1080p.WEB-DL.EAC3.5.1.H264-GRP",
    "movie",
    "Movie.2024.1080p.WEB-DL.EAC3.5.1.H264-GRP",
    [],
  ),
  makeCase(
    "Movie.2024.1080p.WEB-DL.DTS.5.1.H264-GRP",
    "movie",
    "Movie.2024.1080p.WEB-DL.DTS.5.1.H264-GRP",
    [],
  ),
  makeCase(
    "Movie.2024.1080p.WEB-DL.AAC.5.1.H264-GRP",
    "movie",
    "Movie.2024.1080p.WEB-DL.AAC.5.1.H264-GRP",
    [],
  ),
  makeCase(
    "Movie.2024.1080p.BluRay.TrueHD.7.1.x264-GRP",
    "movie",
    "Movie.2024.1080p.BluRay.TrueHD.7.1.x264-GRP",
    [],
  ),
  makeCase(
    "Movie.2024.1080p.BluRay.DTS-HD.MA.7.1.x264-GRP",
    "movie",
    "Movie.2024.1080p.BluRay.DTS-HD.MA.7.1.x264-GRP",
    [],
  ),
  makeCase(
    "Show.S01E01.1080p.WEB-DL.DD5.1.H.264-NTb",
    "tv",
    "Show.S01E01.1080p.WEB-DL.DD5.1.H.264-NTb",
    [],
  ),
  makeCase(
    "Show.S01E01.1080p.WEB-DL.DDP5.1.H.264-NTb",
    "tv",
    "Show.S01E01.1080p.WEB-DL.DDP5.1.H.264-NTb",
    [],
  ),
  makeCase(
    "Movie.2024.1080p.WEBRip.AAC.2.0.H264-GRP",
    "movie",
    "Movie.2024.1080p.WEBRip.AAC.2.0.H264-GRP",
    [],
  ),
  makeCase("Movie.2024.1080p.WEB-DL.AAC2", "movie", "Movie.2024.1080p.WEB-DL.AAC2", []),
  makeCase(
    "Movie.2024.2160p.WEB-DL.DOVI.H265-GRP",
    "movie",
    "Movie.2024.2160p.WEB-DL.DOVI.H265-GRP",
    [],
  ),
  makeCase(
    "Movie.2024.2160p.WEB-DL.Dolby.Vision.H265-GRP",
    "movie",
    "Movie.2024.2160p.WEB-DL.Dolby.Vision.H265-GRP",
    [],
  ),
  makeCase(
    "Movie.2024.2160p.WEB-DL.HDR10PLUS.HEVC-GRP",
    "movie",
    "Movie.2024.2160p.WEB-DL.HDR10PLUS.HEVC-GRP",
    [],
  ),
  makeCase(
    "Movie.2024.2160p.WEB-DL.HDR10+.HEVC-GRP",
    "movie",
    "Movie.2024.2160p.WEB-DL.HDR10+.HEVC-GRP",
    [],
  ),
  makeCase(
    "Movie.2024.2160p.WEB-DL.HDR10-PLUS.HEVC-GRP",
    "movie",
    "Movie.2024.2160p.WEB-DL.HDR10-PLUS.HEVC-GRP",
    [],
  ),
  makeCase(
    "Movie.2024.2160p.WEB-DL.HEVC10.H265-GRP",
    "movie",
    "Movie.2024.2160p.WEB-DL.HEVC10.H265-GRP",
    [],
  ),
  makeCase(
    "Movie.2024.2160p.WEB-DL.HEVC.10bit.H265-GRP",
    "movie",
    "Movie.2024.2160p.WEB-DL.HEVC.10bit.H265-GRP",
    [],
  ),
  makeCase(
    "Movie.2024.1080p.WEB-DL.AVC.H264-GRP",
    "movie",
    "Movie.2024.1080p.WEB-DL.AVC.H264-GRP",
    [],
  ),
  makeCase(
    "Movie.2024.1080p.WEB-DL.VC-1.XVID-GRP",
    "movie",
    "Movie.2024.1080p.WEB-DL.VC-1.XVID-GRP",
    [],
  ),
  makeCase(
    "Movie.2024.1080p.BLURAY.REMUX.H264-GRP",
    "movie",
    "Movie.2024.1080p.BLURAY.REMUX.H264-GRP",
    [],
  ),
  makeCase("Movie.2024.1080p.BDRip.x264-GRP", "movie", "Movie.2024.1080p.BDRip.x264-GRP", []),
  makeCase("Movie.2024.1080p.HDTV.x264-GRP", "movie", "Movie.2024.1080p.HDTV.x264-GRP", []),
  makeCase(
    "Movie.2024.2160p.UHD.BluRay.x265-GRP",
    "movie",
    "Movie.2024.2160p.UHD.BluRay.x265-GRP",
    [],
  ),
  makeCase("Show.S01E01.German.DL.1080p.WEB-DL", "tv", "Show.S01E01.German.DL.1080p.WEB-DL", []),
  makeCase("Movie.2024.German.1080p.WEB-DL.DL", "movie", "Movie.2024.German.1080p.WEB-DL.DL", []),
  makeCase(
    "Movie.2024.1080p.WEB-DL.MPEG-4.H264-GRP",
    "movie",
    "Movie.2024.1080p.WEB-DL.MPEG-4.H264-GRP",
    [],
  ),
];

for (const entry of CASES) {
  test(`normaliseTitle ${entry.kind}: ${entry.title}`, () => {
    const result = normaliseTitle(entry.title, entry.kind);
    expect(result.title).toBe(entry.expected);
    expect(result.changed).toBe(entry.expected !== entry.title);
    expect(result.rewrites).toEqual(entry.rewrites);
  });
}

test("normaliseTitle fixture corpus covers at least 40 titles", () => {
  expect(CASES.length).toBeGreaterThanOrEqual(40);
});

test("normaliseTitle leaves unchanged titles object-equal with no rewrites", () => {
  const title = "Movie.2024.1080p.WEB-DL.DDP5.1.H.264-GRP";
  const result = normaliseTitle(title, "movie");
  expect(result).toEqual({ title, changed: false, rewrites: [] });
});

test("Breaking Bad example rewrites EAC3D into delimiter-separated AIOStreams tokens", () => {
  const input = "Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K";
  const result = normaliseTitle(input, "tv");
  expect(result.changed).toBe(true);
  expect(result.title).toBe("Breaking.Bad.S01E01.German.EAC3.5.1.DL.2160p.WEB.SDR.HEVC-NIMA4K");
  expect(result.rewrites).toEqual(["EAC3D→EAC3", "+5.1"]);
  // AIOStreams is AGPL-3.0; its regexes are NOT copied into this MIT repo.
  // These assertions pin the documented delimiter-surrounded canonical tokens
  // that AIOStreams' parser regexes accept: EAC3 (DD+ audio tag) and 5.1
  // (audio channel), each followed/preceded by a delimiter.
  const boundary = "[\\s._\\-()\\[\\],]";
  expect(new RegExp(`(?:^|${boundary})EAC3(?=$|${boundary})`, "u").test(result.title)).toBe(true);
  expect(new RegExp(`(?:^|${boundary})5\\.1(?=$|${boundary})`, "u").test(result.title)).toBe(true);
  // Original unparseable glued token is gone.
  expect(result.title).not.toContain("EAC3D");
  // Untouched anchor, language, source, codec and release-group text.
  expect(result.title.startsWith("Breaking.Bad.S01E01.German.")).toBe(true);
  expect(result.title.endsWith(".DL.2160p.WEB.SDR.HEVC-NIMA4K")).toBe(true);
});

test("normalised attached-channel tokens are delimiter-separated for AIOStreams", () => {
  const result = normaliseTitle("Movie.2024.1080p.WEB-DL.AAC2.0.H264-GRP", "movie");
  expect(result.title).toBe("Movie.2024.1080p.WEB-DL.AAC.2.0.H264-GRP");
  const boundary = "[\\s._\\-()\\[\\],]";
  expect(new RegExp(`(?:^|${boundary})AAC(?=$|${boundary})`, "u").test(result.title)).toBe(true);
  expect(new RegExp(`(?:^|${boundary})2\\.0(?=$|${boundary})`, "u").test(result.title)).toBe(true);
});

test("normaliseTitle does not rewrite tokens for a differently anchored kind", () => {
  // Movie kind treats the last year as anchor; TV kind treats S01E01 as anchor.
  expect(normaliseTitle("EAC3D.Movie.2024.1080p", "movie").changed).toBe(false);
  expect(normaliseTitle("EAC3D.Movie.2024.1080p", "tv").changed).toBe(true);
  const episodeBeforeYear = "Show.S01E01.2024.EAC3D.1080p";
  expect(normaliseTitle(episodeBeforeYear, "tv").title).toBe("Show.S01E01.2024.EAC3.5.1.1080p");
  expect(normaliseTitle(episodeBeforeYear, "tv").rewrites).toEqual(["EAC3D→EAC3", "+5.1"]);
});
