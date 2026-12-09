// Stats and stable links live in a throwaway folder, never the repo
process.env.STATS_DIR = require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "sv-test-"));

const request = require("supertest");
const { app, decryptConfig, formatAccountInfo } = require("../src/addon");

// ─── Configure page: one-step check + edit installed setup ───

describe("configure page API", () => {
  const m3u = require("../src/m3u");
  const xtream = require("../src/xtream");
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  afterEach(() => jest.restoreAllMocks());

  test("M3U test returns the groups (one download for test + picker)", async () => {
    const spy = jest.spyOn(m3u, "parseM3UGroups").mockResolvedValue([{ name: "Sports", count: 2 }, { name: "News", count: 1 }]);
    const parse = jest.spyOn(m3u, "parseM3U");
    const res = await request(app).post("/api/test").send({ type: "m3u", m3uUrl: "http://example.com/check-test.m3u" });
    expect(res.body).toEqual({ ok: true, message: "Connected! Found 3 channels.", groups: [{ name: "Sports", count: 2 }, { name: "News", count: 1 }] });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(parse).not.toHaveBeenCalled(); // no full channel list held for a test
  });

  test("M3U test fails clearly for a playlist without live channels", async () => {
    jest.spyOn(m3u, "parseM3UGroups").mockResolvedValue([]);
    const res = await request(app).post("/api/test").send({ type: "m3u", m3uUrl: "http://example.com/empty-test.m3u" });
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toMatch(/No live channels/);
  });

  test("Xtream test returns its categories", async () => {
    jest.spyOn(xtream, "getLiveCategories").mockResolvedValue([{ category_id: 7, category_name: "Sport" }]);
    jest.spyOn(xtream, "getAccountInfo").mockResolvedValue(null);
    const res = await request(app).post("/api/test").send({ type: "xtream", server: "http://example.com", username: "u", password: "p" });
    expect(res.body.ok).toBe(true);
    expect(res.body.categories).toEqual([{ category_id: 7, category_name: "Sport" }]);
  });

  test("GET /api/config returns an install's settings for editing", async () => {
    const xt = await request(app).post("/api/encrypt").send({ t: "xtream", s: "http://example.com", u: "u", p: "p", c: "1,2" });
    const r1 = await request(app).get(`/api/config/${xt.body.config}`);
    expect(r1.headers["cache-control"]).toBe("no-store");
    expect(r1.body).toEqual({ type: "xtream", server: "http://example.com", username: "u", password: "p", categories: ["1", "2"], homeRows: 8 });

    const r2 = await request(app).get(`/api/config/${enc({ t: "m3u", m: "http://e.com/x.m3u", g: JSON.stringify(["News"]) })}`);
    expect(r2.body).toEqual({ type: "m3u", m3uUrl: "http://e.com/x.m3u", categories: ["News"], homeRows: 8 });
  });

  test("GET /api/config rejects an invalid link", async () => {
    const res = await request(app).get("/api/config/garbage");
    expect(res.status).toBe(400);
  });

  test("the use-http:// hint only goes to https:// addresses", async () => {
    const sslError = new Error("write EPROTO error:0A00010B:SSL routines:tls_validate_record_header:wrong version number");
    jest.spyOn(m3u, "parseM3UGroups").mockRejectedValue(sslError);
    const https = await request(app).post("/api/test").send({ type: "m3u", m3uUrl: "https://example.com/hint-ssl.m3u" });
    expect(https.body.error).toMatch(/start with http:\/\/ instead of https:\/\//);
    const http = await request(app).post("/api/test").send({ type: "m3u", m3uUrl: "http://example.com/hint-ssl2.m3u" });
    expect(http.body.error).toMatch(/secure-connection \(SSL\) problem/);
    expect(http.body.error).not.toMatch(/instead of https/);
  });

  test("a 403 Test Connection explains the provider refused StreamVault's server", async () => {
    jest.spyOn(m3u, "parseM3UGroups").mockRejectedValue(new Error("Request failed with status code 403"));
    const res = await request(app).post("/api/test").send({ type: "m3u", m3uUrl: "http://example.com/hint-403.m3u" });
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toMatch(/refused the connection from StreamVault's server/);
  });

  test("StreamVault's own address as the provider gets a clear answer, without asking itself", async () => {
    const parse = jest.spyOn(m3u, "parseM3UGroups");
    const test_ = (body) => request(app).post("/api/test").set("Host", "streamvault.test").send(body);
    const asM3u = await test_({ type: "m3u", m3uUrl: "https://streamvault.test/s-abcdefabcdef/manifest.json" });
    expect(asM3u.status).toBe(400);
    expect(asM3u.body).toEqual({ ok: false, error: expect.stringMatching(/This is a StreamVault link/) });
    const asXtream = await test_({ type: "xtream", server: "https://STREAMVAULT.test/", username: "u", password: "p" });
    expect(asXtream.body.error).toMatch(/This is a StreamVault link/);
    expect(parse).not.toHaveBeenCalled();
    // another server is tested as usual
    parse.mockRejectedValue(new Error("Request failed with status code 404"));
    const other = await test_({ type: "m3u", m3uUrl: "http://example.com/other-host.m3u" });
    expect(other.body.error).toMatch(/doesn't recognise/);
    expect(parse).toHaveBeenCalled();
  });

  test("a 404 Test Connection says the login / link isn't recognised", async () => {
    jest.spyOn(m3u, "parseM3UGroups").mockRejectedValue(new Error("Request failed with status code 404"));
    const res = await request(app).post("/api/test").send({ type: "m3u", m3uUrl: "http://example.com/hint-404.m3u" });
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toMatch(/doesn't recognise this login or link \(404\)/);
  });

  test("Test Connection inputs rejected before contacting the provider are counted by reason", async () => {
    const { dayRow } = require("../src/stats");
    const before = (r) => dayRow().testRejects?.[r[0]]?.[r[1]] || 0;
    const missing = before(["test (xtream)", "missing"]);
    const playlist = before(["test (xtream)", "playlist_link"]);
    const m3uMissing = before(["test (m3u)", "missing"]);

    let res = await request(app).post("/api/test").send({ type: "xtream", server: "http://reject-count.example.com", username: "" });
    expect(res.status).toBe(400);
    res = await request(app).post("/api/test").send({ type: "xtream", server: "http://reject-count.example.com/list.m3u", username: "a", password: "b" });
    expect(res.status).toBe(400);
    res = await request(app).post("/api/test").send({ type: "m3u" });
    expect(res.status).toBe(400);

    const row = dayRow().testRejects;
    expect(row["test (xtream)"].missing).toBe(missing + 1);
    expect(row["test (xtream)"].playlist_link).toBe(playlist + 1);
    expect(row["test (m3u)"].missing).toBe(m3uMissing + 1);
  });

  test("a playlist over the 50 MB limit says it is too big and suggests the Xtream login", async () => {
    jest.spyOn(m3u, "parseM3UGroups").mockRejectedValue(new Error("maxContentLength size of 52428800 exceeded"));
    const res = await request(app).post("/api/test").send({ type: "m3u", m3uUrl: "http://example.com/hint-big.m3u" });
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toMatch(/too big for StreamVault\. .*Xtream login/);
  });

  test("an oversized request gets a short JSON answer, counted under its route", async () => {
    const huge = "#EXTINF:-1,Channel\nhttp://example.com/1.m3u8\n".repeat(600); // ~27 KB of pasted playlist
    const res = await request(app).post("/api/test").send({ type: "m3u", m3uUrl: huge });
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ ok: false, error: expect.stringMatching(/paste the playlist link/) });
    const today = new Date().toISOString().slice(0, 10);
    const row = (await request(app).get("/stats")).body.history.find(r => r.date === today);
    expect(row.responseErrors["POST /api/test"]["413"]).toBeGreaterThanOrEqual(1);
  });

  test("an Xtream selection too long to store is refused, not cut off", async () => {
    const ids = Array.from({ length: 500 }, (_, i) => 10000 + i).join(",");
    const res = await request(app).post("/api/encrypt").send({ t: "xtream", s: "http://example.com", u: "u", p: "p", c: ids });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Too many categories/);
  });
});

// ─── HTTP API tests ───

describe("API endpoints", () => {
  test("GET /manifest.json returns valid manifest", async () => {
    const res = await request(app).get("/manifest.json");
    expect(res.status).toBe(200);
    expect(res.body.id).toBe("community.streamvault.addon");
    expect(res.body.name).toBe("StreamVault IPTV");
    expect(res.body.resources).toContain("catalog");
    expect(res.body.resources).toContain("stream");
    expect(res.body.types).toContain("tv");
    expect(res.body.behaviorHints.configurable).toBe(true);
    expect(res.body.behaviorHints.configurationRequired).toBe(true);
  });

  test("GET /:config/manifest.json returns configured manifest", async () => {
    // Provider down → manifest still served, just without the genre filter
    const xtream = require("../src/xtream");
    jest.spyOn(xtream, "getLiveStreams").mockRejectedValue(new Error("down"));
    const config = { t: "xtream", s: "http://example.com", u: "user", p: "pass", c: "" };
    const encoded = Buffer.from(JSON.stringify(config)).toString("base64")
      .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const res = await request(app).get(`/${encoded}/manifest.json`);
    jest.restoreAllMocks();
    expect(res.body.catalogs[0].extra.map(e => e.name)).toEqual(["search", "skip"]);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe("community.streamvault.addon");
    expect(res.body.behaviorHints.configurable).toBe(true);
    expect(res.body.behaviorHints.configurationRequired).toBeUndefined();
  });

  test("a broken install link in an app is answered like an install without settings (setup tile)", async () => {
    const config = { t: "xtream", s: "", u: "", p: "", c: "" };
    const encoded = Buffer.from(JSON.stringify(config)).toString("base64")
      .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const bad = `/${encoded}`;

    const man = await request(app).get(`${bad}/manifest.json`);
    expect(man.status).toBe(200);
    expect(man.body.behaviorHints.configurationRequired).toBe(true); // the bare "Not connected yet" manifest
    const cat = await request(app).get(`${bad}/catalog/tv/iptv_live.json`);
    expect(cat.body.metas).toEqual([expect.objectContaining({ id: "iptv_notice_setup" })]);
    expect((await request(app).get(`${bad}/catalog/tv/iptv_live/skip=100.json`)).body.metas).toEqual([]);
    expect((await request(app).get(`${bad}/meta/tv/iptv_notice_setup.json`)).body.meta.id).toBe("iptv_notice_setup");
    expect((await request(app).get(`${bad}/meta/movie/tt0111161.json`)).body.meta.name).toBe("Unknown"); // not ours
    const play = (await request(app).get(`${bad}/stream/tv/iptv_notice_setup.json`)).body.streams;
    expect(play[0].externalUrl).toMatch(/\/setup\?via=play$/);
    expect((await request(app).get(`${bad}/stream/tv/iptv_tv_1.json`)).body.streams).toEqual([]);

    // the configure page and /play still get errors; the bad link is still listed in /stats
    expect((await request(app).get(`/api/config${bad}`)).status).toBe(400);
    expect((await request(app).get(`/play${bad}/live/1/ts/x`)).status).toBe(400);
    const recent = (await request(app).get("/stats")).body.recentBadLinks;
    expect(recent[0]).toMatchObject({ reason: "install link has no Xtream server/login" });
  });

  test("GET /configure serves HTML", async () => {
    const res = await request(app).get("/configure");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/html/);
  });

  test("OPTIONS requests return 204 (CORS preflight)", async () => {
    const res = await request(app).options("/manifest.json");
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    expect(res.headers["access-control-allow-methods"]).toContain("GET");
  });

  test("GET /health returns ok status", async () => {
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
  });

  test("GET /stats returns stats object", async () => {
    const res = await request(app).get("/stats");
    expect(res.status).toBe(200);
    expect(res.body.addon).toBe("StreamVault IPTV");
    expect(typeof res.body.installs).toBe("number");
    expect(typeof res.body.uniqueUsers).toBe("number");
  });

  test("POST /api/test rejects missing type", async () => {
    const res = await request(app)
      .post("/api/test")
      .send({});
    expect(res.status).toBe(400);
  });

  test("POST /api/test rejects xtream with missing credentials", async () => {
    const res = await request(app)
      .post("/api/test")
      .send({ type: "xtream" });
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
  });

  test("POST /api/test rejects m3u with missing URL", async () => {
    const res = await request(app)
      .post("/api/test")
      .send({ type: "m3u" });
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
  });

  test("POST /api/categories rejects missing credentials", async () => {
    const res = await request(app)
      .post("/api/categories")
      .send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toBeDefined();
  });

  test("POST /api/encrypt returns encrypted config", async () => {
    const res = await request(app)
      .post("/api/encrypt")
      .send({ t: "xtream", s: "http://example.com", u: "user", p: "pass", c: "" });
    expect(res.status).toBe(200);
    expect(res.body.config).toMatch(/^e-[0-9a-f]+$/i);
  });

  test("POST /api/encrypt rejects missing type", async () => {
    const res = await request(app)
      .post("/api/encrypt")
      .send({});
    expect(res.status).toBe(400);
  });

  test("encrypted config round-trip works end-to-end", async () => {
    // Encrypt via API
    const encRes = await request(app)
      .post("/api/encrypt")
      .send({ t: "xtream", s: "http://test.com", u: "admin", p: "secret", c: "1,2" });
    const configPath = encRes.body.config;
    // Use encrypted config to fetch manifest
    const manifestRes = await request(app).get(`/${configPath}/manifest.json`);
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.body.id).toBe("community.streamvault.addon");
  });
});

