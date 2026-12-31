import { expect, test } from "bun:test";
import { XMLParser } from "fast-xml-parser";
import { DEFAULT_CATS, type ResolvedIndexer } from "./config";
import {
  capsXml,
  errorXml,
  InvalidResponseError,
  type MappedItem,
  mapItem,
  mapItemWithOutcome,
  NEWZNAB_CATEGORY_NAMES,
  type ParsedItem,
  parseUpstreamRss,
  parseUpstreamRssWithMeta,
  rssXml,
  stripIllegalXmlChars,
  xmlEscape,
} from "./newznab";

function indexer(overrides: Partial<ResolvedIndexer> = {}): ResolvedIndexer {
  return {
    name: "alpha",
    url: "https://alpha.example",
    apiPath: "/api",
    enabled: true,
    timeoutMs: 10000,
    userAgent: "TestAgent/1.0",
    proxyUrl: undefined,
    priority: 100,
    catMode: "passthrough",
    catMap: undefined,
    grabHosts: [],
    maxUpstreamLimit: 1000,
    apiKey: "upstream-secret-key",
    ...overrides,
  };
}

function signingBuilder(prefix = "https://nzb.example.com/api?t=get&guid=") {
  const calls: Array<{ indexer: ResolvedIndexer; url: string }> = [];
  return {
    calls,
    grabUrlBuilder: ({ indexer: idx, url }: { indexer: ResolvedIndexer; url: string }) => {
      calls.push({ indexer: idx, url });
      return `${prefix}${encodeURIComponent(url)}`;
    },
  };
}

function parsedItem(overrides: Partial<ParsedItem> = {}): ParsedItem {
  return {
    title: "Test.Release.2024.1080p",
    guid: "https://alpha.example/details/1",
    comments: "https://alpha.example/comments/1",
    pubDate: "Mon, 01 Jan 2024 00:00:00 +0000",
    size: "1073741824",
    enclosure: {
      url: "https://alpha.example/nzb/1?i=1&r=2",
      type: "application/x-nzb",
      length: "1073741824",
    },
    attrs: [
      { name: "usenetdate", value: "2024-01-01" },
      { name: "language", value: "en" },
      { name: "subs", value: "en" },
      { name: "poster", value: "poster" },
    ],
    ...overrides,
  };
}

const parser = new XMLParser({
  ignoreAttributes: false,
  isArray: (tagName: string) =>
    tagName === "item" || tagName === "subcat" || tagName === "category",
});

test("errorXml builds Newznab error documents with XML declaration", () => {
  for (const code of [100, 200, 900]) {
    const xml = errorXml(code, "Something happened");
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xml).toContain(`<error code="${code}" description="Something happened"/>`);
  }
  const escaped = errorXml(200, 'Missing "guid" & <stuff>');
  expect(escaped).toContain(
    '<error code="200" description="Missing &quot;guid&quot; &amp; &lt;stuff&gt;"/>',
  );
  expect(errorXml(900, "line\u0000break")).not.toContain("\u0000");
});

test("xmlEscape escapes XML text and strips illegal control characters", () => {
  expect(xmlEscape("A & B < C > D \" E ' F")).toBe("A &amp; B &lt; C &gt; D &quot; E &apos; F");
  expect(xmlEscape("keep\ttab\nlf\rcr")).toBe("keep\ttab\nlf\rcr");
  expect(xmlEscape("strip\u0000null\u0007bell\u000b\u000c\u001f")).toBe("stripnullbell");
  expect(stripIllegalXmlChars("ok\u0000\u0007\u000b\u000c\u001f\ttab\nlf\rcr")).toBe(
    "ok\ttab\nlf\rcr",
  );
  expect(stripIllegalXmlChars("emoji 😀")).toBe("emoji 😀");
});

