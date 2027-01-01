import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  buildEasynewsNzbForm,
  buildEasynewsQuery,
  createEasynewsClient,
  EASYNEWS_SERVICE_ORIGIN,
  EasynewsError,
  type EasynewsFetch,
  EasynewsResponseError,
  easynewsItemTitle,
  parseEasynewsSearchResponse,
  titleMatchesEpisode,
} from "./easynews";
import { createAggregatorMetrics, createRegistry } from "./metrics";

const SEARCH_FIXTURE_TEXT = readFileSync(
  new URL("./fixtures/easynews-search.json", import.meta.url),
  "utf8",
);
const NZB_FIXTURE_TEXT = readFileSync(
  new URL("./fixtures/easynews-nzb.xml", import.meta.url),
  "utf8",
);

function cloneSearchFixture(): Record<string, unknown> {
  return JSON.parse(SEARCH_FIXTURE_TEXT) as Record<string, unknown>;
}

function fixtureRows(document: Record<string, unknown>): Array<Record<string, unknown>> {
  return document.data as Array<Record<string, unknown>>;
}

interface CapturedRequest {
  url: URL;
  init: RequestInit;
}

function capturingFetch(
  responseText: string,
  contentType: string,
  status = 200,
): { fetch: EasynewsFetch; requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = [];
  const fetchImpl: EasynewsFetch = async (url, init) => {
    requests.push({ url, init });
    return new Response(responseText, {
      status,
      headers: { "content-type": contentType },
    });
  };
  return { fetch: fetchImpl, requests };
}

test("search request sends the confirmed query parameters and Basic auth to EasyNews only", async () => {
  const { fetch, requests } = capturingFetch(SEARCH_FIXTURE_TEXT, "text/html; charset=utf-8");
  const client = createEasynewsClient({
    username: "fixture-user",
    password: "fixture-pass",
    fetch,
  });

  const parsed = await client.search({
    query: "Placeholder Query",
    pageSize: 50,
    page: 2,
    timeoutMs: 1000,
  });

  expect(requests).toHaveLength(1);
  const { url, init } = requests[0];
  expect(url.origin).toBe(EASYNEWS_SERVICE_ORIGIN);
  expect(url.pathname).toBe("/2.0/search/solr-search/advanced");
  const params = Object.fromEntries(url.searchParams.entries());
  expect(params).toEqual({
    fly: "2",
    sb: "1",
    st: "adv",
    safeO: "0",
    u: "1",
    gx: "1",
    "fty[]": "VIDEO",
    s1: "relevance",
    s1d: "-",
    s2: "dsize",
    s2d: "-",
    s3: "dtime",
    s3d: "-",
    pby: "50",
    pno: "2",
    gps: "Placeholder Query",
  });
  expect(params.fil).toBeUndefined();
  expect(init.method).toBe("GET");
  const headers = init.headers as Record<string, string>;
  expect(headers.Authorization).toBe(
    `Basic ${Buffer.from("fixture-user:fixture-pass", "utf8").toString("base64")}`,
  );

  // The fixture response is labelled text/html but its body is JSON; it must
  // still parse as JSON.
  expect(parsed.results).toBe(3);
  expect(parsed.numPages).toBe(1);
  expect(parsed.rawCount).toBe(3);
  expect(parsed.droppedRows).toBe(0);
  expect(parsed.rows).toHaveLength(3);
  const firstRow = parsed.rows[0];
  expect(firstRow.hash).toHaveLength(45);
  expect(firstRow.extension).toBe(".mkv");
  expect(firstRow.subject).toContain("S01E02");
  expect(firstRow.sig).toHaveLength(122);
  expect(firstRow.filename).toHaveLength(140);
  expect(firstRow.filenameSource).toBe("service");
  expect(firstRow.sizeBytes).toBeGreaterThan(0);
  expect(firstRow.pubDate).toBe(new Date((firstRow.timestamp ?? 0) * 1000).toISOString());
});