// ─── SSRF-blocking API tests ───

describe("API SSRF protection", () => {
  test("POST /api/test blocks private server URL", async () => {
    const res = await request(app)
      .post("/api/test")
      .send({ type: "xtream", server: "http://127.0.0.1:8080", username: "user", password: "pass" });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/local network address/); // refused before any connection
  });

  test("POST /api/test blocks private M3U URL", async () => {
    const res = await request(app)
      .post("/api/test")
      .send({ type: "m3u", m3uUrl: "http://192.168.1.1/playlist.m3u" });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/local network address/); // refused before any connection
  });

  test("POST /api/categories blocks private server URL", async () => {
    const res = await request(app)
      .post("/api/categories")
      .send({ server: "http://10.0.0.1", username: "user", password: "pass" });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/blocked/i);
  });

  test("POST /api/test blocks metadata endpoint", async () => {
    const res = await request(app)
      .post("/api/test")
      .send({ type: "xtream", server: "http://169.254.169.254/latest/meta-data/", username: "u", password: "p" });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/local network address/); // refused before any connection
  });
});

// ─── Encrypt input validation ───

describe("/api/encrypt input validation", () => {
  test("rejects invalid type", async () => {
    const res = await request(app)
      .post("/api/encrypt")
      .send({ t: "malicious", payload: "evil" });
    expect(res.status).toBe(400);
  });

  test("strips unknown fields from config", async () => {
    const res = await request(app)
      .post("/api/encrypt")
      .send({ t: "xtream", s: "http://example.com", u: "user", p: "pass", c: "", evil: "payload", __proto__: { admin: true } });
    expect(res.status).toBe(200);
    // Decrypt and verify no extra fields
    const encStr = res.body.config.slice(2);
    const decrypted = decryptConfig(encStr);
    expect(decrypted.evil).toBeUndefined();
    expect(decrypted.admin).toBeUndefined();
    expect(decrypted.t).toBe("xtream");
  });

  test("truncates excessively long field values", async () => {
    const longValue = "A".repeat(5000);
    const res = await request(app)
      .post("/api/encrypt")
      .send({ t: "m3u", m: longValue, c: "" });
    expect(res.status).toBe(200);
    const encStr = res.body.config.slice(2);
    const decrypted = decryptConfig(encStr);
    expect(decrypted.m).toHaveLength(2048);
  });
});

