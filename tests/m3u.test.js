// Stats and stable links live in a throwaway folder, never the repo
process.env.STATS_DIR = require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "sv-test-"));

const request = require("supertest");
const { app, parseConfigPath } = require("../src/addon");
const { parseM3UContent } = require("../src/m3u");

// ─── M3U parser ───

describe("parseM3UContent", () => {
  test("parses valid M3U content", () => {
    const content = `#EXTM3U
#EXTINF:-1 tvg-id="ch1" tvg-name="Channel 1" tvg-logo="http://logo.png" group-title="News",Channel 1
http://stream1.example.com/live.m3u8
#EXTINF:-1 tvg-id="ch2" tvg-name="Channel 2" group-title="Sports",Channel 2
http://stream2.example.com/live.m3u8`;

    const { channels, categories } = parseM3UContent(content);
    expect(channels).toHaveLength(2);
    expect(channels[0].name).toBe("Channel 1");
    expect(channels[0].logo).toBe("http://logo.png");
    expect(channels[0].group).toBe("News");
    expect(channels[0].url).toBe("http://stream1.example.com/live.m3u8");
    expect(channels[1].name).toBe("Channel 2");
    expect(channels[1].group).toBe("Sports");
    expect(Object.keys(categories)).toHaveLength(2);
    expect(categories["News"]).toHaveLength(1);
    expect(categories["Sports"]).toHaveLength(1);
  });

  test("handles empty content", () => {
    const { channels } = parseM3UContent("");
    expect(channels).toHaveLength(0);
  });

  test("handles missing group-title", () => {
    const content = `#EXTM3U
#EXTINF:-1,No Group Channel
http://stream.example.com/live.m3u8`;
    const { channels } = parseM3UContent(content);
    expect(channels).toHaveLength(1);
    expect(channels[0].group).toBe("Uncategorized");
  });

  test("detects VOD by file extension", () => {
    const content = `#EXTM3U
#EXTINF:-1,Movie Title
http://example.com/movie.mp4`;
    const { channels } = parseM3UContent(content);
    expect(channels[0].type).toBe("movie");
  });

  test("detects series by group title", () => {
    const content = `#EXTM3U
#EXTINF:-1 group-title="Series",My Show S01E01
http://example.com/show.m3u8`;
    const { channels } = parseM3UContent(content);
    expect(channels[0].type).toBe("series");
  });

  test("gives entries sharing a tvg-id unique ids, first keeps the bare id", () => {
    const content = `#EXTM3U
#EXTINF:-1 tvg-id="alpha.bg",Alpha HD
http://example.com/btv_hd.m3u8
#EXTINF:-1 tvg-id="alpha.bg",Alpha FHD
http://example.com/btv_fhd.m3u8
#EXTINF:-1 tvg-id="alpha.bg",Alpha UHD
http://example.com/btv_uhd.m3u8`;
    const { channels } = parseM3UContent(content);
    expect(channels.map(c => c.id)).toEqual(["alpha.bg", "alpha.bg_v2", "alpha.bg_v3"]);
    expect(channels.every(c => c.tvgId === "alpha.bg")).toBe(true);
  });

  test("captures #EXTVLCOPT headers for the next entry only", () => {
    const content = `#EXTM3U
#EXTINF:-1,Channel A
#EXTVLCOPT:http-user-agent=MyAgent/1.0
#EXTVLCOPT:http-referrer=http://ref.example.com/
#EXTVLCOPT:network-caching=1000
http://example.com/a.m3u8
#EXTINF:-1,Channel B
http://example.com/b.m3u8`;
    const { channels } = parseM3UContent(content);
    expect(channels[0].headers).toEqual({ "User-Agent": "MyAgent/1.0", Referer: "http://ref.example.com/" });
    expect(channels[1].headers).toBeUndefined();
  });

  test("captures #EXTHTTP JSON headers", () => {
    const content = `#EXTM3U
#EXTINF:-1,Channel A
#EXTHTTP:{"User-Agent":"Agent","Referer":"http://r.example.com"}
http://example.com/a.m3u8`;
    const { channels } = parseM3UContent(content);
    expect(channels[0].headers).toEqual({ "User-Agent": "Agent", Referer: "http://r.example.com" });
  });

  test("splits Kodi-style pipe headers off the URL", () => {
    const content = `#EXTM3U
#EXTINF:-1,Channel A
http://example.com/a.m3u8|User-Agent=Agent%2F2&Referer=http://r.example.com`;
    const { channels } = parseM3UContent(content);
    expect(channels[0].url).toBe("http://example.com/a.m3u8");
    expect(channels[0].headers).toEqual({ "User-Agent": "Agent/2", Referer: "http://r.example.com" });
  });

  test("ignores header values containing line breaks", () => {
    const content = `#EXTM3U
#EXTINF:-1,Channel A
#EXTHTTP:{"User-Agent":"bad\\r\\nX-Injected: 1"}
http://example.com/a.m3u8`;
    const { channels } = parseM3UContent(content);
    expect(channels[0].headers).toBeUndefined();
  });
});

