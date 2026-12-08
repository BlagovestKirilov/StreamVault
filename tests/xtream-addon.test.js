// Stats and stable links live in a throwaway folder, never the repo
process.env.STATS_DIR = require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "sv-test-"));

const request = require("supertest");
const { app, epgTimeRange } = require("../src/addon");

// ─── Xtream account validation + subscription expiry ───

describe("Xtream account checks", () => {
  const xtream = require("../src/xtream");
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const test_ = (account, cats = [{ category_id: 1, category_name: "Sport" }]) => {
    jest.spyOn(xtream, "getLiveCategories").mockResolvedValue(cats);
    jest.spyOn(xtream, "getAccountInfo").mockResolvedValue(account);
    return request(app).post("/api/test").send({ type: "xtream", server: "http://example.com", username: "u", password: "p" });
  };
  const future = Math.floor(Date.now() / 1000) + 30 * 86400;
  const past = Math.floor(Date.now() / 1000) - 86400;
  afterEach(() => jest.restoreAllMocks());

  test.each([
    ["wrong login", { auth: 0 }, [], "Wrong username or password"],
    ["expired status", { auth: 1, status: "Expired" }, undefined, "Your account is expired"],
    ["banned status", { auth: 1, status: "Banned" }, undefined, "Your account is banned"],
    ["past expiry date", { auth: 1, status: "Active", exp_date: String(past) }, undefined, "Your account expired on"],
    ["no categories", { auth: 1, status: "Active", exp_date: String(future) }, [], "No live channels on this account"],
    ["empty list, no account info", null, [], "No live channels on this account"],
    ["a web page instead of Xtream data", { auth: 1, status: "Active" }, "<html>Welcome</html>", "doesn't answer like an Xtream server"],
  ])("fails for %s", async (_, account, cats, error) => {
    const res = await test_(account, cats);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toContain(error);
  });

  test("passes for an active account, and when the provider reports no account info", async () => {
    expect((await test_({ auth: 1, status: "Active", exp_date: String(future) })).body.ok).toBe(true);
    jest.restoreAllMocks();
    expect((await test_(null)).body.ok).toBe(true);
  });

  test("channel page shows when the subscription expires", async () => {
    jest.spyOn(xtream, "getLiveStreams").mockResolvedValue([{ stream_id: 5, name: "Delta" }]);
    jest.spyOn(xtream, "getLiveCategories").mockResolvedValue([]);
    jest.spyOn(xtream, "getShortEPG").mockResolvedValue([]);
    // A date 30 days ahead (was a fixed 2026-12-01, which became the past)
    jest.spyOn(xtream, "getAccountInfo").mockResolvedValue({ auth: 1, status: "Active", exp_date: String(future) });
    const cfg = enc({ t: "xtream", s: "http://example.com", u: "expiry-user", p: "p" });
    const res = await request(app).get(`/${cfg}/meta/tv/iptv_tv_5.json`);
    expect(res.body.meta.description).toContain(`🗓 Subscription expires ${new Date(future * 1000).toISOString().slice(0, 10)}`);
  });

  test("channel page warns when the subscription has expired", async () => {
    jest.spyOn(xtream, "getLiveStreams").mockResolvedValue([{ stream_id: 5, name: "Delta" }]);
    jest.spyOn(xtream, "getLiveCategories").mockResolvedValue([]);
    jest.spyOn(xtream, "getShortEPG").mockResolvedValue([]);
    jest.spyOn(xtream, "getAccountInfo").mockResolvedValue({ auth: 1, status: "Active", exp_date: String(past) });
    const cfg = enc({ t: "xtream", s: "http://example.com", u: "expired-user", p: "p" });
    const res = await request(app).get(`/${cfg}/meta/tv/iptv_tv_5.json`);
    expect(res.body.meta.description).toMatch(/⚠️ Subscription expired on \d{4}-\d{2}-\d{2}/);
  });
});

describe("epgTimeRange", () => {
  const entry = { start: "2026-10-12 20:00:00", end: "2026-10-12 21:00:00", start_timestamp: "1791824400", stop_timestamp: "1791828000" };
  test("formats in the viewer's timezone when known", () => {
    expect(epgTimeRange(entry, "Europe/Sofia")).toBe("20:00 - 21:00");
    expect(epgTimeRange(entry, "UTC")).toBe("17:00 - 18:00");
  });
  test("falls back to provider strings without (or with invalid) timezone", () => {
    expect(epgTimeRange(entry, "")).toBe("20:00 - 21:00");
    expect(epgTimeRange({ ...entry, start: "2026-10-12 09:00:00", end: "2026-10-12 10:00:00" }, "Not/AZone")).toBe("09:00 - 10:00");
  });
});

// ─── Stream formats the account allows (allowed_output_formats) ───