// ─── Home-rows list usage (configure page) ───

describe("saves count whether the home-rows order was changed", () => {
  const { dayRow } = require("../src/stats");
  const counts = () => {
    const row = dayRow();
    return [row.multiCategorySaves || 0, row.rowReorders || 0, row.rowsMovedToTop || 0];
  };
  const save = (body) => request(app).post("/api/link").send(body);
  const xt = (c, extra) => ({ t: "xtream", s: "http://rows.example.com", u: "u", p: "p", c, ...extra });

  test("2+ categories counted; reorders and move-to-top counted; 1 category ignored", async () => {
    const [saves, reorders, tops] = counts();
    await save(xt("1,2"));
    await save(xt("1,2,3", { rowsMoved: "yes" }));
    await save(xt("3,1,2", { rowsMoved: "top" }));
    await save({ t: "m3u", m: "http://rows.example.com/l.m3u", g: JSON.stringify(["A", "B"]), rowsMoved: "yes" });
    await save(xt("1", { rowsMoved: "yes" })); // one category: no list shown, not counted
    await save(xt("1,2", { rowsMoved: "<script>" })); // unknown value: a save, not a reorder
    expect(counts()).toEqual([saves + 5, reorders + 3, tops + 1]);
  });

  test("the flag is not kept in the saved settings", async () => {
    const id = (await save(xt("1,2", { rowsMoved: "top" }))).body.config;
    const back = (await request(app).get(`/api/config/${id}`)).body;
    expect(JSON.stringify(back)).not.toMatch(/rowsMoved|top/);
  });
});

