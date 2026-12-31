import { expect, test } from "bun:test";
import {
  DL_LANGUAGES,
  hasEpisodeAnchor,
  type InferredLanguages,
  inferLanguages,
  MEDIA_KIND_TOKENS,
  type MediaKind,
  resolveMediaKind,
} from "./language";

type Confidence = InferredLanguages["confidence"];

interface Case {
  title: string;
  kind: MediaKind;
  expected: InferredLanguages;
}

function makeCase(
  title: string,
  kind: MediaKind,
  audio: string[],
  subs: string[],
  confidence: Confidence,
  matched: string[],
): Case {
  return {
    title,
    kind,
    expected: { audio, subs, confidence, matched, source: "regex" },
  };
}

function abstain(title: string, kind: MediaKind = "movie"): Case {
  return makeCase(title, kind, [], [], "none", []);
}

const CASES: Case[] = [
  // ---- Unmarked titles, ambiguity, false-positive guards ----
  abstain("Movie.2024.1080p.BluRay.x264-GROUP"),
  abstain("Movie.2024.1080p.WEB-DL.DDP5.1.H.264-GRP"),
  abstain("Movie.2024.MULTI.1080p"),
  abstain("Movie.2024.MULTi.1080p"),
  abstain("Movie.2024.ML.1080p"),
  abstain("Movie.2024.DL.1080p"),
  abstain("Movie.2024.Dual.Audio.1080p"),
  abstain("Movie.2024.Original.1080p"),
  abstain("Movie.2024.ORIG.1080p"),
  abstain("Movie.2024.Orig.1080p"),
  abstain("Movie.2024.VO.1080p"),
  abstain("Movie.2024.VOST.1080p"),
  abstain("Movie.2024.SUBFORCED.1080p"),
  abstain("Movie.2024.1080p.x264-DUB"),
  abstain("Movie.2024.Sub.1080p"),
  abstain("Movie.2024.Space.1080p"),
  abstain("Movie.2024.Design.1080p"),
  abstain("Movie.2024.Police.1080p"),
  abstain("Movie.2024.Russia.1080p"),
  abstain("Movie.2024.Germany.1080p"),
  abstain("Show.S01E14.Germany.HDTV.x264", "tv"),
  abstain("The.Italian.Job.2003.1080p.BluRay.x264"),
  abstain("Movie.2024.de.1080p"),
  abstain("Movie.2024.Pl.1080p"),
  abstain("Movie.2024.DTS.ES.1080p"),
  abstain("Movie.2024.HD.1080p.5.1"),
  abstain("Show.S01E01.EN.1080p", "tv"),
  abstain("Show.S01E01.tel.1080p", "tv"),
  abstain(
    "The.Sopranos.S02E11.House.Arrest.1080p.DTS-HD.MA.5.1.AVC.REMUX-FraMeSToR-AsRequested",
    "tv",
  ),

  // ---- P0 explicit audio markers ----
  makeCase("Movie.2024.GERMAN.DL.1080p", "movie", ["German", "English"], [], "high", ["GERMAN.DL"]),
  makeCase("Movie.2024.German.DL.2160p.WEB-DL", "movie", ["German", "English"], [], "high", [
    "GERMAN.DL",
  ]),
  makeCase("Movie.2024.Ger.DL.1080p", "movie", ["German", "English"], [], "high", ["GER.DL"]),
  makeCase("Movie.2024.Ger.Dub.1080p", "movie", ["German"], [], "high", ["GER.DUB"]),
  makeCase("Movie.2024.GERMAN.DUBBED.1080p", "movie", ["German"], [], "high", ["GERMAN.DUBBED"]),
  makeCase("Movie.2024.GERMAN.DUB.1080p", "movie", ["German"], [], "high", ["GERMAN.DUB"]),
  makeCase("Movie.2024.DUBBED.1080p", "movie", ["Dubbed"], [], "high", ["DUBBED"]),
  makeCase("Movie.2024.PLDUB.1080p", "movie", ["Polish"], [], "high", ["PLDUB"]),
  makeCase("Movie.2024.HUNDUB.1080p", "movie", ["Hungarian"], [], "high", ["HUNDUB"]),
  makeCase("Movie.2024.RODUBBED.1080p", "movie", ["Romanian"], [], "high", ["RODUBBED"]),
  makeCase("Movie.2024.HEBDUB.1080p", "movie", ["Hebrew"], [], "high", ["HEBDUB"]),
  makeCase("Movie.2024.BGAUDIO.1080p", "movie", ["Bulgarian"], [], "high", ["BGAUDIO"]),
  makeCase("Movie.2024.JAPANESE.AUDIO.1080p", "movie", ["Japanese"], [], "high", [
    "JAPANESE.AUDIO",
  ]),
  makeCase("Movie.2024.videomann.1080p", "movie", ["German"], [], "high", ["VIDEOMANN"]),
  makeCase("Movie.2024.SwissGerman.1080p", "movie", ["German"], [], "high", ["SWISSGERMAN"]),
  makeCase("Movie.2024.Dublado.1080p", "movie", ["Portuguese (Brazil)"], [], "high", ["DUBLADO"]),
  makeCase("Movie.2024.Brazilian.1080p", "movie", ["Portuguese (Brazil)"], [], "high", [
    "BRAZILIAN",
  ]),
  makeCase("Movie.2024.pt-BR.1080p", "movie", ["Portuguese (Brazil)"], [], "high", ["PT-BR"]),
  makeCase("Movie.2024.PT-BR.1080p", "movie", ["Portuguese (Brazil)"], [], "high", ["PT-BR"]),
  makeCase("Movie.2024.latino.1080p", "movie", ["Latino"], [], "high", ["LATINO"]),
  makeCase("Movie.2024.Castilian.1080p", "movie", ["Spanish"], [], "high", ["CASTILIAN"]),
  makeCase("Movie.2024.Castellano.1080p", "movie", ["Spanish"], [], "high", ["CASTELLANO"]),
  makeCase("Movie.2024.Spanish.(Latino).1080p", "movie", ["Latino"], [], "high", ["LATINO"]),
  makeCase("Movie.2024.TrueFrench.1080p", "movie", ["French"], [], "high", ["TRUEFRENCH"]),
  makeCase("Movie.2024.VFF.1080p", "movie", ["French"], [], "high", ["VFF"]),
  makeCase("Movie.2024.VFQ.1080p", "movie", ["French"], [], "high", ["VFQ"]),
  makeCase("Movie.2024.VF2.1080p", "movie", ["French"], [], "high", ["VF2"]),
  makeCase("Movie.2024.VFI.1080p", "movie", ["French"], [], "high", ["VFI"]),

  // ---- Subtitle markers never count as audio ----
  makeCase("Movie.2024.Ger.Eng.Sub.1080p", "movie", [], ["German", "English"], "high", [
    "GER",
    "ENG",
    "SUB",
  ]),
  makeCase("Movie.2024.German.Sub.1080p", "movie", [], ["German"], "high", ["GERMAN", "SUB"]),
  makeCase("Movie.2024.Eng.Subs.1080p", "movie", [], ["English"], "high", ["ENG", "SUBS"]),
  makeCase(
    "Movie.2024.English.German.Subtitles.1080p",
    "movie",
    [],
    ["English", "German"],
    "high",
    ["ENGLISH", "GERMAN", "SUBTITLES"],
  ),
  makeCase("Movie.2024.Eng.Sub.Forced.1080p", "movie", [], ["English"], "high", ["ENG", "SUB"]),
  makeCase("Movie.2024.Eng.SUBFORCED.1080p", "movie", [], ["English"], "high", [
    "ENG",
    "SUBFORCED",
  ]),
  makeCase("Movie.2024.German.Hardsub.1080p", "movie", [], ["German"], "high", [
    "GERMAN",
    "HARDSUB",
  ]),
  makeCase("Movie.2024.English.Fansub.1080p", "movie", [], ["English"], "high", [
    "ENGLISH",
    "FANSUB",
  ]),
  makeCase("Movie.2024.Eng.Esub.1080p", "movie", [], ["English"], "high", ["ENG", "ESUB"]),
  makeCase("Movie.2024.Eng.Esubs.1080p", "movie", [], ["English"], "high", ["ENG", "ESUBS"]),
  makeCase("Movie.2024.Portuguese.Legendado.1080p", "movie", [], ["Portuguese"], "high", [
    "PORTUGUESE",
    "LEGENDADO",
  ]),
  makeCase("Movie.2024.Portuguese.Legenda.1080p", "movie", [], ["Portuguese"], "high", [
    "PORTUGUESE",
    "LEGENDA",
  ]),
  makeCase("Movie.2024.VOSTFR.1080p", "movie", [], ["French"], "high", ["VOSTFR"]),
  makeCase("Movie.2024.SUBFRENCH.1080p", "movie", [], ["French"], "high", ["SUBFRENCH"]),
  makeCase("Movie.2024.VOST.Eng.1080p", "movie", [], ["English"], "high", ["VOST.ENG"]),

  // ---- Bare language tokens: full names and codes ----
  makeCase("Movie.2024.English.1080p", "movie", ["English"], [], "high", ["ENGLISH"]),
  makeCase("Movie.2024.Eng.1080p", "movie", ["English"], [], "high", ["ENG"]),
  makeCase("Movie.2024.ENG.1080p", "movie", ["English"], [], "high", ["ENG"]),
  makeCase("Movie.2024.German.1080p", "movie", ["German"], [], "high", ["GERMAN"]),
  makeCase("Movie.2024.Deutsch.1080p", "movie", ["German"], [], "high", ["DEUTSCH"]),
  makeCase("Movie.2024.Ger.1080p", "movie", ["German"], [], "high", ["GER"]),
  makeCase("Movie.2024.DE.1080p", "movie", ["German"], [], "high", ["DE"]),
  makeCase("Movie.2024.French.1080p", "movie", ["French"], [], "high", ["FRENCH"]),
  makeCase("Movie.2024.FRE.1080p", "movie", ["French"], [], "high", ["FRE"]),
  makeCase("Movie.2024.FRA.1080p", "movie", ["French"], [], "high", ["FRA"]),
  makeCase("Movie.2024.Italian.1080p", "movie", ["Italian"], [], "high", ["ITALIAN"]),
  makeCase("Movie.2024.ITA.1080p", "movie", ["Italian"], [], "high", ["ITA"]),
  makeCase("Movie.2024.Spanish.1080p", "movie", ["Spanish"], [], "high", ["SPANISH"]),
  makeCase("Movie.2024.Español.1080p", "movie", ["Spanish"], [], "high", ["ESPAÑOL"]),
  makeCase("Movie.2024.Espanol.1080p", "movie", ["Spanish"], [], "high", ["ESPANOL"]),
  makeCase("Movie.2024.ESP.1080p", "movie", ["Spanish"], [], "high", ["ESP"]),
  makeCase("Movie.2024.Japanese.1080p", "movie", ["Japanese"], [], "high", ["JAPANESE"]),
  makeCase("Movie.2024.JAP.1080p", "movie", ["Japanese"], [], "high", ["JAP"]),
  makeCase("Movie.2024.JPN.1080p", "movie", ["Japanese"], [], "high", ["JPN"]),
  makeCase("Movie.2024.(JA).1080p", "movie", ["Japanese"], [], "high", ["JA"]),
  makeCase("Movie.2024.Korean.1080p", "movie", ["Korean"], [], "high", ["KOREAN"]),
  makeCase("Movie.2024.KOR.1080p", "movie", ["Korean"], [], "high", ["KOR"]),
  makeCase("Movie.2024.Chinese.1080p", "movie", ["Chinese"], [], "high", ["CHINESE"]),
  makeCase("Movie.2024.CHI.1080p", "movie", ["Chinese"], [], "high", ["CHI"]),
  makeCase("Movie.2024.CHS.1080p", "movie", ["Chinese"], [], "high", ["CHS"]),
  makeCase("Movie.2024.CHT.1080p", "movie", ["Chinese"], [], "high", ["CHT"]),
  makeCase("Movie.2024.BIG5.1080p", "movie", ["Chinese"], [], "high", ["BIG5"]),
  makeCase("Movie.2024.Polish.1080p", "movie", ["Polish"], [], "high", ["POLISH"]),
  makeCase("Movie.2024.POL.1080p", "movie", ["Polish"], [], "high", ["POL"]),
  makeCase("Movie.2024.PL.1080p", "movie", ["Polish"], [], "high", ["PL"]),
  makeCase("Movie.2024.LEK.1080p", "movie", ["Polish"], [], "high", ["LEK"]),
  makeCase("Movie.2024.PL-LEK.1080p", "movie", ["Polish"], [], "high", ["PL", "LEK"]),
  makeCase("Movie.2024.Hungarian.1080p", "movie", ["Hungarian"], [], "high", ["HUNGARIAN"]),
  makeCase("Movie.2024.HUN.1080p", "movie", ["Hungarian"], [], "high", ["HUN"]),
  makeCase("Movie.2024.Czech.1080p", "movie", ["Czech"], [], "high", ["CZECH"]),
  makeCase("Movie.2024.CZE.1080p", "movie", ["Czech"], [], "high", ["CZE"]),
  makeCase("Movie.2024.CZ.1080p", "movie", ["Czech"], [], "high", ["CZ"]),
  makeCase("Movie.2024.Slovak.1080p", "movie", ["Slovak"], [], "high", ["SLOVAK"]),
  makeCase("Movie.2024.SLK.1080p", "movie", ["Slovak"], [], "high", ["SLK"]),
  makeCase("Movie.2024.SK.1080p", "movie", ["Slovak"], [], "high", ["SK"]),
  makeCase("Movie.2024.Bulgarian.1080p", "movie", ["Bulgarian"], [], "high", ["BULGARIAN"]),
  makeCase("Movie.2024.BUL.1080p", "movie", ["Bulgarian"], [], "high", ["BUL"]),
  makeCase("Movie.2024.BG.1080p", "movie", ["Bulgarian"], [], "high", ["BG"]),
  makeCase("Movie.2024.Russian.1080p", "movie", ["Russian"], [], "high", ["RUSSIAN"]),
  makeCase("Movie.2024.RUS.1080p", "movie", ["Russian"], [], "high", ["RUS"]),
  makeCase("Movie.2024.Ukrainian.1080p", "movie", ["Ukrainian"], [], "high", ["UKRAINIAN"]),
  makeCase("Movie.2024.UKR.1080p", "movie", ["Ukrainian"], [], "high", ["UKR"]),
  makeCase("Movie.2024.UA.1080p", "movie", ["Ukrainian"], [], "high", ["UA"]),
  makeCase("Movie.2024.LT.1080p", "movie", ["Lithuanian"], [], "high", ["LT"]),
  makeCase("Movie.2024.Romanian.1080p", "movie", ["Romanian"], [], "high", ["ROMANIAN"]),
  makeCase("Movie.2024.ROM.1080p", "movie", ["Romanian"], [], "high", ["ROM"]),
  makeCase("Movie.2024.Greek.1080p", "movie", ["Greek"], [], "high", ["GREEK"]),
  makeCase("Movie.2024.GRE.1080p", "movie", ["Greek"], [], "high", ["GRE"]),
  makeCase("Movie.2024.Hebrew.1080p", "movie", ["Hebrew"], [], "high", ["HEBREW"]),
  makeCase("Movie.2024.HEB.1080p", "movie", ["Hebrew"], [], "high", ["HEB"]),
  makeCase("Movie.2024.Turkish.1080p", "movie", ["Turkish"], [], "high", ["TURKISH"]),
  makeCase("Movie.2024.TUR.1080p", "movie", ["Turkish"], [], "high", ["TUR"]),
  makeCase("Movie.2024.Thai.1080p", "movie", ["Thai"], [], "high", ["THAI"]),
  makeCase("Movie.2024.THA.1080p", "movie", ["Thai"], [], "high", ["THA"]),
  makeCase("Movie.2024.Vietnamese.1080p", "movie", ["Vietnamese"], [], "high", ["VIETNAMESE"]),
  makeCase("Movie.2024.VIE.1080p", "movie", ["Vietnamese"], [], "high", ["VIE"]),
  makeCase("Movie.2024.Dutch.1080p", "movie", ["Dutch"], [], "high", ["DUTCH"]),
  makeCase("Movie.2024.NLD.1080p", "movie", ["Dutch"], [], "high", ["NLD"]),
  makeCase("Movie.2024.Danish.1080p", "movie", ["Danish"], [], "high", ["DANISH"]),
  makeCase("Movie.2024.DAN.1080p", "movie", ["Danish"], [], "high", ["DAN"]),
  makeCase("Movie.2024.Swedish.1080p", "movie", ["Swedish"], [], "high", ["SWEDISH"]),
  makeCase("Movie.2024.SWE.1080p", "movie", ["Swedish"], [], "high", ["SWE"]),
  makeCase("Movie.2024.Norwegian.1080p", "movie", ["Norwegian"], [], "high", ["NORWEGIAN"]),
  makeCase("Movie.2024.NOR.1080p", "movie", ["Norwegian"], [], "high", ["NOR"]),
  makeCase("Movie.2024.Finnish.1080p", "movie", ["Finnish"], [], "high", ["FINNISH"]),
  makeCase("Movie.2024.FIN.1080p", "movie", ["Finnish"], [], "high", ["FIN"]),
  makeCase("Movie.2024.Portuguese.1080p", "movie", ["Portuguese"], [], "high", ["PORTUGUESE"]),
  makeCase("Movie.2024.POR.1080p", "movie", ["Portuguese"], [], "high", ["POR"]),
  makeCase("Movie.2024.Hindi.1080p", "movie", ["Hindi"], [], "high", ["HINDI"]),
  makeCase("Movie.2024.HIN.1080p", "movie", ["Hindi"], [], "high", ["HIN"]),
  makeCase("Movie.2024.Malayalam.1080p", "movie", ["Malayalam"], [], "high", ["MALAYALAM"]),
  makeCase("Movie.2024.MAL.1080p", "movie", ["Malayalam"], [], "high", ["MAL"]),
  makeCase("Movie.2024.Telugu.1080p", "movie", ["Telugu"], [], "high", ["TELUGU"]),
  makeCase("Movie.2024.TEL.1080p", "movie", ["Telugu"], [], "high", ["TEL"]),
  makeCase("Movie.2024.tel.1080p", "movie", ["Telugu"], [], "high", ["TEL"]),
  makeCase("Show.S01E01.TEL.1080p", "tv", ["Telugu"], [], "high", ["TEL"]),
  makeCase("Movie.2024.Tamil.1080p", "movie", ["Tamil"], [], "high", ["TAMIL"]),
  makeCase("Movie.2024.TAM.1080p", "movie", ["Tamil"], [], "high", ["TAM"]),

  // ---- Multi-language lists ----
  makeCase("Movie.2024.ENG-ITA-FRA.1080p", "movie", ["English", "Italian", "French"], [], "high", [
    "ENG",
    "ITA",
    "FRA",
  ]),
  makeCase("Movie.2024.ENG.GER.1080p", "movie", ["English", "German"], [], "high", ["ENG", "GER"]),
  makeCase("Movie.2024.English.German.1080p", "movie", ["English", "German"], [], "high", [
    "ENGLISH",
    "GERMAN",
  ]),

  // ---- Non-adjacent dual-language markers ----
  abstain("Movie.2024.1080p.WEB-DL"),
  abstain("Movie.2024.1080p.WEB-DL.DL"),
  abstain("German.Show.2024.1080p.DL"),
  abstain("German.Show.2024.1080p.ML"),
  makeCase(
    "Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K",
    "tv",
    ["German", "English"],
    [],
    "high",
    ["GERMAN", "DL(non-adjacent)"],
  ),
  makeCase(
    "Show.S01E02.German.1080p.DL.2160p.WEB.SDR.HEVC",
    "tv",
    ["German", "English"],
    [],
    "high",
    ["GERMAN", "DL(non-adjacent)"],
  ),
  makeCase("Movie.2024.French.1080p.WEB-DL.DL", "movie", ["French", "English"], [], "high", [
    "FRENCH",
    "DL(non-adjacent)",
  ]),
  makeCase("Movie.2024.Italian.1080p.WEB-DL.DL", "movie", ["Italian", "English"], [], "high", [
    "ITALIAN",
    "DL(non-adjacent)",
  ]),
  makeCase("Movie.2024.Spanish.1080p.DL", "movie", ["Spanish", "English"], [], "high", [
    "SPANISH",
    "DL(non-adjacent)",
  ]),
  makeCase("Movie.2024.Polish.1080p.DL", "movie", ["Polish", "English"], [], "high", [
    "POLISH",
    "DL(non-adjacent)",
  ]),
  makeCase("Movie.2024.German.1080p.WEB-DL", "movie", ["German"], [], "high", ["GERMAN"]),
  makeCase("Movie.2024.German.1080p.ML", "movie", ["German"], [], "high", ["GERMAN"]),
  makeCase("Movie.2024.Russian.1080p.DL", "movie", ["Russian"], [], "high", ["RUSSIAN"]),
  makeCase("Movie.2024.English.German.1080p.DL", "movie", ["English", "German"], [], "high", [
    "ENGLISH",
    "GERMAN",
  ]),
  makeCase("Movie.2024.German.French.1080p.DL", "movie", ["German", "French"], [], "high", [
    "GERMAN",
    "FRENCH",
  ]),
  makeCase("Movie.2024.German.1080p.BluRay.x264-DL", "movie", ["German"], [], "high", ["GERMAN"]),
  makeCase("French.1080p.WEB-DL.DL", "movie", ["French", "English"], [], "medium", [
    "FRENCH",
    "DL(non-adjacent)",
  ]),

  // ---- Dual Audio with an explicit bracketed language ----
  makeCase("Movie.2024.Hindi.5.1.Dual.Audio", "movie", ["Hindi"], [], "high", ["HINDI"]),
  makeCase("Movie.2024.Dual.Audio.[Hindi.5.1]", "movie", ["Hindi"], [], "high", ["HINDI"]),

  // ---- Movie-only tokens and anchor rules ----
  makeCase("Movie.2024.EN.1080p", "movie", ["English"], [], "high", ["EN"]),
  makeCase("Movie.2024.ES.1080p", "movie", ["Spanish"], [], "high", ["ES"]),
  makeCase("Movie.German.DL.1080p", "movie", ["German", "English"], [], "medium", ["GERMAN.DL"]),
  makeCase("Show.German.DL.1080p", "tv", ["German", "English"], [], "medium", ["GERMAN.DL"]),
  makeCase("Movie.2024.German.DL.AsRequested", "movie", ["German", "English"], [], "high", [
    "GERMAN.DL",
  ]),

  // ---- TV anchors (SxxExx and 1x19) ----
  makeCase("Show.1x19.ita.720p", "tv", ["Italian"], [], "high", ["ITA"]),
  makeCase("Show.S01E02.German.DL.1080p", "tv", ["German", "English"], [], "high", ["GERMAN.DL"]),
  makeCase("Show.S03E07.Episode.Title.1080p.WEB-DL", "tv", [], [], "none", []),
];