describe("stream formats the account allows", () => {
  const xtream = require("../src/xtream");
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  let users = 0;
  // Stream buttons for channel 7 (account cache is per login: a new user each time)
  const formatsFor = async (account) => {
    jest.spyOn(xtream, "getLiveStreams").mockResolvedValue([{ stream_id: 7, name: "North" }]);
    jest.spyOn(xtream, "getLiveCategories").mockResolvedValue([]);
    if (account instanceof Error) jest.spyOn(xtream, "getAccountInfo").mockRejectedValue(account);
    else jest.spyOn(xtream, "getAccountInfo").mockResolvedValue(account);
    const cfg = enc({ t: "xtream", s: "http://example.com", u: `formats-${users++}`, p: "p" });
    const { streams } = (await request(app).get(`/${cfg}/stream/tv/iptv_tv_7.json`)).body;
    return streams.map(s => s.name.split("\n")[1]);
  };
  const allowing = (formats) => ({ auth: 1, status: "Active", allowed_output_formats: formats });
  afterEach(() => jest.restoreAllMocks());

  test.each([
    ["both allowed", allowing(["m3u8", "ts"]), ["HLS", "TS"]],
    ["only TS", allowing(["ts"]), ["TS"]],
    ["only HLS, in upper case", allowing(["M3U8"]), ["HLS"]],
    ["mixed case with spaces", allowing([" Ts "]), ["TS"]],
    ["the names HLS / MPEGTS", allowing(["Hls"]), ["HLS"]],
    ["a comma-separated string", allowing("TS, m3u8"), ["HLS", "TS"]],
    ["only a format we don't offer (rtmp): both", allowing(["rtmp"]), ["HLS", "TS"]],
    ["an empty list: both", allowing([]), ["HLS", "TS"]],
    ["not reported: both", { auth: 1, status: "Active" }, ["HLS", "TS"]],
    ["no account info: both", null, ["HLS", "TS"]],
    ["account lookup failed: both", new Error("timeout of 15000ms exceeded"), ["HLS", "TS"]],
  ])("%s", async (_, account, expected) => {
    expect(await formatsFor(account)).toEqual(expected);
  });
});

// ─── Catch-up (TV archive) ───