// ─── How many home rows (configure page) ───

describe("home rows chosen on the configure page", () => {
  const { dayRow } = require("../src/stats");
  const save = (body) => request(app).post("/api/link").send(body);
  const xt = (c, extra) => ({ t: "xtream", s: "http://home-rows.example.com", u: "u", p: "p", c, ...extra });

  test("0–7 is saved and read back; 8 or anything odd is not stored (= 8)", async () => {
    for (const [r, expected] of [["0", 0], ["3", 3], ["8", 8], ["9", 8], ["x", 8], [undefined, 8]]) {
      const id = (await save(xt("1,2", r === undefined ? {} : { r }))).body.config;
      expect((await request(app).get(`/api/config/${id}`)).body.homeRows).toBe(expected);
    }
  });

  test("each save with 2+ categories counts its choice; fewer than 8 counted apart", async () => {
    const before = { ...dayRow().homeRowCounts };
    const fewer = dayRow().fewerRowSaves || 0;
    await save(xt("1,2", { r: "0" }));
    await save(xt("1,2,3", { r: "3" }));
    await save(xt("1,2"));
    await save(xt("1", { r: "0" })); // one category: no list shown, not counted
    const row = dayRow();
    expect(row.homeRowCounts["0"]).toBe((before["0"] || 0) + 1);
    expect(row.homeRowCounts["3"]).toBe((before["3"] || 0) + 1);
    expect(row.homeRowCounts["8"]).toBe((before["8"] || 0) + 1);
    expect(row.fewerRowSaves).toBe(fewer + 2);
  });
});