test("Newznab category table matches the standard 22-id movie and TV tree", () => {
  const expected = {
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
  expect(Object.keys(NEWZNAB_CATEGORY_NAMES).sort()).toEqual(Object.keys(expected).sort());
  expect(Object.keys(NEWZNAB_CATEGORY_NAMES)).toHaveLength(22);
  expect(NEWZNAB_CATEGORY_NAMES).toEqual(expected);
  expect(NEWZNAB_CATEGORY_NAMES["5010"]).toBe("TV/WEB-DL");
  expect(NEWZNAB_CATEGORY_NAMES["5020"]).toBe("TV/Foreign");
  for (const code of ["2070", "2080", "2090"]) {
    expect(NEWZNAB_CATEGORY_NAMES[code]).toBeDefined();
  }
});

test("capsXml advertises server name, limits, search modes, and the standard default categories", () => {
  const xml = capsXml({
    name: "My Aggregator",
    maxResults: 500,
    defaultLimit: 100,
    defaultCats: DEFAULT_CATS,
  });
  expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
  expect(xml).toContain('title="My Aggregator"');
  expect(xml).toContain('<limits max="500" default="100"/>');
  expect(xml).toContain('<search available="yes" supportedParams="q,year,cat"/>');
  expect(xml).toContain('<movie-search available="yes"');
  expect(xml).toContain('<tv-search available="yes"');
  expect(xml).toContain('<category id="2000" name="Movies">');
  expect(xml).toContain('<category id="5000" name="TV">');
  const defaultCodes = DEFAULT_CATS.split(",");
  expect(defaultCodes).toHaveLength(22);
  for (const code of defaultCodes) {
    expect(xml).toContain(`id="${code}"`);
    const name = NEWZNAB_CATEGORY_NAMES[code];
    expect(name).toBeDefined();
    expect(xml).toContain(
      code === "2000" || code === "5000"
        ? `<category id="${code}" name="${name}">`
        : `<subcat id="${code}" name="${name}"/>`,
    );
  }
  expect(xml).toContain('<subcat id="5010" name="TV/WEB-DL"/>');
  expect(xml).toContain('<subcat id="5020" name="TV/Foreign"/>');
  expect(xml).toContain('<subcat id="2070" name="Movies/DVD"/>');
  expect(xml).toContain('<subcat id="2080" name="Movies/WEB-DL"/>');
  expect(xml).toContain('<subcat id="2090" name="Movies/x265"/>');
  expect(xml).toContain('<subcat id="5060" name="TV/Sport"/>');
  expect(xml).toContain('<subcat id="5080" name="TV/Documentary"/>');
  expect(xml).toContain('supportedParams="q,imdbid,tmdbid,year,cat"');
  expect(xml).toContain('supportedParams="q,imdbid,tvdbid,tmdbid,season,ep,year,cat"');
});

test("rssXml emits Newznab RSS envelope with response after items and guid flags", () => {
  const { grabUrlBuilder } = signingBuilder();
  const itemA = mapItem(parsedItem(), { indexer: indexer(), grabUrlBuilder });
  expect(itemA).not.toBeNull();
  const itemB = mapItem(
    parsedItem({
      title: "Non URL Guid",
      guid: "abc-123",
      enclosure: { url: "https://alpha.example/nzb/2" },
    }),
    { indexer: indexer(), grabUrlBuilder },
  );
  expect(itemB).not.toBeNull();

  const xml = rssXml({
    title: "My Aggregator",
    link: "https://nzb.example.com",
    items: [itemA as MappedItem, itemB as MappedItem],
    offset: 2,
    total: 3,
  });

  expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
  expect(xml).toContain('version="2.0"');
  expect(xml).toContain('xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"');
  expect(xml).toContain('<guid isPermaLink="true">https://alpha.example/details/1</guid>');
  expect(xml).toContain('<guid isPermaLink="false">abc-123</guid>');
  expect(xml).toContain('<newznab:response offset="2" total="3"/>');
  const responseIndex = xml.indexOf("<newznab:response");
  const lastItemClose = xml.lastIndexOf("</item>");
  const channelClose = xml.indexOf("</channel>");
  expect(responseIndex).toBeGreaterThan(lastItemClose);
  expect(responseIndex).toBeLessThan(channelClose);

  const itemAEnclosureUrl = (itemA as MappedItem).enclosureUrl;
  const itemBEnclosureUrl = (itemB as MappedItem).enclosureUrl;
  expect(itemAEnclosureUrl).not.toBe(itemBEnclosureUrl);

  const parsed = parser.parse(xml);
  const channel = parsed.rss.channel;
  expect(channel.item).toHaveLength(2);
  expect(channel.item[0].title).toBe("Test.Release.2024.1080p");
  expect(channel.item[0].link).toBe(itemAEnclosureUrl);
  expect(channel.item[0].link).toBe(channel.item[0].enclosure["@_url"]);
  expect(channel.item[1].link).toBe(itemBEnclosureUrl);
  expect(channel.item[1].link).toBe(channel.item[1].enclosure["@_url"]);
  expect(channel.item[0].link).not.toBe(channel.item[1].link);
  expect(channel.item[0].comments).toBe("https://alpha.example/comments/1");
  expect(channel.item[0].pubDate).toBe("Mon, 01 Jan 2024 00:00:00 +0000");
  expect(String(channel.item[0].size)).toBe("1073741824");
  expect(channel.item[0].enclosure["@_length"]).toBe("1073741824");
  expect(channel.item[0].enclosure["@_type"]).toBe("application/x-nzb");
  expect(channel["newznab:response"]["@_offset"]).toBe("2");
  expect(channel["newznab:response"]["@_total"]).toBe("3");
  const attrs = channel.item[0]["newznab:attr"] as Array<Record<string, string>>;
  expect(
    attrs.some((attr) => attr["@_name"] === "sourceIndexerName" && attr["@_value"] === "alpha"),
  ).toBe(true);
});

test("rssXml handles empty results and zero total", () => {
  const xml = rssXml({
    title: "My Aggregator",
    link: "https://nzb.example.com",
    items: [],
    offset: 0,
    total: 0,
  });
  expect(xml).not.toContain("<item>");
  expect(xml).toContain('<newznab:response offset="0" total="0"/>');
  const parsed = parser.parse(xml);
  expect(parsed.rss.channel.item).toBeUndefined();
});

test("rssXml strips illegal XML characters from text and attribute values", () => {
  const item: MappedItem = {
    title: "Bad\u0000\u0007\ttab\nlf\rcr",
    guid: "https://alpha.example/details/\u0000x",
    comments: "comments\u001f",
    pubDate: "Mon, 01 Jan 2024 00:00:00 +0000",
    size: "100",
    enclosureUrl: "https://nzb.example.com/api?t=get&guid=abc\u0007",
    enclosureType: "application/octet-stream",
    enclosureLength: "100",
    attrs: [{ name: "prowlarrindexer", value: "up\u0000stream" }],
    sourceIndexerName: "alpha",
    indexerPriority: 100,
    upstreamGuid: "https://alpha.example/details/x",
    upstreamUrl: "https://alpha.example/nzb/1",
  };
  const xml = rssXml({ title: "T\u0000", link: "L\u0007", items: [item], offset: 0, total: 1 });
  expect(xml).not.toContain("\u0000");
  expect(xml).not.toContain("\u0007");
  expect(xml).not.toContain("\u001f");
  expect(xml).toContain("Bad\ttab\nlf\rcr");
  expect(xml).toContain("<link>https://nzb.example.com/api?t=get&amp;guid=abc</link>");
  expect(xml).toContain('<enclosure url="https://nzb.example.com/api?t=get&amp;guid=abc"');
  expect(xml).toContain('type="application/x-nzb"');
  expect(xml).toContain('<newznab:attr name="prowlarrindexer" value="upstream"/>');
});

test("parseUpstreamRss parses fields, attributes, entities, CDATA, and single-item feeds", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/">
  <channel>
    <title>Alpha</title>
    <item>
      <title>A &amp; B &lt; C &#38; &#x26; <![CDATA[D & E < F]]></title>
      <guid isPermaLink="true">https://alpha.example/details/1</guid>
      <link>https://alpha.example/details/1</link>
      <comments>https://alpha.example/comments/1</comments>
      <pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate>
      <size>1073741824</size>
      <enclosure url="https://alpha.example/nzb/1?i=1&amp;r=2" length="1073741824" type="application/x-nzb"/>
      <newznab:attr name="usenetdate" value="2024-01-01"/>
      <newznab:attr name="hydraIndexerName" value="hydra-alpha"/>
      <newznab:attr name="prowlarrindexer" value="upstream-name"/>
    </item>
  </channel>
</rss>`;
  const items = parseUpstreamRss(xml);
  expect(items).toHaveLength(1);
  const item = items[0];
  expect(item.title).toContain("A & B < C & &");
  expect(item.title).toContain("D & E < F");
  expect(item.guid).toBe("https://alpha.example/details/1");
  expect(item.link).toBe("https://alpha.example/details/1");
  expect(item.comments).toBe("https://alpha.example/comments/1");
  expect(item.pubDate).toBe("Mon, 01 Jan 2024 00:00:00 +0000");
  expect(item.size).toBe("1073741824");
  expect(item.enclosure).toEqual({
    url: "https://alpha.example/nzb/1?i=1&r=2",
    length: "1073741824",
    type: "application/x-nzb",
  });
  expect(item.attrs).toEqual([
    { name: "usenetdate", value: "2024-01-01" },
    { name: "hydraIndexerName", value: "hydra-alpha" },
    { name: "prowlarrindexer", value: "upstream-name" },
  ]);
});

test("entity and CDATA round-trip without double escaping", () => {
  const xml = `<?xml version="1.0"?>
<rss version="2.0"><channel>
  <item>
    <title>One &amp; Two &lt;Three&#38;Four</title>
    <guid>guid-1</guid>
    <enclosure url="https://alpha.example/nzb/1" type="application/x-nzb"/>
  </item>
  <item>
    <title><![CDATA[Cdata & <Title>]]></title>
    <guid>guid-2</guid>
    <enclosure url="https://alpha.example/nzb/2" type="application/x-nzb"/>
  </item>
  <item>
    <title>Numeric &#38; and hex &#x26; entity</title>
    <guid>guid-3</guid>
    <enclosure url="https://alpha.example/nzb/3" type="application/x-nzb"/>
  </item>
</channel></rss>`;
  const parsed = parseUpstreamRss(xml);
  expect(parsed).toHaveLength(3);
  const { grabUrlBuilder } = signingBuilder();
  const mapped = parsed.map((item) => mapItem(item, { indexer: indexer(), grabUrlBuilder }));
  const output = rssXml({
    title: "Test",
    link: "https://nzb.example.com",
    items: mapped.filter((item): item is MappedItem => item !== null),
    offset: 0,
    total: 3,
  });
  expect(output).toContain("<title>One &amp; Two &lt;Three&amp;Four</title>");
  expect(output).toContain("<title>Cdata &amp; &lt;Title&gt;</title>");
  expect(output).toContain("<title>Numeric &amp; and hex &amp; entity</title>");
  expect(output).not.toContain("&amp;amp;");
  expect(output).not.toContain("&amp;lt;");
});

test("single-item feed yields one parsed item", () => {
  const xml = `<rss version="2.0"><channel><item><title>Only</title><guid>g1</guid><enclosure url="https://alpha.example/nzb/1"/></item></channel></rss>`;
  const items = parseUpstreamRss(xml);
  expect(Array.isArray(items)).toBe(true);
  expect(items).toHaveLength(1);
  expect(items[0].title).toBe("Only");
});

test("empty feed yields zero items", () => {
  expect(parseUpstreamRss("<rss><channel></channel></rss>")).toEqual([]);
  expect(parseUpstreamRss("<rss><channel><title>T</title></channel></rss>")).toEqual([]);
});

test("parseUpstreamRssWithMeta reads newznab response offset and total", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/">
  <channel>
    <title>Alpha</title>
    <item>
      <title>Paged.Item</title>
      <guid>g1</guid>
      <enclosure url="https://alpha.example/nzb/1" type="application/x-nzb"/>
    </item>
    <newznab:response offset="100" total="250"/>
  </channel>
</rss>`;
  const parsed = parseUpstreamRssWithMeta(xml);
  expect(parsed.items).toHaveLength(1);
  expect(parsed.items[0].title).toBe("Paged.Item");
  expect(parsed.offset).toBe(100);
  expect(parsed.total).toBe(250);
  expect(parseUpstreamRss(xml)).toEqual(parsed.items);

  expect(parseUpstreamRssWithMeta("<rss><channel><title>T</title></channel></rss>")).toEqual({
    items: [],
  });
  expect(
    parseUpstreamRssWithMeta(
      '<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response offset="0" total="0"/></channel></rss>',
    ),
  ).toEqual({ items: [], offset: 0, total: 0 });
  expect(
    parseUpstreamRssWithMeta(
      '<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><newznab:response offset="-1" total="abc"/></channel></rss>',
    ),
  ).toEqual({ items: [] });
  expect(
    parseUpstreamRssWithMeta(
      '<rss version="2.0"><channel><response offset="5" total="9"/></channel></rss>',
    ),
  ).toEqual({ items: [], offset: 5, total: 9 });
});