test("file-name search mode sends fil and never gps", async () => {
  const { fetch, requests } = capturingFetch(SEARCH_FIXTURE_TEXT, "text/html; charset=utf-8");
  const client = createEasynewsClient({
    username: "fixture-user",
    password: "fixture-pass",
    fetch,
  });

  await client.search({
    query: "Placeholder.Show.S01E02",
    mode: "fil",
    pageSize: 100,
    page: 1,
    timeoutMs: 1000,
  });

  expect(requests).toHaveLength(1);
  const params = requests[0].url.searchParams;
  expect(params.get("fil")).toBe("Placeholder.Show.S01E02");
  expect(params.has("gps")).toBe(false);
  expect(params.get("pby")).toBe("100");
  expect(params.get("pno")).toBe("1");
});

test("season and episode query joins every enumerated form with the EasyNews pipe operator", () => {
  const query = buildEasynewsQuery({ q: "Cyberpunk Edgerunners", season: "2", ep: "2" });
  expect(query).toBe("Cyberpunk Edgerunners (S02E02 | 2x02 | 02 | 2)");
  expect(query).not.toMatch(/\bOR\b/u);
});

test("season-only query joins its form with the EasyNews pipe operator", () => {
  const query = buildEasynewsQuery({ q: "Fake Show", season: "2" });
  expect(query).toBe("Fake Show (S02)");
  expect(query).not.toMatch(/\bOR\b/u);
});

test("episode-only query joins every enumerated form with the EasyNews pipe operator", () => {
  const query = buildEasynewsQuery({ q: "Fake Show", ep: "2" });
  expect(query).toBe("Fake Show (E02 | 02 | 2)");
  expect(query).not.toMatch(/\bOR\b/u);
});

test("query without season or episode emits no alternation group", () => {
  expect(buildEasynewsQuery({ q: "Fake Show" })).toBe("Fake Show");
  expect(buildEasynewsQuery({ q: "Fake Show", season: " ", ep: "" })).toBe("Fake Show");
  expect(buildEasynewsQuery({ q: "Fake Show", year: "2024" })).toBe("Fake Show 2024");
  expect(buildEasynewsQuery({ q: "Fake Show", year: "2024", season: "2" })).toBe(
    "Fake Show 2024 (S02)",
  );
});

test("query keeps the previous plain-title and identifier-only composition", () => {
  expect(buildEasynewsQuery({ q: "Placeholder Query" })).toBe("Placeholder Query");
  expect(buildEasynewsQuery({ imdbid: "tt1234567", season: "2", ep: "2" })).toBe(
    "tt1234567 (S02E02 | 2x02 | 02 | 2)",
  );
});

test("response reader maps a valid row and drops rows missing required fields", () => {
  const validDocument = cloneSearchFixture();
  const validRows = parseEasynewsSearchResponse(validDocument).rows;
  expect(validRows).toHaveLength(3);
  expect(validRows[0]).toMatchObject({
    hash: fixtureRows(validDocument)[0].hash as string,
    subject: fixtureRows(validDocument)[0].subject as string,
    extension: ".mkv",
    filename: fixtureRows(validDocument)[0].fn as string,
    filenameSource: "service",
    sig: fixtureRows(validDocument)[0].sig as string,
  });

  const mutations: Array<{ name: string; mutate: (row: Record<string, unknown>) => void }> = [
    {
      name: "identifier",
      mutate: (row) => {
        delete row.hash;
        delete row["0"];
      },
    },
    {
      name: "extension",
      mutate: (row) => {
        delete row.extension;
        delete row["2"];
      },
    },
    {
      name: "title",
      mutate: (row) => {
        delete row.subject;
        delete row["6"];
      },
    },
    {
      name: "signature",
      mutate: (row) => {
        delete row.sig;
      },
    },
  ];
  for (const { name, mutate } of mutations) {
    const document = cloneSearchFixture();
    const rows = fixtureRows(document);
    rows[0].subject = "Valid.Kept.Row";
    mutate(rows[1]);
    const parsed = parseEasynewsSearchResponse(document);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.droppedRows).toBe(1);
    expect(parsed.rawCount).toBe(3);
    expect(parsed.rows[0].subject).toBe("Valid.Kept.Row");
    // The failure is a dropped row, not a failed response.
    expect(name).toBeTruthy();
  }
});