// ─── M3U group selection ───

describe("M3U group selection", () => {
  const m3u = require("../src/m3u");
  const playlist = `#EXTM3U
#EXTINF:-1 tvg-id="a" group-title="Sports",A
http://example.com/a.m3u8
#EXTINF:-1 group-title="News",B
http://example.com/b.m3u8
#EXTINF:-1 group-title="Sports",C
http://example.com/c.m3u8`;
  afterEach(() => jest.restoreAllMocks());

  test("parser keeps only selected groups with the same ids as unfiltered", () => {
    const all = m3u.parseM3UContent(playlist).channels;
    const sports = m3u.parseM3UContent(playlist, ["Sports"]).channels;
    expect(sports.map(c => c.name)).toEqual(["A", "C"]);
    expect(sports.map(c => c.id)).toEqual([all[0].id, all[2].id]);
  });

  test("config g round-trips through /api/encrypt and parseConfigPath", async () => {
    const res = await request(app).post("/api/encrypt").send({ t: "m3u", m: "http://example.com/x.m3u", g: JSON.stringify(["Sports", "A, B & C"]) });
    expect(parseConfigPath(res.body.config).groups).toEqual(["Sports", "A, B & C"]);
  });

  test("invalid or missing g means all groups", () => {
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(parseConfigPath(enc({ t: "m3u", m: "http://e.com/x", g: "{not json" })).groups).toEqual([]);
    expect(parseConfigPath(enc({ t: "m3u", m: "http://e.com/x" })).groups).toEqual([]);
  });

  test("/api/encrypt rejects a group list that would be truncated", async () => {
    const g = JSON.stringify(Array.from({ length: 200 }, (_, i) => `Group number ${i}`));
    const res = await request(app).post("/api/encrypt").send({ t: "m3u", m: "http://example.com/x.m3u", g });
    expect(res.status).toBe(400);
  });

  test("catalog and genre options only contain the selected groups", async () => {
    const spy = jest.spyOn(m3u, "parseM3U").mockImplementation(async (_url, groups) => m3u.parseM3UContent(playlist, groups));
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const cfg = enc({ t: "m3u", m: "http://groups-test.example.com/x.m3u", g: JSON.stringify(["Sports"]) });
    const cat = await request(app).get(`/${cfg}/catalog/tv/iptv_live.json`);
    expect(cat.body.metas.map(m => m.name)).toEqual(["A", "C"]);
    expect(spy).toHaveBeenCalledWith("http://groups-test.example.com/x.m3u", ["Sports"]);
  });

  test("POST /api/m3u-groups returns groups with counts", async () => {
    jest.spyOn(m3u, "parseM3UGroups").mockResolvedValue([{ name: "Sports", count: 2 }, { name: "News", count: 1 }]);
    const res = await request(app).post("/api/m3u-groups").send({ m3uUrl: "http://example.com/x.m3u" });
    expect(res.body.groups).toEqual([{ name: "Sports", count: 2 }, { name: "News", count: 1 }]);
  });

  test("POST /api/m3u-groups blocks private URLs", async () => {
    const res = await request(app).post("/api/m3u-groups").send({ m3uUrl: "http://192.168.1.1/x.m3u" });
    expect(res.status).toBe(400);
  });
});

// ─── Playlists cut at the 10,000-live-channel cap ───

describe("M3U cap: is the playlist really cut?", () => {
  const { Readable } = require("node:stream");
  const axios = require("axios");
  const urlguard = require("../src/urlguard");
  const m3uMod = require("../src/m3u");
  afterEach(() => jest.restoreAllMocks());
  const live = (n, from = 0) => Array.from({ length: n }, (_, i) => `#EXTINF:-1,Live ${from + i}\nhttp://example.com/live/${from + i}.ts`).join("\n");
  const parse = (body) => {
    jest.spyOn(urlguard, "assertExternalUrl").mockResolvedValue();
    jest.spyOn(axios, "get").mockResolvedValue({ data: Readable.from([`#EXTM3U\n${body}\n`]) });
    return m3uMod.parseM3U("http://example.com/cap.m3u");
  };

  test("more live channels than the cap: first 10,000 kept, marked cut", async () => {
    const r = await parse(live(10005));
    expect(r.channels).toHaveLength(10000);
    expect(r.channels.at(-1).name).toBe("Live 9999");
    expect(r.cut).toBe(true);
  });

  test("exactly 10,000 live channels: not cut", async () => {
    const r = await parse(live(10000));
    expect(r.channels).toHaveLength(10000);
    expect(r.cut).toBeUndefined();
  });

  const films = (n) => Array.from({ length: n }, (_, i) => `#EXTINF:-1,Film ${i}\nhttp://example.com/movie/${i}.mp4`).join("\n");

  test("10,000 live channels followed only by movies: not cut (no live channel was lost)", async () => {
    const r = await parse(`${live(10000)}\n${films(500)}`);
    expect(r.channels).toHaveLength(10000);
    expect(r.cut).toBeUndefined();
  });

  test("live channels mixed with movies after the cap: cut (a live one follows within the next entries)", async () => {
    const r = await parse(`${live(10000)}\n${films(50)}\n#EXTINF:-1,Live late\nhttp://example.com/live/x.ts\n${films(500)}`);
    expect(r.channels).toHaveLength(10000);
    expect(r.channels.at(-1).name).toBe("Live 9999");
    expect(r.cut).toBe(true);
  });
});