describe("Xtream catch-up", () => {
  const xtream = require("../src/xtream");
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const b64 = (s) => Buffer.from(s).toString("base64");
  const now = Math.floor(Date.now() / 1000);
  // provider's local time string for a unix time (tests: provider runs on UTC)
  const local = (sec) => new Date(sec * 1000).toISOString().slice(0, 19).replace("T", " ");
  const slot = (start, mins, title, archive = 1) => ({
    start: local(start), start_timestamp: String(start), stop_timestamp: String(start + mins * 60),
    title: b64(title), has_archive: archive,
  });
  afterEach(() => jest.restoreAllMocks());

  const setup = (user, streams, table) => {
    jest.spyOn(xtream, "getLiveStreams").mockResolvedValue(streams);
    jest.spyOn(xtream, "getLiveCategories").mockResolvedValue([]);
    jest.spyOn(xtream, "getAccountInfo").mockResolvedValue({ auth: 1, status: "Active" });
    jest.spyOn(xtream, "getShortEPG").mockResolvedValue([]);
    const table_ = jest.spyOn(xtream, "getEpgTable").mockResolvedValue(table);
    return { cfg: enc({ t: "xtream", s: "http://example.com", u: user, p: "p", z: "UTC" }), table_ };
  };

  test("archived channels offer the running programme from the start, then past ones, newest first", async () => {
    const { cfg } = setup("cu-1", [{ stream_id: 9, name: "Delta News", tv_archive: 1, tv_archive_duration: "3" }], [
      slot(now - 3 * 3600, 60, "Old Show"),
      slot(now - 1800, 60, "Running Show"),
      slot(now - 2 * 3600, 60, "Not Recorded", 0),
      slot(now - 10 * 86400, 60, "Too Old"),
      slot(now + 3600, 60, "Future Show"),
    ]);
    const streams = (await request(app).get(`/${cfg}/stream/tv/iptv_tv_9.json`)).body.streams;
    expect(streams.slice(0, 2).map(s => s.name)).toEqual(["StreamVault\nHLS", "StreamVault\nTS"]);
    const catchup = streams.slice(2);
    expect(catchup).toHaveLength(2);
    expect(catchup[0].name).toBe("StreamVault\n▶ From start");
    expect(catchup[0].title).toMatch(/^From the start \d\d:\d\d - \d\d:\d\d Running Show\nDelta News$/);
    expect(catchup[1].name).toBe("StreamVault\n⏪ Catch-up");
    expect(catchup[1].title).toMatch(/Old Show\nDelta News$/);
    const start = local(now - 3 * 3600).replace(" ", ":").slice(0, 16).replace(/:(\d\d):(\d\d)$/, ":$1-$2");
    expect(catchup[1].url).toContain(`/play/${cfg}/timeshift/9/${start}/60/ts/`);
  });

  test("channels without an archive don't ask the provider for the guide table", async () => {
    const { cfg, table_ } = setup("cu-2", [{ stream_id: 4, name: "Echo", tv_archive: 0 }], []);
    const streams = (await request(app).get(`/${cfg}/stream/tv/iptv_tv_4.json`)).body.streams;
    expect(streams).toHaveLength(2);
    expect(table_).not.toHaveBeenCalled();
  });

  test("the channel page says how many days can be watched again", async () => {
    const { cfg } = setup("cu-3", [{ stream_id: 7, name: "Foxtrot", tv_archive: "1", tv_archive_duration: "7" }], []);
    const meta = (await request(app).get(`/${cfg}/meta/tv/iptv_tv_7.json`)).body.meta;
    expect(meta.description).toContain("⏪ Catch-up: past 7 days");
  });

  test("catch-up plays are counted once per person and programme, with unique users per day", async () => {
    const cfg = enc({ t: "xtream", s: "http://example.com:8080", u: "count-1", p: "p1" });
    const stats = async () => (await request(app).get("/stats").set("Fly-Client-IP", "192.0.2.230")).body;
    const today = new Date().toISOString().slice(0, 10);
    const row = (s) => s.history.find(r => r.date === today) || {};
    const play = (ip, start, method = "get") =>
      request(app)[method](`/play/${cfg}/timeshift/12/${start}/60/ts/Delta`).set("Fly-Client-IP", ip);
    const before = await stats();
    await play("203.0.113.61", "2026-10-27:20-00");
    await play("203.0.113.61", "2026-10-27:20-00"); // seeking / reconnect: same play
    await play("203.0.113.61", "2026-10-27:20-00", "head"); // link previews aren't plays
    await play("203.0.113.61", "2026-10-27:19-00"); // another programme
    await play("198.51.100.62", "2026-10-27:20-00"); // another person
    const after = await stats();
    expect(after.catchupPlaysTotal - before.catchupPlaysTotal).toBe(3);
    expect((row(after).catchupPlays || 0) - (row(before).catchupPlays || 0)).toBe(3);
    expect((row(after).catchupUsers || 0) - (row(before).catchupUsers || 0)).toBe(2);
  });

  test("/play/…/timeshift redirects to the provider's timeshift link; bad values are refused", async () => {
    const cfg = enc({ t: "xtream", s: "http://example.com:8080", u: "u1", p: "p1" });
    const ok = await request(app).get(`/play/${cfg}/timeshift/12/2026-10-27:20-00/60/ts/Delta`);
    expect(ok.status).toBe(302);
    expect(ok.headers.location).toBe("http://example.com:8080/timeshift/u1/p1/60/2026-10-27:20-00/12.ts");
    for (const bad of ["12/2026-10-27 20:00/60/ts", "12/2026-10-27:20-00/0/ts", "12/2026-10-27:20-00/2000/ts", "a.b/2026-10-27:20-00/60/ts", "12/2026-10-27:20-00/60/mp4"]) {
      expect((await request(app).get(`/play/${cfg}/timeshift/${bad}/x`)).status).toBe(400);
    }
  });
});