test("parser records whether the filename came from the service or was derived from the subject", () => {
  const serviceDocument = cloneSearchFixture();
  const serviceRow = parseEasynewsSearchResponse(serviceDocument).rows[0];
  expect(serviceRow.filenameSource).toBe("service");
  expect(serviceRow.filename).toBe(fixtureRows(serviceDocument)[0].fn as string);

  const equalDocument = cloneSearchFixture();
  const equalRow = fixtureRows(equalDocument)[0];
  equalRow.subject = "Fake.Show.Equal.Subject";
  equalRow["6"] = "Fake.Show.Equal.Subject";
  equalRow.fn = "Fake.Show.Equal.Subject";
  equalRow["10"] = "Fake.Show.Equal.Subject";
  const equalParsed = parseEasynewsSearchResponse(equalDocument).rows[0];
  expect(equalParsed.filename).toBe("Fake.Show.Equal.Subject");
  expect(equalParsed.filenameSource).toBe("service");

  const derivedDocument = cloneSearchFixture();
  const derivedRow = fixtureRows(derivedDocument)[0];
  delete derivedRow.fn;
  delete derivedRow["10"];
  derivedRow.subject = "Fake.Show.Derived.Subject";
  derivedRow["6"] = "Fake.Show.Derived.Subject";
  const derivedParsed = parseEasynewsSearchResponse(derivedDocument).rows[0];
  expect(derivedParsed.filename).toBe("Fake.Show.Derived.Subject");
  expect(derivedParsed.filenameSource).toBe("derived");

  const strippedDocument = cloneSearchFixture();
  const strippedRow = fixtureRows(strippedDocument)[0];
  delete strippedRow.fn;
  delete strippedRow["10"];
  strippedRow.subject = "Fake.Show.Derived.mkv";
  strippedRow["6"] = "Fake.Show.Derived.mkv";
  const strippedParsed = parseEasynewsSearchResponse(strippedDocument).rows[0];
  expect(strippedParsed.filename).toBe("Fake.Show.Derived");
  expect(strippedParsed.filenameSource).toBe("derived");
});

test("item title uses the service filename with its extension exactly once", () => {
  const parsed = parseEasynewsSearchResponse(cloneSearchFixture()).rows[0];
  expect(easynewsItemTitle(parsed)).toBe(`${parsed.filename}${parsed.extension}`);

  const alreadySuffixed = {
    ...parsed,
    filename: "Fake.Show.S01E02.mkv",
    extension: ".mkv",
  };
  expect(easynewsItemTitle(alreadySuffixed)).toBe("Fake.Show.S01E02.mkv");
});

test("item title falls back to the release subject when no filename was supplied", () => {
  const document = cloneSearchFixture();
  const row = fixtureRows(document)[0];
  delete row.fn;
  delete row["10"];
  const parsed = parseEasynewsSearchResponse(document).rows[0];
  expect(easynewsItemTitle(parsed)).toBe("Fake.Show.S01E02.1080p.WEB-DL-GRP");
});

test("episode matching reads a filename-based title with its extension", () => {
  expect(
    titleMatchesEpisode("Fake.Show.S02E02.1080p.WEB-DL-GRP.mkv", { season: 2, episode: 2 }),
  ).toBe(true);
  expect(
    titleMatchesEpisode("Fake.Show.S02E03.1080p.WEB-DL-GRP.mkv", { season: 2, episode: 2 }),
  ).toBe(false);
});

test("episode matching tolerates Usenet post framing in a fallback subject", () => {
  expect(
    titleMatchesEpisode("Fake.Show.S02E02.1080p.WEB-DL-GRP (1/1776)", { season: 2, episode: 2 }),
  ).toBe(true);
  expect(
    titleMatchesEpisode("Fake.Show.S02E03.1080p.WEB-DL-GRP (1/1776)", { season: 2, episode: 2 }),
  ).toBe(false);
  expect(
    titleMatchesEpisode("Fake.Show.-.02.1080p.WEB-DL-GRP (1/1776)", { season: 1, episode: 2 }),
  ).toBe(true);
});