for (const entry of CASES) {
  test(`inferLanguages ${entry.kind}: ${entry.title}`, () => {
    expect(inferLanguages(entry.title, entry.kind)).toEqual(entry.expected);
  });
}

test("fixture corpus covers at least 80 titles", () => {
  expect(CASES.length).toBeGreaterThanOrEqual(80);
});

test("resolveMediaKind uses explicit kind or derives tv from episode anchors and movie otherwise", () => {
  expect(resolveMediaKind("movie", "Show.S01E01.1080p")).toBe("movie");
  expect(resolveMediaKind("tv", "Movie.2024.1080p")).toBe("tv");
  expect(resolveMediaKind("auto", "Show.S01E01.1080p")).toBe("tv");
  expect(resolveMediaKind("auto", "Show.1x19.ita.720p")).toBe("tv");
  expect(resolveMediaKind("auto", "Movie.2024.1080p")).toBe("movie");
  expect(resolveMediaKind(undefined, "Movie.2024.1080p")).toBe("movie");
  expect(hasEpisodeAnchor("Show.S01E01")).toBe(true);
  expect(hasEpisodeAnchor("Show.1x19.ita.720p")).toBe(true);
  expect(hasEpisodeAnchor("Movie.2024.1080p")).toBe(false);
  expect(hasEpisodeAnchor("Movie.1920x1080.1080p")).toBe(false);
});

test("MEDIA_KIND_TOKENS exposes movie-only Radarr-style additions", () => {
  expect(MEDIA_KIND_TOKENS.tv).toEqual([]);
  const movieTokens = MEDIA_KIND_TOKENS.movie.map((rule) => rule.token);
  expect(movieTokens).toEqual(["EN", "ES", "VO", "tel"]);
  expect(MEDIA_KIND_TOKENS.movie.find((rule) => rule.token === "VO")?.ambiguous).toBe(true);
});

test("DL_LANGUAGES is the conservative scene dual-language set", () => {
  expect([...DL_LANGUAGES].sort()).toEqual(["French", "German", "Italian", "Polish", "Spanish"]);
});