describe("Xtream catch-up without a guide on the server", () => {
  const xtream = require("../src/xtream");
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  afterEach(() => jest.restoreAllMocks());

  const setup = (user, account) => {
    jest.spyOn(xtream, "getLiveStreams").mockResolvedValue([
      { stream_id: 31, name: "Kilo UHD" },
      { stream_id: 30, name: "Kilo", tv_archive: 1, tv_archive_duration: "2" },
    ]);
    jest.spyOn(xtream, "getLiveCategories").mockResolvedValue([]);
    jest.spyOn(xtream, "getAccountInfo").mockResolvedValue(account);
    jest.spyOn(xtream, "getShortEPG").mockResolvedValue([]);
    jest.spyOn(xtream, "getEpgTable").mockResolvedValue([]); // recorded channel, no guide
    return enc({ t: "xtream", s: "http://example.com", u: user, p: "p", z: "UTC" });
  };

  test("the provider's UTC offset comes from server_info", () => {
    expect(xtream.serverUtcOffsetMin({ time_now: "2026-10-27 22:07:00", timestamp_now: Date.parse("2026-10-27T20:07:00Z") / 1000 })).toBe(120);
    expect(xtream.serverUtcOffsetMin({ time_now: "2026-10-27 15:37:30", timestamp_now: Date.parse("2026-10-27T20:07:30Z") / 1000 })).toBe(-270);
    expect(xtream.serverUtcOffsetMin({})).toBeNull();
    expect(xtream.serverUtcOffsetMin(undefined)).toBeNull();
    expect(xtream.serverUtcOffsetMin({ time_now: "garbage", timestamp_now: 1 })).toBeNull();
  });

  test("offers the last full hours on the provider's clock, newest first", async () => {
    jest.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-27T20:07:00Z"));
    const cfg = setup("slots-1", { auth: 1, status: "Active", serverUtcOffsetMin: 120 });
    const streams = (await request(app).get(`/${cfg}/stream/tv/iptv_tv_30.json`)).body.streams;
    const catchup = streams.filter(s => s.name === "StreamVault\n⏪ Catch-up");
    // 2-day archive: the last 24 hours one by one, then the day before in 3-hour blocks
    expect(catchup).toHaveLength(24 + 7);
    // provider 22:07 → last full hour 21:00–22:00 its time = 19:00–20:00 UTC
    expect(catchup[0].title).toBe("Today 19:00 - 20:00\nKilo");
    expect(catchup[0].url).toContain("/timeshift/30/2026-10-27:21-00/60/ts/");
    expect(catchup[23].url).toContain("/timeshift/30/2026-10-26:22-00/60/ts/");
    expect(catchup[24].title).toBe("Yesterday 17:00 - 20:00\nKilo");
    expect(catchup[24].url).toContain("/timeshift/30/2026-10-26:19-00/180/ts/");
    // the oldest block still starts inside the archive (2026-10-25 22:07 provider time)
    expect(catchup.at(-1).url).toContain("/timeshift/30/2026-10-26:01-00/180/ts/");
  });

  test("a failure while building catch-up still answers the live streams", async () => {
    jest.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-27T20:07:00Z"));
    // The oldest slots get a weekday label ("Sun 25.10"): make that formatter throw
    const RealFormat = Intl.DateTimeFormat;
    jest.spyOn(Intl, "DateTimeFormat").mockImplementation((locale, options) => {
      if (options?.weekday) throw new Error("formatter broke");
      return new RealFormat(locale, options);
    });
    jest.spyOn(console, "warn").mockImplementation(() => {});
    const cfg = setup("slots-broken", { auth: 1, status: "Active", serverUtcOffsetMin: 120 });
    const res = await request(app).get(`/${cfg}/stream/tv/iptv_tv_30.json`);
    // both versions of the tile (Kilo, Kilo UHD) still offer HLS + TS; only catch-up is gone
    expect(res.body.streams.map(s => s.name)).toEqual(["StreamVault\nHLS", "StreamVault\nTS", "StreamVault\nHLS", "StreamVault\nTS"]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("[CATCHUP] skipped"));
  });

  test("no provider clock offset: no guessed catch-up times", async () => {
    const cfg = setup("slots-2", { auth: 1, status: "Active" });
    const streams = (await request(app).get(`/${cfg}/stream/tv/iptv_tv_30.json`)).body.streams;
    expect(streams.some(s => s.name.includes("Catch-up"))).toBe(false);
  });

  test("a tile whose main version isn't recorded still gets catch-up from the one that is", async () => {
    const cfg = setup("slots-3", { auth: 1, status: "Active", serverUtcOffsetMin: 0 });
    const meta = (await request(app).get(`/${cfg}/meta/tv/iptv_tv_31.json`)).body.meta;
    expect(meta.description).toContain("⏪ Catch-up: past 2 days");
    const streams = (await request(app).get(`/${cfg}/stream/tv/iptv_tv_31.json`)).body.streams;
    expect(streams.filter(s => s.name.includes("Catch-up")).every(s => s.url.includes("/timeshift/30/"))).toBe(true);
  });
});

describe("Xtream stream links", () => {
  const xtream = require("../src/xtream");
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  afterEach(() => jest.restoreAllMocks());

  const setup = (user, account) => {
    jest.spyOn(xtream, "getLiveStreams").mockResolvedValue([{ stream_id: 41, name: "Lima", tv_archive: 1, tv_archive_duration: "1" }]);
    jest.spyOn(xtream, "getLiveCategories").mockResolvedValue([]);
    jest.spyOn(xtream, "getAccountInfo").mockResolvedValue(account);
    jest.spyOn(xtream, "getEpgTable").mockResolvedValue([]);
    return enc({ t: "xtream", s: "http://example.com:8080", u: user, p: "pw", z: "UTC" });
  };

  test("TS goes through /play (channel name in VLC), HLS straight to the provider (players resolve its segments there)", async () => {
    const cfg = setup("links-1", { auth: 1, status: "Active" });
    const streams = (await request(app).get(`/${cfg}/stream/tv/iptv_tv_41.json`)).body.streams;
    const ts = streams.find(s => s.name === "StreamVault\nTS");
    const hls = streams.find(s => s.name === "StreamVault\nHLS");
    expect(ts.url).toMatch(new RegExp(`/play/${cfg}/live/41/ts/Lima$`));
    expect(hls.url).toBe("http://example.com:8080/live/links-1/pw/41.m3u8");
  });

  test("catch-up on an HLS-only account links straight to the provider too", async () => {
    const cfg = setup("links-2", { auth: 1, status: "Active", allowed_output_formats: ["m3u8"], serverUtcOffsetMin: 0 });
    const streams = (await request(app).get(`/${cfg}/stream/tv/iptv_tv_41.json`)).body.streams;
    const catchup = streams.filter(s => s.name.includes("Catch-up"));
    expect(catchup.length).toBeGreaterThan(0);
    for (const s of catchup) expect(s.url).toMatch(/^http:\/\/example\.com:8080\/timeshift\/links-2\/pw\/60\/\d{4}-\d{2}-\d{2}:\d{2}-00\/41\.m3u8$/);
  });
});