// ─── New installs and reused setups ───

describe("new installs vs reused setups", () => {
  const { stats, dayRow, todayKey, reusedSetups, setupKey } = require("../src/stats");
  const m3uMod = require("../src/m3u");
  afterEach(() => jest.restoreAllMocks());

  test("Install with a new setup counts once; on its first day it isn't reused, an older setup is", async () => {
    jest.spyOn(m3uMod, "parseM3U").mockResolvedValue(m3uMod.parseM3UContent("#EXTM3U\n#EXTINF:-1,One\nhttp://example.com/1.m3u8"));
    const day = todayKey();
    const installs0 = dayRow().newInstalls || 0;
    const reused0 = reusedSetups(day);

    // a new install, then the app loads it
    const link = (await request(app).post("/api/link").send({ t: "m3u", m: "http://example.com/new-install.m3u", c: "" })).body.config;
    await request(app).get(`/${link}/manifest.json`).set("Fly-Client-IP", "198.51.100.121");
    expect(dayRow().newInstalls).toBe(installs0 + 1);
    expect(reusedSetups(day)).toBe(reused0); // created today: new, not reused

    // Save changes on that setup is not another install
    await request(app).post("/api/link").send({ t: "m3u", m: "http://example.com/new-install-2.m3u", c: "", editing: link });
    expect(dayRow().newInstalls).toBe(installs0 + 1);

    // a setup from an earlier day used today: reused
    const older = (await request(app).post("/api/link").send({ t: "m3u", m: "http://example.com/older.m3u", c: "" })).body.config;
    stats.dailyNewSetups[day].delete(setupKey(older)); // as if created yesterday
    await request(app).get(`/${older}/manifest.json`).set("Fly-Client-IP", "198.51.100.122");
    expect(reusedSetups(day)).toBe(reused0 + 1);
  });
});