test("one valid row and one unusable row still produce a successful parsed response", () => {
  const document = cloneSearchFixture();
  const rows = fixtureRows(document);
  rows.splice(2);
  delete rows[1].hash;
  delete rows[1]["0"];
  const parsed = parseEasynewsSearchResponse(document);
  expect(parsed.rows).toHaveLength(1);
  expect(parsed.droppedRows).toBe(1);
});

test("row fields resolve by named key first, then positional fallback through fields map", () => {
  const namedDocument = cloneSearchFixture();
  const namedRow = fixtureRows(namedDocument)[0];
  namedRow.subject = "Named.Subject";
  namedRow["6"] = "Positional.Subject";
  expect(parseEasynewsSearchResponse(namedDocument).rows[0].subject).toBe("Named.Subject");

  const fallbackDocument = cloneSearchFixture();
  const fallbackRow = fixtureRows(fallbackDocument)[0];
  delete fallbackRow.subject;
  fallbackRow["6"] = "Positional.Subject";
  expect(parseEasynewsSearchResponse(fallbackDocument).rows[0].subject).toBe("Positional.Subject");
});

test("positional fallback follows a reordered fields map and not hard-coded indices", () => {
  const document = cloneSearchFixture();
  const row = fixtureRows(document)[0];
  const fields = document.fields as Record<string, string>;
  delete row.extension;
  delete fields["2"];
  fields["19"] = "Extension";
  row["2"] = ".wrong";
  row["19"] = ".avi";
  expect(parseEasynewsSearchResponse(document).rows[0].extension).toBe(".avi");

  const subjectDocument = cloneSearchFixture();
  const subjectRow = fixtureRows(subjectDocument)[0];
  const subjectFields = subjectDocument.fields as Record<string, string>;
  delete subjectRow.subject;
  delete subjectFields["6"];
  subjectFields["15"] = "Subject";
  subjectRow["6"] = "Wrong.Subject";
  subjectRow["15"] = "Moved.Subject";
  expect(parseEasynewsSearchResponse(subjectDocument).rows[0].subject).toBe("Moved.Subject");
});

test("malformed response containers fail the whole response", () => {
  expect(() => parseEasynewsSearchResponse("not json")).toThrow(EasynewsResponseError);
  const document = cloneSearchFixture();
  delete document.data;
  expect(() => parseEasynewsSearchResponse(document)).toThrow(EasynewsResponseError);
});

test("NZB request builds the exact form body and exposes the NZB bytes", async () => {
  const { fetch, requests } = capturingFetch(NZB_FIXTURE_TEXT, "text/nzb");
  const client = createEasynewsClient({
    username: "fixture-user",
    password: "fixture-pass",
    fetch,
  });
  const item = {
    hash: "a".repeat(45),
    filename: "Fake.Show.S01E02",
    extension: ".mkv",
    sig: "FAKE|SIG|VALUE",
  };

  const bytes = await client.fetchNzb({ items: [item], timeoutMs: 1000 });

  expect(requests).toHaveLength(1);
  const { url, init } = requests[0];
  expect(url.origin).toBe(EASYNEWS_SERVICE_ORIGIN);
  expect(url.pathname).toBe("/2.0/api/dl-nzb");
  expect(init.method).toBe("POST");
  const headers = init.headers as Record<string, string>;
  expect(headers.Authorization).toBe(
    `Basic ${Buffer.from("fixture-user:fixture-pass", "utf8").toString("base64")}`,
  );
  expect(headers["Content-Type"]).toBe("application/x-www-form-urlencoded");

  const body = new URLSearchParams(init.body as string);
  expect(body.get("autoNZB")).toBe("1");
  const fieldName = `0&sig=${item.sig}`;
  const encodedFilename = Buffer.from(item.filename, "utf8").toString("base64").replace(/=+$/u, "");
  const encodedExtension = Buffer.from(item.extension, "utf8")
    .toString("base64")
    .replace(/=+$/u, "");
  expect(body.get(fieldName)).toBe(`${item.hash}|${encodedFilename}:${encodedExtension}`);
  expect(body.get("i")).toBeNull();
  expect(Array.from(body.keys())).toEqual(["autoNZB", fieldName]);
  expect(new TextDecoder().decode(bytes)).toBe(NZB_FIXTURE_TEXT);
});