// ─── Channel pages don't wait for slow providers; apps may reuse good answers ───

describe("channel page speed and reuse", () => {
  const xtream = require("../src/xtream");
  const { guideCacheUntil } = require("../src/xtream-addon");
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const nowSec = () => Math.floor(Date.now() / 1000);
  const show = (startOffset, endOffset, title) => ({
    start_timestamp: String(nowSec() + startOffset), stop_timestamp: String(nowSec() + endOffset), title: Buffer.from(title).toString("base64"),
  });
  const setup = (user) => {
    jest.spyOn(xtream, "getLiveStreams").mockResolvedValue([{ stream_id: 5, name: "Delta" }]);
    jest.spyOn(xtream, "getLiveCategories").mockResolvedValue([]);
    return enc({ t: "xtream", s: `http://${user}.example.com`, u: user, p: "p" });
  };
  afterEach(() => jest.restoreAllMocks());

  test("a slow guide/account doesn't hold the page; the next open has them and may be reused", async () => {
    const cfg = setup("slow-guide");
    let releaseGuide;
    let releaseAccount;
    jest.spyOn(xtream, "getShortEPG").mockImplementation(() => new Promise(r => { releaseGuide = () => r([show(-600, 1200, "Evening news")]); }));
    jest.spyOn(xtream, "getAccountInfo").mockImplementation(() => new Promise(r => { releaseAccount = () => r({ auth: 1, status: "Active" }); }));
    const started = Date.now();
    const first = await request(app).get(`/${cfg}/meta/tv/iptv_tv_5.json`);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(first.body.meta.name).toBe("Delta");
    expect(first.body.meta.description).not.toContain("TV Guide");
    expect(first.body.cacheMaxAge).toBeUndefined(); // partial page: not to be kept
    releaseGuide(); // the provider answers late: both land in the caches
    releaseAccount();
    await new Promise(r => setTimeout(r, 20));
    const second = await request(app).get(`/${cfg}/meta/tv/iptv_tv_5.json`);
    expect(second.body.meta.description).toContain("Evening news");
    expect(second.body.cacheMaxAge).toBe(120);
    expect(second.headers["cache-control"]).toMatch(/max-age=120/);
  }, 15000);

  test("a guide is kept until the programme on now ends (1 min to 1 h); none = 10 min", () => {
    const now = Date.now();
    expect(guideCacheUntil([show(-600, 1200, "a")], now)).toBe((nowSec() + 1200) * 1000);
    expect(guideCacheUntil([show(-600, 20, "a")], now)).toBe(now + 60 * 1000);
    expect(guideCacheUntil([show(-600, 5 * 3600, "a")], now)).toBe(now + 60 * 60 * 1000);
    expect(guideCacheUntil([], now)).toBe(now + 10 * 60 * 1000);
    expect(guideCacheUntil([{ title: "eA==" }], now)).toBe(now + 10 * 60 * 1000); // no times
  });

  test("the guide isn't fetched again while the programme is still on", async () => {
    const cfg = setup("guide-kept");
    const epg = jest.spyOn(xtream, "getShortEPG").mockResolvedValue([show(-600, 1200, "Film")]);
    jest.spyOn(xtream, "getAccountInfo").mockResolvedValue({ auth: 1, status: "Active" });
    await request(app).get(`/${cfg}/meta/tv/iptv_tv_5.json`);
    const realNow = Date.now();
    jest.spyOn(Date, "now").mockReturnValue(realNow + 5 * 60 * 1000); // 5 minutes later (was refetched after 3)
    await request(app).get(`/${cfg}/meta/tv/iptv_tv_5.json`);
    expect(epg).toHaveBeenCalledTimes(1);
  });

  test("channel lists and play options may be reused; error tiles may not", async () => {
    const cfg = setup("reuse-lists");
    jest.spyOn(xtream, "getAccountInfo").mockResolvedValue({ auth: 1, status: "Active" });
    jest.spyOn(xtream, "getShortEPG").mockResolvedValue([]);
    const list = await request(app).get(`/${cfg}/catalog/tv/iptv_live.json`);
    expect(list.body.cacheMaxAge).toBe(300);
    expect(list.body.staleError).toBe(86400);
    const streams = await request(app).get(`/${cfg}/stream/tv/iptv_tv_5.json`);
    expect(streams.body.cacheMaxAge).toBe(600);

    const down = enc({ t: "xtream", s: "http://down-provider.example.com", u: "u", p: "p" });
    xtream.getLiveStreams.mockRejectedValue(Object.assign(new Error("Request failed with status code 503"), { response: { status: 503 } }));
    const failed = await request(app).get(`/${down}/catalog/tv/iptv_live.json`);
    expect(failed.body.metas[0].id).toMatch(/^iptv_notice_/);
    expect(failed.body.cacheMaxAge).toBeUndefined();
    expect(failed.headers["cache-control"] || "").not.toMatch(/max-age/);
  });
});