test("parseUpstreamRss tolerates a BOM and leading whitespace before the XML declaration", () => {
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/">
  <channel>
    <item>
      <title><![CDATA[CDATA & <Title>]]></title>
      <guid>g1</guid>
      <enclosure url="https://alpha.example/nzb/1" type="application/x-nzb"/>
      <newznab:attr name="category" value="2040"/>
    </item>
  </channel>
</rss>`;
  for (const prefix of ["\uFEFF", "  \n\t", "\uFEFF \n"]) {
    const items = parseUpstreamRss(prefix + body);
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe("CDATA & <Title>");
    expect(items[0].attrs).toEqual([{ name: "category", value: "2040" }]);
  }
});

test("parseUpstreamRss accepts unprefixed and alternate-prefix attr elements", () => {
  const xml = `<rss version="2.0"><channel>
    <item>
      <title>Unprefixed</title>
      <guid>g1</guid>
      <enclosure url="https://alpha.example/nzb/1" type="application/x-nzb"/>
      <attr name="category" value="2040"/>
      <attr name="size" value="5"/>
    </item>
    <item>
      <title>Other Prefix</title>
      <guid>g2</guid>
      <enclosure url="https://alpha.example/nzb/2" type="application/x-nzb"/>
      <nzedb:attr name="category" value="5040" xmlns:nzedb="http://example.invalid/attrs"/>
    </item>
  </channel></rss>`;
  const items = parseUpstreamRss(xml);
  expect(items).toHaveLength(2);
  expect(items[0].attrs).toEqual([
    { name: "category", value: "2040" },
    { name: "size", value: "5" },
  ]);
  expect(items[1].attrs).toEqual([{ name: "category", value: "5040" }]);
});

test("malformed or non-RSS XML throws InvalidResponseError", () => {
  const badInputs = [
    "",
    "   ",
    "not xml at all",
    "<rss><channel><item></rss>",
    '<error code="100" description="Incorrect user credentials"/>',
    "<rss></rss>",
    "<rss><channel><item>plain text</item></channel></rss>",
  ];
  for (const input of badInputs) {
    expect(() => parseUpstreamRss(input)).toThrow(InvalidResponseError);
  }
});

test("Newznab error root carries upstream code and description", () => {
  const xml =
    '<?xml version="1.0" encoding="UTF-8"?>\n<error code="200" description="Missing parameter"/>\n';
  let caught: unknown;
  try {
    parseUpstreamRss(xml);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(InvalidResponseError);
  const invalid = caught as InvalidResponseError;
  expect(invalid.code).toBe("200");
  expect(invalid.description).toBe("Missing parameter");
  expect(invalid.newznabError).toBe(true);
});

test("parser failures carry parser code and description", () => {
  const cases = [
    ["", "empty_response", "Empty upstream XML response"],
    ["<rss><channel><item></rss>", "invalid_xml", "Upstream XML is malformed"],
    ["<something/>", "not_rss", "Upstream XML is not an RSS document"],
    ["<rss><title>T</title></rss>", "missing_channel", "Upstream RSS document has no channel"],
  ] as const;
  for (const [input, code, description] of cases) {
    let caught: unknown;
    try {
      parseUpstreamRss(input);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(InvalidResponseError);
    const invalid = caught as InvalidResponseError;
    expect(invalid.code).toBe(code);
    expect(invalid.description).toBe(description);
  }
});

test("mapItem preserves fields, adds attribution, and preserves upstream attributes", () => {
  const { grabUrlBuilder, calls } = signingBuilder();
  const parsed = parsedItem({
    attrs: [
      { name: "usenetdate", value: "2024-01-01" },
      { name: "language", value: "en" },
      { name: "subs", value: "en" },
      { name: "poster", value: "poster" },
      { name: "hydraIndexerName", value: "hydra-alpha" },
      { name: "prowlarrindexer", value: "upstream-name" },
      { name: "sourceIndexerName", value: "wrong-upstream-name" },
    ],
  });
  const mapped = mapItem(parsed, {
    indexer: indexer({ name: "nzbgeek", priority: 25 }),
    grabUrlBuilder,
  });
  expect(mapped).not.toBeNull();
  const item = mapped as MappedItem;
  expect(item.title).toBe("Test.Release.2024.1080p");
  expect(item.guid).toBe("https://alpha.example/details/1");
  expect(item.comments).toBe("https://alpha.example/comments/1");
  expect(item.pubDate).toBe("Mon, 01 Jan 2024 00:00:00 +0000");
  expect(item.size).toBe("1073741824");
  expect(item.enclosureLength).toBe("1073741824");
  expect(item.enclosureType).toBe("application/x-nzb");
  expect(item.sourceIndexerName).toBe("nzbgeek");
  expect(item.indexerPriority).toBe(25);
  expect(item.upstreamGuid).toBe("https://alpha.example/details/1");
  expect(item.sizeBytes).toBe(1073741824);
  expect(item.enclosureUrl.startsWith("https://nzb.example.com/api?t=get&guid=")).toBe(true);

  const byName = new Map(item.attrs.map((attr) => [attr.name, attr.value]));
  expect(byName.get("usenetdate")).toBe("2024-01-01");
  expect(byName.get("language")).toBe("en");
  expect(byName.get("subs")).toBe("en");
  expect(byName.get("poster")).toBe("poster");
  expect(byName.get("hydraIndexerName")).toBe("hydra-alpha");
  expect(byName.get("prowlarrindexer")).toBe("upstream-name");
  expect(item.attrs.filter((attr) => attr.name === "sourceIndexerName")).toEqual([
    { name: "sourceIndexerName", value: "nzbgeek" },
  ]);
  expect(calls).toHaveLength(1);
});

test("mapItem supports missing optional fields and normalizes enclosure type and length", () => {
  const { grabUrlBuilder } = signingBuilder();
  const parsed: ParsedItem = {
    title: "Minimal",
    guid: "minimal-guid",
    enclosure: { url: "https://alpha.example/nzb/1", type: "application/octet-stream" },
    attrs: [],
  };
  const item = mapItem(parsed, { indexer: indexer(), grabUrlBuilder }) as MappedItem;
  expect(item).not.toBeNull();
  expect(item.comments).toBeUndefined();
  expect(item.pubDate).toBeUndefined();
  expect(item.size).toBeUndefined();
  expect(item.enclosureLength).toBeUndefined();
  expect(item.enclosureType).toBe("application/x-nzb");
  expect(item.enclosureType).toContain("nzb");
  expect(item.attrs).toEqual([{ name: "sourceIndexerName", value: "alpha" }]);
});

test("mapItem keeps enclosure type containing nzb and falls back length to size", () => {
  const { grabUrlBuilder } = signingBuilder();
  const item = mapItem(
    parsedItem({
      size: "5000",
      enclosure: {
        url: "https://alpha.example/nzb/1",
        type: "application/x-nzb; charset=utf-8",
      },
    }),
    { indexer: indexer(), grabUrlBuilder },
  ) as MappedItem;
  expect(item.enclosureType).toBe("application/x-nzb; charset=utf-8");
  expect(item.enclosureLength).toBe("5000");
  expect(item.sizeBytes).toBe(5000);
});

test("mapItem strips upstream apikey and userinfo before signing and preserves other query params", () => {
  const { grabUrlBuilder, calls } = signingBuilder();
  const item = mapItem(
    parsedItem({
      enclosure: {
        url: "https://user:pass@alpha.example/nzb/1?i=123&apikey=upstream-secret-key&r=abc",
        type: "application/x-nzb",
      },
    }),
    { indexer: indexer(), grabUrlBuilder },
  ) as MappedItem;
  expect(item).not.toBeNull();
  expect(calls).toHaveLength(1);
  expect(calls[0].url).not.toContain("upstream-secret-key");
  expect(calls[0].url).not.toContain("user:pass");
  expect(calls[0].url).not.toContain("apikey");
  expect(calls[0].url).toContain("i=123");
  expect(calls[0].url).toContain("r=abc");
  expect(item.upstreamUrl).not.toContain("upstream-secret-key");
  expect(item.upstreamUrl).not.toContain("user:pass");
  const parsedUrl = new URL(calls[0].url);
  expect(parsedUrl.searchParams.get("i")).toBe("123");
  expect(parsedUrl.searchParams.get("r")).toBe("abc");
});

test("mapItem drops foreign-origin, non-http, missing, and malformed enclosures", () => {
  const { grabUrlBuilder, calls } = signingBuilder();
  const badUrls = [
    "https://evil.example/nzb/1",
    "http://alpha.example/nzb/1",
    "ftp://alpha.example/nzb/1",
    "javascript:alert(1)",
    "https://alpha.example.evil.example/nzb/1",
    "not a url",
  ];
  for (const url of badUrls) {
    const result = mapItem(parsedItem({ enclosure: { url, type: "application/x-nzb" } }), {
      indexer: indexer(),
      grabUrlBuilder,
    });
    expect(result).toBeNull();
  }
  expect(
    mapItem({ ...parsedItem(), enclosure: undefined }, { indexer: indexer(), grabUrlBuilder }),
  ).toBeNull();
  expect(calls).toHaveLength(0);
});

test("mapItem trusts configured grabHosts and reports host drop metadata", () => {
  const { grabUrlBuilder, calls } = signingBuilder();
  const allowed = mapItem(
    parsedItem({
      enclosure: { url: "https://downloads.alpha.example/nzb/1", type: "application/x-nzb" },
    }),
    {
      indexer: indexer({ grabHosts: ["downloads.alpha.example"] }),
      grabUrlBuilder,
    },
  );
  expect(allowed).not.toBeNull();
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe("https://downloads.alpha.example/nzb/1");

  const rejected = mapItemWithOutcome(
    parsedItem({
      enclosure: { url: "https://downloads.other.example/nzb/2", type: "application/x-nzb" },
    }),
    {
      indexer: indexer({ grabHosts: ["downloads.alpha.example"] }),
      grabUrlBuilder,
    },
  );
  expect(rejected.item).toBeNull();
  expect(rejected.dropReason).toBe("host");
  expect(rejected.enclosureHost).toBe("downloads.other.example");
});

test("mapItem accepts same-origin relative enclosure URLs", () => {
  const { grabUrlBuilder, calls } = signingBuilder();
  const item = mapItem(
    parsedItem({ enclosure: { url: "/nzb/relative?i=1", type: "application/x-nzb" } }),
    { indexer: indexer(), grabUrlBuilder },
  );
  expect(item).not.toBeNull();
  expect(calls[0].url).toBe("https://alpha.example/nzb/relative?i=1");
});

test("mapItem drops items whose signed aggregator URL exceeds 2048 characters", () => {
  const prefix = "https://nzb.example.com/api?t=get&guid=";
  const oversizedBuilder = ({ indexer: idx, url }: { indexer: ResolvedIndexer; url: string }) =>
    `${prefix}${"a".repeat(2048)}${idx.name}${url.length}`;
  const result = mapItem(parsedItem(), {
    indexer: indexer(),
    grabUrlBuilder: oversizedBuilder,
  });
  expect(result).toBeNull();

  const exact = "x".repeat(2048);
  const exactResult = mapItem(parsedItem(), {
    indexer: indexer(),
    grabUrlBuilder: () => exact,
  });
  expect(exactResult).not.toBeNull();
});

test("mapItem handles missing builder result and builder throwing by dropping item", () => {
  expect(mapItem(parsedItem(), { indexer: indexer(), grabUrlBuilder: () => null })).toBeNull();
  expect(
    mapItem(parsedItem(), {
      indexer: indexer(),
      grabUrlBuilder: () => {
        throw new Error("boom");
      },
    }),
  ).toBeNull();
});

function attrsByName(item: MappedItem): Map<string, string> {
  return new Map(item.attrs.map((attr) => [attr.name, attr.value]));
}

test("mapItem language inference disabled leaves attributes byte-identical to no option", () => {
  const parsed = parsedItem({
    title: "Movie.2024.GERMAN.DL.1080p",
    attrs: [{ name: "usenetdate", value: "2024-01-01" }],
  });
  const disabled = mapItem(parsed, {
    indexer: indexer(),
    grabUrlBuilder: signingBuilder().grabUrlBuilder,
    languageInference: { enabled: false, minConfidence: "high", kind: "movie" },
  }) as MappedItem;
  const baseline = mapItem(parsed, {
    indexer: indexer(),
    grabUrlBuilder: signingBuilder().grabUrlBuilder,
  }) as MappedItem;
  expect(disabled.attrs).toEqual(baseline.attrs);
  const attrs = attrsByName(disabled);
  expect(attrs.get("language")).toBeUndefined();
  expect(attrs.get("subs")).toBeUndefined();
  expect(disabled.attrs.some((attr) => attr.name.startsWith("aggregatorLanguage"))).toBe(false);
});

test("mapItem emits inferred language, subs, and provenance attrs when enabled and upstream has no language", () => {
  const item = mapItem(
    parsedItem({
      title: "Movie.2024.GERMAN.DL.1080p",
      attrs: [{ name: "usenetdate", value: "2024-01-01" }],
    }),
    {
      indexer: indexer(),
      grabUrlBuilder: signingBuilder().grabUrlBuilder,
      languageInference: { enabled: true, minConfidence: "high", kind: "movie" },
    },
  ) as MappedItem;
  const attrs = attrsByName(item);
  expect(attrs.get("language")).toBe("German,English");
  expect(attrs.get("subs")).toBeUndefined();
  expect(attrs.get("aggregatorLanguageSource")).toBe("regex");
  expect(attrs.get("aggregatorLanguageConfidence")).toBe("high");
  expect(attrs.get("aggregatorLanguageMatched")).toBe("GERMAN.DL");
  expect(attrs.get("usenetdate")).toBe("2024-01-01");
  expect(attrs.get("sourceIndexerName")).toBe("alpha");
});

test("mapItem emits subs-only inference without a language attr", () => {
  const item = mapItem(parsedItem({ title: "Movie.2024.VOSTFR.1080p", attrs: [] }), {
    indexer: indexer(),
    grabUrlBuilder: signingBuilder().grabUrlBuilder,
    languageInference: { enabled: true, minConfidence: "high", kind: "movie" },
  }) as MappedItem;
  const attrs = attrsByName(item);
  expect(attrs.has("language")).toBe(false);
  expect(attrs.get("subs")).toBe("French");
  expect(attrs.get("aggregatorLanguageConfidence")).toBe("high");
  expect(attrs.get("aggregatorLanguageMatched")).toBe("VOSTFR");
});

test("mapItem never overrides an upstream language attr and adds no inference attrs", () => {
  const parsed = parsedItem({
    title: "Movie.2024.GERMAN.DL.1080p",
    attrs: [
      { name: "language", value: "French" },
      { name: "language", value: "Spanish" },
    ],
  });
  const item = mapItem(parsed, {
    indexer: indexer(),
    grabUrlBuilder: signingBuilder().grabUrlBuilder,
    languageInference: { enabled: true, minConfidence: "medium", kind: "movie" },
  }) as MappedItem;
  expect(item.attrs.filter((attr) => attr.name === "language")).toEqual([
    { name: "language", value: "French" },
    { name: "language", value: "Spanish" },
  ]);
  expect(attrsByName(item).has("subs")).toBe(false);
  expect(item.attrs.some((attr) => attr.name.startsWith("aggregatorLanguage"))).toBe(false);
});

test("mapItem minConfidence gates anchorless medium-confidence matches", () => {
  const parsed = parsedItem({ title: "Movie.German.DL.1080p", attrs: [] });
  const high = mapItem(parsed, {
    indexer: indexer(),
    grabUrlBuilder: signingBuilder().grabUrlBuilder,
    languageInference: { enabled: true, minConfidence: "high", kind: "movie" },
  }) as MappedItem;
  expect(attrsByName(high).get("language")).toBeUndefined();
  expect(high.attrs.some((attr) => attr.name.startsWith("aggregatorLanguage"))).toBe(false);

  const medium = mapItem(parsed, {
    indexer: indexer(),
    grabUrlBuilder: signingBuilder().grabUrlBuilder,
    languageInference: { enabled: true, minConfidence: "medium", kind: "movie" },
  }) as MappedItem;
  expect(attrsByName(medium).get("language")).toBe("German,English");
  expect(attrsByName(medium).get("aggregatorLanguageConfidence")).toBe("medium");
});

test("mapItem kind auto uses the TV anchor for episode titles and the movie table otherwise", () => {
  const parsed = parsedItem({ title: "Show.S01E02.German.DL.1080p", attrs: [] });
  const auto = mapItem(parsed, {
    indexer: indexer(),
    grabUrlBuilder: signingBuilder().grabUrlBuilder,
    languageInference: { enabled: true, minConfidence: "high", kind: "auto" },
  }) as MappedItem;
  expect(attrsByName(auto).get("language")).toBe("German,English");
  expect(attrsByName(auto).get("aggregatorLanguageConfidence")).toBe("high");

  const movie = mapItem(parsed, {
    indexer: indexer(),
    grabUrlBuilder: signingBuilder().grabUrlBuilder,
    languageInference: { enabled: true, minConfidence: "high", kind: "movie" },
  }) as MappedItem;
  expect(attrsByName(movie).get("language")).toBeUndefined();
});

test("mapItem title normalisation disabled or absent leaves title and attrs byte-identical", () => {
  const parsed = parsedItem({
    title: "Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K",
    attrs: [{ name: "usenetdate", value: "2024-01-01" }],
  });
  const baseline = mapItem(parsed, {
    indexer: indexer(),
    grabUrlBuilder: signingBuilder().grabUrlBuilder,
  }) as MappedItem;
  const disabled = mapItem(parsed, {
    indexer: indexer(),
    grabUrlBuilder: signingBuilder().grabUrlBuilder,
    titleNormalisation: { enabled: false, kind: "tv" },
  }) as MappedItem;
  expect(disabled.title).toBe(parsed.title);
  expect(disabled.title).toBe(baseline.title);
  expect(disabled.attrs).toEqual(baseline.attrs);
  expect(disabled.attrs.some((attr) => attr.name.startsWith("aggregatorTitle"))).toBe(false);
});

test("mapItem title normalisation enabled rewrites title and emits provenance attrs", () => {
  const item = mapItem(
    parsedItem({
      title: "Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K",
      attrs: [{ name: "usenetdate", value: "2024-01-01" }],
    }),
    {
      indexer: indexer(),
      grabUrlBuilder: signingBuilder().grabUrlBuilder,
      titleNormalisation: { enabled: true, kind: "tv" },
    },
  ) as MappedItem;
  expect(item.title).toBe("Breaking.Bad.S01E01.German.EAC3.5.1.DL.2160p.WEB.SDR.HEVC-NIMA4K");
  const attrs = attrsByName(item);
  expect(attrs.get("aggregatorTitleNormalised")).toBe("true");
  expect(attrs.get("aggregatorTitleRewrites")).toBe("EAC3D→EAC3;+5.1");
  expect(attrs.get("usenetdate")).toBe("2024-01-01");
  expect(attrs.get("sourceIndexerName")).toBe("alpha");
  // The original glued token is never emitted in the title.
  expect(item.attrs.some((attr) => attr.name === "aggregatorOriginalTitle")).toBe(false);
});

test("mapItem title normalisation enabled leaves parseable titles unchanged without provenance attrs", () => {
  const item = mapItem(
    parsedItem({
      title: "Movie.2024.1080p.WEB-DL.DDP5.1.H.264-GRP",
      attrs: [],
    }),
    {
      indexer: indexer(),
      grabUrlBuilder: signingBuilder().grabUrlBuilder,
      titleNormalisation: { enabled: true, kind: "movie" },
    },
  ) as MappedItem;
  expect(item.title).toBe("Movie.2024.1080p.WEB-DL.DDP5.1.H.264-GRP");
  expect(item.attrs.some((attr) => attr.name.startsWith("aggregatorTitle"))).toBe(false);
});

test("mapItem runs language inference on the original title before normalising", () => {
  const item = mapItem(
    parsedItem({
      title: "Breaking.Bad.S01E01.German.EAC3D.DL.2160p.WEB.SDR.HEVC-NIMA4K",
      attrs: [],
    }),
    {
      indexer: indexer(),
      grabUrlBuilder: signingBuilder().grabUrlBuilder,
      languageInference: { enabled: true, minConfidence: "high", kind: "tv" },
      titleNormalisation: { enabled: true, kind: "tv" },
    },
  ) as MappedItem;
  expect(item.title).toBe("Breaking.Bad.S01E01.German.EAC3.5.1.DL.2160p.WEB.SDR.HEVC-NIMA4K");
  const attrs = attrsByName(item);
  expect(attrs.get("language")).toBe("German,English");
  expect(attrs.get("aggregatorLanguageConfidence")).toBe("high");
  expect(attrs.get("aggregatorLanguageMatched")).toBe("GERMAN|DL(non-adjacent)");
  expect(attrs.get("aggregatorTitleNormalised")).toBe("true");
  expect(attrs.get("aggregatorTitleRewrites")).toBe("EAC3D→EAC3;+5.1");
});

test("mapItem title normalisation kind auto uses the TV episode anchor", () => {
  const item = mapItem(
    parsedItem({
      title: "Show.S01E01.EAC3D.1080p.WEB-DL",
      attrs: [],
    }),
    {
      indexer: indexer(),
      grabUrlBuilder: signingBuilder().grabUrlBuilder,
      titleNormalisation: { enabled: true, kind: "auto" },
    },
  ) as MappedItem;
  expect(item.title).toBe("Show.S01E01.EAC3.5.1.1080p.WEB-DL");
});