test("NZB form body uses 0-based item indices and exact standard base64 without padding", () => {
  const form = buildEasynewsNzbForm([
    { hash: "hash-0", filename: "a", extension: ".mkv", sig: "sig-0" },
    { hash: "hash-1", filename: "bb", extension: ".mp4", sig: "sig-1" },
  ]);
  expect(form.get("autoNZB")).toBe("1");
  // "a" base64 is "YQ==" -> stripped "YQ"; ".mkv" base64 is "Lm1rdg==" -> "Lm1rdg"
  expect(form.get("0&sig=sig-0")).toBe("hash-0|YQ:Lm1rdg");
  expect(form.get("1&sig=sig-1")).toBe("hash-1|YmI:Lm1wNA");
  expect(Array.from(form.keys())).toEqual(["autoNZB", "0&sig=sig-0", "1&sig=sig-1"]);
});

test("unparseable search JSON records invalid_response and fails the request", async () => {
  const requests: CapturedRequest[] = [];
  const fetchImpl: EasynewsFetch = async (url, init) => {
    requests.push({ url, init });
    return new Response("<html>not json</html>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  };
  const registry = createRegistry();
  const metrics = createAggregatorMetrics(registry, { indexers: ["easy"] });
  const client = createEasynewsClient({
    username: "user",
    password: "pass",
    fetch: fetchImpl,
    observer: { metrics, indexer: "easy" },
  });

  let caught: unknown;
  try {
    await client.search({ query: "x", pageSize: 10, page: 1, timeoutMs: 1000 });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EasynewsError);
  expect((caught as EasynewsError).reason).toBe("invalid_response");
  expect(registry.get("aggregator_indexer_requests_total", ["easy", "success"])).toBe(1);
  expect(registry.get("aggregator_indexer_errors_total", ["easy", "invalid_response"])).toBe(1);
});

test("client applies the configured proxy to search and NZB requests and omits it when direct", async () => {
  const proxyUrl = "http://proxy-user:proxy-pass@proxy.example:8080";
  const search = capturingFetch(SEARCH_FIXTURE_TEXT, "text/html; charset=utf-8");
  const client = createEasynewsClient({
    username: "fixture-user",
    password: "fixture-pass",
    fetch: search.fetch,
    proxyUrl,
  });
  await client.search({ query: "x", pageSize: 10, page: 1, timeoutMs: 1000 });
  expect(search.requests).toHaveLength(1);
  expect((search.requests[0].init as RequestInit & { proxy?: string }).proxy).toBe(proxyUrl);

  const nzb = capturingFetch(NZB_FIXTURE_TEXT, "text/nzb");
  const nzbClient = createEasynewsClient({
    username: "fixture-user",
    password: "fixture-pass",
    fetch: nzb.fetch,
    proxyUrl,
  });
  await nzbClient.fetchNzb({
    items: [
      {
        hash: "a".repeat(45),
        filename: "Fake.Show.S01E02",
        extension: ".mkv",
        sig: "FAKE|SIG|VALUE",
      },
    ],
    timeoutMs: 1000,
  });
  expect(nzb.requests).toHaveLength(1);
  expect((nzb.requests[0].init as RequestInit & { proxy?: string }).proxy).toBe(proxyUrl);

  const direct = capturingFetch(SEARCH_FIXTURE_TEXT, "text/html; charset=utf-8");
  const directClient = createEasynewsClient({
    username: "fixture-user",
    password: "fixture-pass",
    fetch: direct.fetch,
  });
  await directClient.search({ query: "x", pageSize: 10, page: 1, timeoutMs: 1000 });
  expect(direct.requests).toHaveLength(1);
  expect("proxy" in direct.requests[0].init).toBe(false);
});