// ─── Providers that ignore the category in get_live_streams ───

describe("Xtream categories: provider ignores category_id", () => {
  const xtream = require("../src/xtream");
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  afterEach(() => jest.restoreAllMocks());
  const ids = (res) => res.body.metas.map(m => m.id);
  const setup = (server, cats) => {
    jest.spyOn(xtream, "getLiveCategories").mockResolvedValue([
      { category_id: "1", category_name: "One" }, { category_id: "2", category_name: "Two" }, { category_id: "3", category_name: "Three" },
    ]);
    jest.spyOn(xtream, "getAccountInfo").mockResolvedValue(null);
    return enc({ t: "xtream", s: server, u: "u", p: "p", c: cats });
  };
  const whole = [
    { stream_id: 1, name: "A1", category_id: "1" }, { stream_id: 2, name: "B2", category_id: "2" },
    { stream_id: 3, name: "C3", category_id: "3" }, { stream_id: 4, name: "D2", category_id: "2" },
    { stream_id: 5, name: "E3", category_id: "3" }, { stream_id: 6, name: "F3", category_id: "3" },
  ];

  test("the whole list for every category: the rest are cancelled, only the chosen categories, no copies", async () => {
    const cfg = setup("http://ignores.example.com", "2,1,3");
    const signals = [];
    const live = jest.spyOn(xtream, "getLiveStreams").mockImplementation(async (_c, cat, opts) => {
      signals.push([cat, opts?.signal]);
      if (cat === "3") return new Promise(() => {}); // still downloading when the first two match
      return whole;
    });
    const res = await request(app).get(`/${cfg}/catalog/tv/iptv_live.json`);
    expect(live).toHaveBeenCalledTimes(3); // all at once, as always
    expect(signals.find(([cat]) => cat === "3")[1].aborted).toBe(true); // the third is cancelled
    expect(ids(res).sort()).toEqual(["iptv_tv_1", "iptv_tv_2", "iptv_tv_3", "iptv_tv_4", "iptv_tv_5", "iptv_tv_6"]);
  });

  test("a Favourites-type category (channels whose main category is elsewhere) keeps all its channels", async () => {
    const cfg = setup("http://favourites.example.com", "1,2");
    const favourites = [{ stream_id: 7, name: "Fav A", category_id: "3" }, { stream_id: 8, name: "Fav B", category_id: "2" }, { stream_id: 9, name: "Fav C", category_id: "3" }];
    jest.spyOn(xtream, "getLiveStreams").mockImplementation(async (_c, cat) => (cat === "1" ? favourites : [{ stream_id: 2, name: "B2", category_id: "2" }]));
    const res = await request(app).get(`/${cfg}/catalog/tv/iptv_live.json`);
    expect(ids(res).sort()).toEqual(["iptv_tv_2", "iptv_tv_7", "iptv_tv_8", "iptv_tv_9"]); // as before this change
  });

  test("one category, answer is not a list (expired account): no channels, no error", async () => {
    const cfg = setup("http://single-obj.example.com", "2");
    jest.spyOn(xtream, "getLiveStreams").mockResolvedValue({ user_info: { auth: 0 } });
    const res = await request(app).get(`/${cfg}/catalog/tv/iptv_live.json`);
    expect(res.status).toBe(200);
    expect(res.body.metas.every(m => m.id !== "iptv_notice_unknown")).toBe(true);
  });

  test("one category: the answer is used as it comes (nothing to compare)", async () => {
    const cfg = setup("http://single.example.com", "2");
    const live = jest.spyOn(xtream, "getLiveStreams").mockResolvedValue(whole);
    const res = await request(app).get(`/${cfg}/catalog/tv/iptv_live.json`);
    expect(live).toHaveBeenCalledTimes(1);
    expect(ids(res)).toHaveLength(6);
  });

  test("a provider that filters: one request per category, as before", async () => {
    const cfg = setup("http://filters.example.com", "1,2");
    const live = jest.spyOn(xtream, "getLiveStreams").mockImplementation(async (_c, cat) => whole.filter(i => i.category_id === cat));
    const res = await request(app).get(`/${cfg}/catalog/tv/iptv_live.json`);
    expect(live).toHaveBeenCalledTimes(2);
    expect(ids(res).sort()).toEqual(["iptv_tv_1", "iptv_tv_2", "iptv_tv_4"]);
  });

  test("a channel in two chosen categories shows once; channels without a category are kept", async () => {
    const cfg = setup("http://nocat.example.com", "1,2");
    jest.spyOn(xtream, "getLiveStreams").mockImplementation(async (_c, cat) =>
      cat === "1" ? [{ stream_id: 9, name: "Shared" }, { stream_id: 10, name: "Only1" }] : [{ stream_id: 9, name: "Shared" }]);
    const res = await request(app).get(`/${cfg}/catalog/tv/iptv_live.json`);
    expect(ids(res).sort()).toEqual(["iptv_tv_10", "iptv_tv_9"]);
  });

  test("a few channels naming another category is normal (not treated as the whole list)", async () => {
    const cfg = setup("http://fewothers.example.com", "1,2");
    const live = jest.spyOn(xtream, "getLiveStreams").mockImplementation(async (_c, cat) => cat === "1"
      ? [{ stream_id: 1, name: "A", category_id: "1" }, { stream_id: 5, name: "E", category_id: "1" }, { stream_id: 6, name: "Multi", category_id: "3" }]
      : [{ stream_id: 2, name: "B", category_id: "2" }]);
    const res = await request(app).get(`/${cfg}/catalog/tv/iptv_live.json`);
    expect(live).toHaveBeenCalledTimes(2);
    expect(ids(res)).toContain("iptv_tv_6"); // kept, as before
  });
});