describe("cut M3U playlists are counted once per playlist per day", () => {
  const m3uMod = require("../src/m3u");
  const { dayRow } = require("../src/stats");
  const request = require("supertest");
  const { app } = require("../src/addon");
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  afterEach(() => jest.restoreAllMocks());

  test("the same playlist reloaded counts once; another one counts again", async () => {
    jest.spyOn(m3uMod, "parseM3U").mockResolvedValue({ ...m3uMod.parseM3UContent("#EXTM3U\n#EXTINF:-1,One\nhttp://example.com/1.ts"), cut: true });
    const before = dayRow().cutM3uLists || 0;
    const open = (url) => request(app).get(`/${enc({ t: "m3u", m: url })}/catalog/tv/iptv_live.json`);
    await open("http://cut-a.example.com/l.m3u");
    const { m3uCache } = require("../src/cache");
    m3uCache.clear(); // as if the 10-minute refresh downloaded it again
    await open("http://cut-a.example.com/l.m3u");
    expect(dayRow().cutM3uLists).toBe(before + 1);
    await open("http://cut-b.example.com/l.m3u");
    expect(dayRow().cutM3uLists).toBe(before + 2);
  });
});

// ─── Limits while a playlist downloads (2026-12-07 out-of-memory kill) ───

describe("a link that is not a playlist can't fill the memory", () => {
  const { Readable } = require("node:stream");
  const axios = require("axios");
  const urlguard = require("../src/urlguard");
  const m3uMod = require("../src/m3u");
  const { providerErrorKey } = require("../src/stats");
  afterEach(() => jest.restoreAllMocks());
  // The body as a stream of chunks; `pulled` counts how many were read
  const serve = (chunks) => {
    const state = { pulled: 0 };
    const source = Readable.from((function* () { for (const c of chunks) { state.pulled++; yield Buffer.from(c); } })());
    jest.spyOn(urlguard, "assertExternalUrl").mockResolvedValue();
    jest.spyOn(axios, "get").mockResolvedValue({ data: source });
    return { state, source };
  };
  const MB = "x".repeat(1024 * 1024);

  test("text with no line break (an API link's one-line JSON): stopped after ~1 MB, not kept whole", async () => {
    const { state, source } = serve(Array.from({ length: 200 }, () => MB)); // 200 MB on one line
    const e = await m3uMod.parseM3U("http://example.com/one-line").catch(err => err);
    expect(e.message).toBe("Not a playlist: no line break in over 1 MB");
    expect(providerErrorKey(e)).toBe("not_playlist");
    expect(state.pulled).toBeLessThan(10);   // nowhere near the 200 chunks
    expect(source.destroyed).toBe(true);     // the download is closed
    // Test Connection reads groups the same way
    serve(Array.from({ length: 50 }, () => MB));
    await expect(m3uMod.parseM3UGroups("http://example.com/one-line")).rejects.toThrow("Not a playlist");
  });

  test("a normal playlist is read exactly as before (LF, CRLF and CR-only line endings)", async () => {
    const lines = ["#EXTM3U", "#EXTINF:-1 group-title=\"News\",One", "http://example.com/live/1.ts", "#EXTINF:-1 group-title=\"News\",Two", "http://example.com/live/2.ts"];
    for (const eol of ["\n", "\r\n", "\r"]) {
      serve([lines.join(eol)]);
      const r = await m3uMod.parseM3U("http://example.com/ok.m3u");
      expect(r.channels.map(c => c.name)).toEqual(["One", "Two"]);
    }
  });

  test("long lines up to the limit are fine; many lines can add up to far more than 1 MB", async () => {
    const big = Array.from({ length: 30 }, (_, i) => `#EXTINF:-1,Ch ${i} ${"y".repeat(200 * 1024)}\nhttp://example.com/live/${i}.ts\n`); // ~6 MB, lines of 200 KB
    serve(big);
    const r = await m3uMod.parseM3U("http://example.com/long-lines.m3u");
    expect(r.channels).toHaveLength(30);
  });
});

describe("Xtream small calls are capped well below the list limit", () => {
  test("the shared client refuses JSON answers over 10 MB", () => {
    let options;
    jest.isolateModules(() => {
      const axios = require("axios"); // the copy this fresh xtream.js will use
      const create = jest.spyOn(axios, "create");
      require("../src/xtream");
      options = create.mock.calls.at(-1)[0];
    });
    expect(options.maxContentLength).toBe(10 * 1024 * 1024);
    expect(options.maxBodyLength).toBe(10 * 1024 * 1024);
  });
});