// ─── Why an address can't be used (Test Connection) ───

describe("Test Connection says why an address can't be used", () => {
  const { dayRow } = require("../src/stats");
  const xt = (server) => request(app).post("/api/test").send({ type: "xtream", server, username: "u", password: "p" });
  const m3uTest = (m3uUrl) => request(app).post("/api/test").send({ type: "m3u", m3uUrl });

  test.each([
    ["a name that doesn't exist", "http://no-such-provider.invalid:8080", "not_found", /^Can't find this server: check the spelling/],
    ["localhost", "http://localhost:8080", "private", /^This is a local network address/],
    ["a local-network IP", "192.168.1.20:8080", "private", /^This is a local network address/],
    ["another scheme", "ftp://provider.example", "malformed", /^Check the server address, for example http:\/\//],
  ])("Xtream: %s", async (_name, server, reason, message) => {
    const before = dayRow().testRejects?.["test (xtream)"]?.[reason] || 0;
    const res = await xt(server);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(message);
    expect(dayRow().testRejects["test (xtream)"][reason]).toBe(before + 1);
  });

  test("M3U: a playlist link on a name that doesn't exist", async () => {
    const res = await m3uTest("http://no-such-provider.invalid/list.m3u");
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/^Can't find this server/);
  });
});

// ─── Xtream server typed without http:// or https:// ───

describe("Test Connection: Xtream server without a scheme", () => {
  const xtream = require("../src/xtream");
  const send = (server) => request(app).post("/api/test").send({ type: "xtream", server, username: "u", password: "p" });
  const cats = [{ category_id: "1", category_name: "News" }];
  beforeEach(() => jest.spyOn(xtream, "getAccountInfo").mockResolvedValue(null));
  afterEach(() => jest.restoreAllMocks());

  test("http:// is added and the working address is returned", async () => {
    const live = jest.spyOn(xtream, "getLiveCategories").mockResolvedValue(cats);
    const res = await send("example.com:8080");
    expect(res.body.ok).toBe(true);
    expect(res.body.server).toBe("http://example.com:8080");
    expect(live).toHaveBeenCalledTimes(1);
  });

  const REFUSED = "connect ECONNREFUSED 203.0.113.7:80";
  const WRONG_SCHEME = "write EPROTO error:0A00010B:SSL routines:ssl3_get_record:wrong version number";

  test.each([
    ["no scheme, http refused → https", "example.com", REFUSED, ["http://example.com", "https://example.com"]],
    ["typed https on a plain-http server → http", "https://example.com:8080", WRONG_SCHEME, ["https://example.com:8080", "http://example.com:8080"]],
    ["typed http, refused → https", "http://example.com", REFUSED, ["http://example.com", "https://example.com"]],
  ])("%s: the other scheme is tried and returned", async (_name, typed, firstError, tried) => {
    const live = jest.spyOn(xtream, "getLiveCategories").mockRejectedValueOnce(new Error(firstError)).mockResolvedValueOnce(cats);
    const res = await send(typed);
    expect(res.body.ok).toBe(true);
    expect(res.body.server).toBe(tried[1]);
    expect(live.mock.calls.map(c => c[0].server)).toEqual(tried);
  });

  test("port 443 tries https:// first", async () => {
    const live = jest.spyOn(xtream, "getLiveCategories").mockResolvedValue(cats);
    const res = await send("example.com:443");
    expect(res.body.server).toBe("https://example.com:443");
    expect(live).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["a provider that answered (403) is not retried", "example.com:8080", "Request failed with status code 403", 1],
    ["typed scheme + timeout is not retried (would only double the wait)", "http://example.com", "timeout of 15000ms exceeded", 1],
    ["both schemes fail: two tries only", "https://example.com", REFUSED, 2],
  ])("%s", async (_name, typed, error, calls) => {
    const live = jest.spyOn(xtream, "getLiveCategories").mockRejectedValue(new Error(error));
    const res = await send(typed);
    expect(res.body.ok).toBe(false);
    expect(live).toHaveBeenCalledTimes(calls);
  });

  test("no answer: a short plain hint, not the raw timeout text", async () => {
    jest.spyOn(xtream, "getLiveCategories").mockRejectedValue(new Error("timeout of 15000ms exceeded"));
    const res = await send("http://example.com");
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toBe("Your provider didn't answer. Try again later, or ask your provider if they block StreamVault.");
  });

  test.each([
    ["401", "Your provider refused this login. Check the username and password, and that your subscription is active."],
    ["500", "Your provider's server didn't accept the request. Try again later — if it keeps happening, your provider may block StreamVault's server."],
    ["503", "Your provider's server didn't accept the request. Try again later — if it keeps happening, your provider may block StreamVault's server."],
    ["512", "Your provider's server didn't accept the request. Try again later — if it keeps happening, your provider may block StreamVault's server."],
  ])("provider status %s: a plain hint, not the raw status text", async (status, hint) => {
    jest.spyOn(xtream, "getLiveCategories").mockRejectedValue(new Error(`Request failed with status code ${status}`));
    const res = await send("http://example.com");
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toBe(hint);
  });

  test("a wrong login ends with a full stop on the page (the app tile title has none)", async () => {
    jest.spyOn(xtream, "getLiveCategories").mockResolvedValue([]);
    jest.spyOn(xtream, "getAccountInfo").mockResolvedValue({ auth: 0 });
    const res = await send("http://example.com");
    expect(res.body).toEqual({ ok: false, error: "Wrong username or password." });
  });

  test("a Test Connection timeout is logged and counted by kind", async () => {
    const { dayRow } = require("../src/stats");
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(xtream, "getLiveCategories").mockRejectedValue(new Error("timeout of 15000ms exceeded"));
    const before = dayRow().timeoutKinds?.["test (xtream)"]?.unknown || 0;
    await send("http://example.com");
    expect(warn).toHaveBeenCalledWith("[TIMEOUT] test (xtream): unknown");
    expect(dayRow().timeoutKinds["test (xtream)"].unknown).toBe(before + 1);
  });

  test("both schemes fail: the first try's error is answered, refused has a plain hint", async () => {
    jest.spyOn(xtream, "getLiveCategories")
      .mockRejectedValueOnce(new Error(REFUSED))
      .mockRejectedValueOnce(new Error(WRONG_SCHEME));
    const res = await send("example.com:8080");
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toMatch(/^Can't connect to this server\. Check the address and the port/);
  });
});

// ─── Xtream account info + EPG timezone ───

describe("formatAccountInfo", () => {
  test("formats a full user_info", () => {
    expect(formatAccountInfo({ status: "Active", exp_date: "1796083200", max_connections: "2", active_cons: "1", is_trial: "0" }))
      .toBe("Account: Active · expires 2026-12-01 · 1/2 connections");
  });
  test("handles no expiry and trial", () => {
    expect(formatAccountInfo({ status: "Active", exp_date: null, is_trial: "1" })).toBe("Account: Active · trial · no expiry");
  });
  test("returns empty string for missing info", () => {
    expect(formatAccountInfo(null)).toBe("");
    expect(formatAccountInfo({})).toBe("");
  });
});

// ─── Failed Test Connection: address shape ───

describe("failed tests record the address shape (private parts hidden)", () => {
  const m3u = require("../src/m3u");
  const xtream = require("../src/xtream");
  const lastFailure = async () => (await request(app).get("/stats")).body.recentTestFailures[0];
  afterEach(() => jest.restoreAllMocks());

  test("Xtream 404 with a path in the server address", async () => {
    jest.spyOn(xtream, "getLiveCategories").mockRejectedValue(new Error("Request failed with status code 404"));
    jest.spyOn(xtream, "getAccountInfo").mockResolvedValue(null);
    await request(app).post("/api/test").send({ type: "xtream", server: "http://example.com:8080/myuser/c/", username: "secretuser", password: "secretpass" });
    const f = await lastFailure();
    // the server is kept in its parsed form, trailing slash trimmed (normalizeXtreamLogin)
    expect(f).toMatchObject({ source: "xtream", error: "404", address: "http://<host>:8080/<seg>/<seg>" });
    expect(JSON.stringify(f)).not.toMatch(/example\.com|myuser|secret/);
  });

  test("M3U link: known file names kept, tokens and query hidden", async () => {
    jest.spyOn(m3u, "parseM3UGroups").mockRejectedValue(new Error("Request failed with status code 404"));
    await request(app).post("/api/test").send({ type: "m3u", m3uUrl: "https://example.com/token123abc/playlist.m3u8?key=abc" });
    const f = await lastFailure();
    expect(f).toMatchObject({ source: "m3u", error: "404", address: "https://<host>/<seg>/playlist.m3u8?…" });
    expect(JSON.stringify(f)).not.toMatch(/example\.com|token123abc|key=abc/);
  });
});

// ─── Requests without a JSON body (Express 5 leaves req.body undefined) ───

describe("API calls without a body or with broken JSON", () => {
  test("are answered like a missing field, never with a crash or a stack trace", async () => {
    const noBody = await request(app).post("/api/categories");
    expect(noBody.status).toBe(400);
    expect(noBody.body.error).toBe("Missing credentials.");
    expect((await request(app).post("/api/m3u-groups")).status).toBe(400);
    expect((await request(app).post("/api/link")).status).toBe(400);
    expect((await request(app).post("/api/test")).status).toBe(400);

    const broken = await request(app).post("/api/test").set("Content-Type", "application/json").send("{not json");
    expect(broken.status).toBe(400);
    expect(broken.body).toEqual({ ok: false, error: "Invalid request" });
    expect(broken.text).not.toMatch(/at .*\.js/); // no stack trace

    const tooBig = await request(app).post("/api/test").set("Content-Type", "application/json").send(JSON.stringify({ m3uUrl: "x".repeat(20000) }));
    expect(tooBig.status).toBe(413);
  });
});