// ─── Channel limit: 10,000 per setup, for Xtream as for M3U ───

describe("Xtream channel limit", () => {
  const xtream = require("../src/xtream");
  const { MAX_XTREAM_CHANNELS } = require("../src/xtream-addon");
  const { dayRow } = require("../src/stats");
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  afterEach(() => jest.restoreAllMocks());
  const pad = (n) => String(n).padStart(5, "0");
  // The provider sends Beta's channels first, then Alpha's
  const beta = Array.from({ length: 5000 }, (_, i) => ({ stream_id: 20000 + i, name: `B ${pad(i)}`, category_id: "2" }));
  const alpha = Array.from({ length: 7000 }, (_, i) => ({ stream_id: 10000 + i, name: `A ${pad(i)}`, category_id: "1" }));
  const setup = (server, picked = "") => {
    jest.spyOn(xtream, "getLiveCategories").mockResolvedValue([{ category_id: "1", category_name: "Alpha" }, { category_id: "2", category_name: "Beta" }]);
    jest.spyOn(xtream, "getAccountInfo").mockResolvedValue(null);
    jest.spyOn(xtream, "getLiveStreams").mockImplementation(async (_c, cat) => {
      if (cat === "1") return alpha;
      if (cat === "2") return beta;
      return [...beta, ...alpha];
    });
    return enc({ t: "xtream", s: server, u: "u", p: "p", c: picked });
  };
  const found = (cfg, name) => request(app).get(`/${cfg}/catalog/tv/iptv_live/search=${encodeURIComponent(name)}.json`).then(r => r.body.metas.some(m => m.name === name));

  test("over the limit, nothing picked: sorted first, then cut — categories A–Z; tile, log and counter", async () => {
    expect(MAX_XTREAM_CHANNELS).toBe(10000);
    const cfg = setup("http://huge.example.com");
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const before = dayRow().cutXtreamLists || 0;
    const res = await request(app).get(`/${cfg}/catalog/tv/iptv_live.json`);
    expect(res.body.metas[0].id).toBe("iptv_notice_list_cut");
    expect(res.body.metas[0].name).toBe("⚠️ Very big channel list");
    expect(dayRow().cutXtreamLists).toBe(before + 1);
    expect(warn).toHaveBeenCalledWith("[LIST] Xtream list of 12000 channels cut to 10000");
    // All of Alpha (7,000) and the first 3,000 of Beta — not the provider's order (Beta first)
    expect(await found(cfg, "A 06999")).toBe(true);
    expect(await found(cfg, "B 02999")).toBe(true);
    expect(await found(cfg, "B 03000")).toBe(false);
    // The tile's page says what to do; later pages and search show no tile
    const meta = await request(app).get(`/${cfg}/meta/tv/iptv_notice_list_cut.json`);
    expect(meta.body.meta.description).toMatch(/shows the first 10,000 .*pick only the categories you watch/);
    const page2 = await request(app).get(`/${cfg}/catalog/tv/iptv_live/skip=100.json`);
    expect(page2.body.metas.some(m => m.id === "iptv_notice_list_cut")).toBe(false);
    // The same list loaded again (its cache ran out) is not counted a second time that day
    const { xtreamCache } = require("../src/cache");
    xtreamCache.clear();
    await request(app).get(`/${cfg}/catalog/tv/iptv_live.json`);
    expect(dayRow().cutXtreamLists).toBe(before + 1);
  }, 30000);

  test("over the limit with picked categories: the user's order decides what is kept", async () => {
    const cfg = setup("http://picked.example.com", "2,1"); // Beta first, then Alpha
    jest.spyOn(console, "warn").mockImplementation(() => {});
    await request(app).get(`/${cfg}/catalog/tv/iptv_live.json`);
    expect(await found(cfg, "B 04999")).toBe(true);  // all 5,000 of Beta
    expect(await found(cfg, "A 04999")).toBe(true);  // the first 5,000 of Alpha
    expect(await found(cfg, "A 05000")).toBe(false);
  }, 30000);

  test("a list within the limit is untouched (no tile, not counted)", async () => {
    const cfg = setup("http://within.example.com", "2"); // 5,000 channels
    const before = dayRow().cutXtreamLists || 0;
    const res = await request(app).get(`/${cfg}/catalog/tv/iptv_live.json`);
    expect(res.body.metas.some(m => m.id === "iptv_notice_list_cut")).toBe(false);
    expect(dayRow().cutXtreamLists || 0).toBe(before);
    expect(await found(cfg, "B 04999")).toBe(true);
  });
});

describe("channels per Xtream category (configure page)", () => {
  const { Readable } = require("node:stream");
  const xtream = require("../src/xtream");
  afterEach(() => jest.restoreAllMocks());

  test("the list is only counted while it downloads: nothing is kept", async () => {
    const list = [{ stream_id: 1, category_id: "5" }, { stream_id: 2, category_id: "5" }, { stream_id: 3, category_id: 7 }, { stream_id: 4 }];
    const seen = [];
    const kept = await xtream.readLiveStreamList(Readable.from([Buffer.from(JSON.stringify(list))]), undefined, (ch) => seen.push(ch.stream_id));
    expect(seen).toEqual([1, 2, 3, 4]);
    expect(kept).toEqual([]);
  });

  test("POST /api/xtream-counts answers the counts, the total and the limit", async () => {
    const count = jest.spyOn(xtream, "countLiveStreams").mockResolvedValue({ total: 4, byCategory: { 5: 2, 7: 1, "": 1 } });
    const res = await request(app).post("/api/xtream-counts").send({ server: "http://example.com", username: "counts-ok", password: "p" });
    expect(res.body).toEqual({ ok: true, total: 4, counts: { 5: 2, 7: 1, "": 1 }, limit: 10000 });
    expect(count).toHaveBeenCalledWith({ server: "http://example.com", username: "counts-ok", password: "p" });
  });

  test("a provider failure just means no counts (the page works without them)", async () => {
    jest.spyOn(xtream, "countLiveStreams").mockRejectedValue(new Error("Request failed with status code 503"));
    const res = await request(app).post("/api/xtream-counts").send({ server: "http://example.com", username: "counts-down", password: "p" });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    const missing = await request(app).post("/api/xtream-counts").send({ server: "http://example.com" });
    expect(missing.status).toBe(400);
  });
});

describe("M3U playlist cut at the limit shows the same tile", () => {
  const m3uMod = require("../src/m3u");
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  afterEach(() => jest.restoreAllMocks());
  const playlist = "#EXTM3U\n#EXTINF:-1 group-title=\"News\",One\nhttp://example.com/live/1.ts\n#EXTINF:-1 group-title=\"News\",Two\nhttp://example.com/live/2.ts";

  test("cut: first tile on the first page of the main row; not in search", async () => {
    jest.spyOn(m3uMod, "parseM3U").mockResolvedValue({ ...m3uMod.parseM3UContent(playlist), cut: true });
    const cfg = enc({ t: "m3u", m: "http://cut-tile.example.com/l.m3u" });
    const res = await request(app).get(`/${cfg}/catalog/tv/iptv_live.json`);
    expect(res.body.metas[0].id).toBe("iptv_notice_list_cut");
    expect(res.body.metas).toHaveLength(3);
    const search = await request(app).get(`/${cfg}/catalog/tv/iptv_live/search=One.json`);
    expect(search.body.metas.some(m => m.id === "iptv_notice_list_cut")).toBe(false);
  });

  test("not cut: no tile", async () => {
    jest.spyOn(m3uMod, "parseM3U").mockResolvedValue(m3uMod.parseM3UContent(playlist));
    const res = await request(app).get(`/${enc({ t: "m3u", m: "http://not-cut.example.com/l.m3u" })}/catalog/tv/iptv_live.json`);
    expect(res.body.metas.some(m => m.id === "iptv_notice_list_cut")).toBe(false);
  });
});

describe("the 'over the limit' question is counted", () => {
  const { dayRow } = require("../src/stats");

  test("shown / back / anyway each count once per request; anything else is refused", async () => {
    const before = { ...dayRow() };
    const send = (choice) => request(app).post("/api/limit-choice").send({ choice });
    expect((await send("shown")).body).toEqual({ ok: true });
    await send("shown");
    await send("back");
    await send("anyway");
    expect(dayRow().limitShown).toBe((before.limitShown || 0) + 2);
    expect(dayRow().limitBack).toBe((before.limitBack || 0) + 1);
    expect(dayRow().limitAnyway).toBe((before.limitAnyway || 0) + 1);
    for (const bad of ["toString", "launches", "", undefined]) {
      expect((await send(bad)).status).toBe(400);
    }
    expect(dayRow().launches).toBe(before.launches); // no other counter can be reached through it
  });
});
