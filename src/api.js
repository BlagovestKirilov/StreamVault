/**
 * api.js — The configure page's API: provider checks (/api/test,
 * /api/categories, /api/m3u-groups), saving settings (/api/link, /api/encrypt)
 * and reading an install's settings back (/api/config).
 */

const xtream = require("./xtream");
const m3u = require("./m3u");
const { safeError } = require("./util");
const { checkExternalUrl, validateExternalUrl, trimTrailingSlashes } = require("./urlguard");
const {
  encryptConfig, configFromSettings, isPlaylistLink, normalizeXtreamLogin, hasScheme, MAX_HOME_ROWS, cleanField,
} = require("./configlink");

// Login fields as the configure page sends them (Test Connection, categories) and
// as they are saved (short keys): cleaned the same way before anything uses them
const LOGIN_FIELDS = ["server", "username", "password", "m3uUrl", "s", "u", "p", "m"];
function cleanLoginFields(req, _res, next) {
  // Express 5 leaves req.body undefined when nothing (or no JSON) was sent:
  // every handler here reads it as an object, as Express 4 gave
  if (!req.body || typeof req.body !== "object") req.body = {};
  const body = req.body;
  for (const key of LOGIN_FIELDS) if (typeof body[key] === "string") body[key] = cleanField(body[key]);
  next();
}
const {
  stats, countToday, countCode, countKey, providerErrorKey, noteTimeout, noteRecent, recentTestFailures, noteNewInstall,
} = require("./stats");
const { once, withDownloadSlot } = require("./cache");
const { accountProblem } = require("./notices");
const { forceRefresh, MAX_XTREAM_CHANNELS } = require("./xtream-addon");

// --- API: Encrypt config for secure URL ---
const ALLOWED_CONFIG_KEYS = new Set(["t", "s", "u", "p", "m", "c", "z", "g", "r"]);

// Settings from the configure page → only known fields, nothing cut off silently
function sanitizeConfig(configObj) {
  const type = configObj?.t;
  if (type !== "xtream" && type !== "m3u") {
    return { error: "Invalid config." };
  }
  const sanitized = {};
  for (const key of Object.keys(configObj)) {
    if (ALLOWED_CONFIG_KEYS.has(key)) {
      sanitized[key] = String(configObj[key]).slice(0, 2048);
    }
  }
  // A truncated selection would silently fall back to "all groups" (M3U) or
  // keep a cut-off list of category ids (Xtream)
  if (sanitized.g && String(configObj.g).length > 2048) return { error: "Too many groups selected — pick fewer." };
  if (sanitized.c && String(configObj.c).length > 2048) return { error: "Too many categories selected — pick fewer." };
  // Home rows 0–8; 8 (the default) or anything odd isn't stored
  if (!/^[0-7]$/.test(sanitized.r ?? "")) delete sanitized.r;
  return { sanitized };
}

// Is the home-rows list on the configure page used? Saves with 2+ categories (the
// list was shown), how many home rows each chose (homeRowCounts: { "0": n, …, "8": n }),
// of those the ones whose order was changed, and the ones that used "Move to the
// top". Numbers only; which categories or what order is not kept.
// rowsMoved comes from the page: "top", "yes" or nothing (never stored in settings).
function countRowUse(config, rowsMoved) {
  const picked = config.type === "xtream"
    ? String(config.country || "").split(",").filter(Boolean).length
    : (config.groups || []).length;
  if (picked < 2) return;
  countToday("multiCategorySaves");
  countKey("homeRowCounts", String(config.homeRows));
  if (config.homeRows < MAX_HOME_ROWS) countToday("fewerRowSaves");
  if (rowsMoved !== "yes" && rowsMoved !== "top") return;
  countToday("rowReorders");
  if (rowsMoved === "top") countToday("rowsMovedToTop");
}

// "Account: Active · expires 2026-12-01 · 1/2 connections" (parts the provider omits are skipped)
function formatAccountInfo(info) {
  if (!info || typeof info !== "object") return "";
  const parts = [];
  if (info.status) parts.push(String(info.status).slice(0, 20));
  if (String(info.is_trial) === "1") parts.push("trial");
  const exp = Number(info.exp_date);
  if (exp > 0) parts.push(`expires ${new Date(exp * 1000).toISOString().slice(0, 10)}`);
  else if (info.exp_date === null || info.exp_date === "null") parts.push("no expiry");
  const max = Number(info.max_connections);
  if (max > 0) {
    const active = Number(info.active_cons);
    parts.push(Number.isFinite(active) ? `${active}/${max} connections` : `${max} connections`);
  }
  return parts.length ? `Account: ${parts.join(" · ")}` : "";
}

// Plain-language Test Connection errors for cases whose raw message means nothing
// to users (keys from providerErrorKey)
const TEST_ERROR_HINTS = {
  https_mismatch: "Your server address should probably start with http:// instead of https://.",
  "429": "Your provider is limiting requests — try again in a few minutes.",
  "403": "Your provider refused the connection from StreamVault's server. Check the link/login; some providers block servers — if it works in your player app, contact your provider.",
  // Many panels answer a wrong login / expired line with 404 (seen in GitHub issue #1)
  "404": "Your provider doesn't recognise this login or link (404). Check the username and password (or the link) and that your subscription is active.",
  // Connection refused (nothing listening on that port) or an address that leads nowhere
  bad_address: "Can't connect to this server. Check the address and the port (e.g. :8080) with your provider.",
  too_big: "Your provider's list is too big for StreamVault. If you used a playlist link, try your Xtream login (server, username, password) instead, or ask your provider for a smaller playlist.",
  // A link that answers with one endless line (e.g. an Xtream API link): same words as "not an M3U"
  not_playlist: "This link doesn't look like an M3U playlist — check that you copied the playlist link.",
  // No answer at all: provider down, or blocking StreamVault's server (seen 2026-11-26:
  // a panel that answers home connections in 0.4 s timed out from Fly). Short on purpose
  timeout: "Your provider didn't answer. Try again later, or ask your provider if they block StreamVault.",
  "451": "Your provider blocks StreamVault's server (some block servers in certain countries or data centres) — if it works in your player app, contact your provider.",
  // 401 = the provider rejected the login itself (wrong username/password, or the
  // line is blocked/expired). Users saw the raw "Request failed with status code 401".
  "401": "Your provider refused this login. Check the username and password, and that your subscription is active.",
};

// Any 5xx (500, 502, 503, 504, 512, 520 …): nothing the user typed is wrong. Either
// the provider's server failed (usually temporary) or it answers StreamVault's
// server with an error on purpose — some providers block data-centre addresses
// with a 5xx instead of a 403 (2026-12-09: a 502 for Fly, 200 from a home
// connection). So the text names both. Users once saw the raw "status code 503".
const SERVER_PROBLEM_HINT = "Your provider's server didn't accept the request. Try again later — if it keeps happening, your provider may block StreamVault's server.";
const testErrorHint = (key) => TEST_ERROR_HINTS[key] || (/^5\d\d$/.test(key) ? SERVER_PROBLEM_HINT : undefined);

// A playlist link that works but has no live TV: say which of the usual causes
// it is (from what the parser saw), so users know what to fix
function whyNoLiveChannels(shape) {
  const s = shape || {};
  if (s.html) {
    return { kind: "no_channels_web_page", message: "This link returned a web page, not a playlist — check the link (it may have expired or need a login)." };
  }
  if (s.vod > 0) {
    return { kind: "no_channels_vod_only", message: `This playlist only has movies/series (${s.vod}) — StreamVault shows live TV channels only.` };
  }
  if (s.lines === 0) {
    return { kind: "no_channels_empty", message: "This playlist is empty — check the link with your provider." };
  }
  if (s.extinf === 0) {
    return { kind: "no_channels_not_m3u", message: "This link doesn't look like an M3U playlist — check that you copied the playlist link." };
  }
  return { kind: "no_channels", message: "No live channels found in this playlist." };
}

// Address with everything private hidden: scheme + port + path structure only.
// Host → <host>; path segments → <seg> unless they're a known file name
// (get.php, player_api.php, *.m3u/.m3u8); query → "?…". Paths/queries can hold
// usernames, passwords and tokens, so nothing else is kept.
const KNOWN_PATH_FILE = /^([a-z_]+\.php|[^/]*\.m3u8?)$/i;
function addressShape(url) {
  let u;
  try {
    u = new URL(String(url || ""));
  } catch {
    // That's the answer: the shape of what was entered
    return "not a URL";
  }
  const path = u.pathname.split("/").map(seg => (!seg || KNOWN_PATH_FILE.test(seg) ? seg : "<seg>")).join("/");
  return `${u.protocol}//<host>${u.port ? ":" + u.port : ""}${path}${u.search ? "?…" : ""}`;
}

// --- API: Test connection to provider ---
// Why an Xtream test failed (provider-error kind + message for the user), or null
function xtreamTestProblem(cats, account) {
  // Many panels answer a bad login with an empty list instead of an error, so
  // the account status is what tells a wrong password / expired account apart
  const problem = accountProblem(account);
  // the same text is a tile title in the apps (no full stop there)
  if (problem) return ["account", `${problem}.`];
  if (!Array.isArray(cats)) return ["invalid_response", "This address doesn't answer like an Xtream server. Check the server address (only http://name:port, without /get.php or other paths) — or use the M3U tab if you have a playlist link."];
  if (cats.length === 0) return ["no_channels", "No live channels on this account."];
  return null;
}

// An address copied from a guide with its placeholder left in ("…/<FILENAME>.m3u")
const PLACEHOLDER_RE = /<[^<>]{1,40}>|%3C[^%]{1,40}%3E/i;
const PLACEHOLDER_HINT = "The address still contains a placeholder like <FILENAME> — replace it with your real playlist link.";

// StreamVault's own address or install link entered as the provider: without this
// the server asks itself and the user sees a meaningless 404
const OWN_ADDRESS_HINT = "This is a StreamVault link — enter your IPTV provider's server address or playlist link.";
function isOwnAddress(address, req) {
  try {
    return new URL(String(address).trim()).host === String(req.get("host")).toLowerCase();
  } catch {
    // Not a URL: the normal validation reports it
    return false;
  }
}

// Why an address can't be used, in plain words (checkExternalUrl's reasons). Used to
// be one "Invalid or blocked … URL" for all of them (54 a day): mostly server names
// that don't exist — a typo or a provider domain that's gone.
function urlProblemHint(problem, source) {
  if (problem === "not_found") return "Can't find this server: check the spelling, or ask your provider for the current address.";
  if (problem === "private") return "This is a local network address: StreamVault runs on the internet and can't reach it.";
  return source === "xtream"
    ? "Check the server address, for example http://provider.com:8080."
    : "Check the playlist link: it should start with http:// or https://.";
}

// Test Connection input rejected before the provider is contacted (400): counted by
// reason per day (stats history "testRejects"), so a jump in 400s shows what new
// users trip over (placeholder left in, playlist link in the server field, …)
function rejectTest(res, source, reason, error) {
  countCode("testRejects", `test (${source})`, reason);
  return res.status(400).json({ ok: false, error });
}

// Login + categories (+ account status), trying the other scheme when the first
// can't connect. The configure page then shows the address that worked.
// - Typed without a scheme: http:// (normalizeXtreamLogin), then https:// (port 443:
//   https first). Any connection failure, timeouts included, tries the other one.
// - Typed with a scheme: that one, then the other, but only after a fast failure
//   (wrong scheme for the port, refused, "plain HTTP sent to an HTTPS port", TLS
//   errors). A timeout means no answer at all: the other scheme rarely helps and
//   it would double the wait. https:// → http:// is what the old https_mismatch
//   hint told users to do by hand (most Xtream panels are plain http).
// A provider that answered (wrong login, 403, 404, …) is never retried: the scheme
// was fine.
const FAST_SCHEME_KEYS = new Set(["https_mismatch", "bad_address", "other", "400", "497"]);
const ANY_SCHEME_KEYS = new Set([...FAST_SCHEME_KEYS, "timeout"]);
const otherScheme = (server) => (/^https:/i.test(server) ? server.replace(/^https:/i, "http:") : server.replace(/^http:/i, "https:"));
async function loginWithEitherScheme(typedServer, login) {
  const first = { ...login, server: trimTrailingSlashes(login.server) };
  const second = { ...first, server: otherScheme(first.server) };
  const typed = hasScheme(typedServer);
  const tries = !typed && new URL(first.server).port === "443" ? [second, first] : [first, second];
  const retryKeys = typed ? FAST_SCHEME_KEYS : ANY_SCHEME_KEYS;
  let firstError;
  for (const [i, config] of tries.entries()) {
    try {
      const [cats, account] = await Promise.all([
        xtream.getLiveCategories(config),
        xtream.getAccountInfo(config).catch(() => null), // no account info = can't check it, not a failure
      ]);
      return { config, cats, account };
    } catch (e) {
      // Both failed: answer with the first try's error. It is about the address
      // as the user meant it (e.g. "no answer"), the fallback's is usually noise
      // ("SSL problem" from https on a plain-http port).
      if (i === tries.length - 1) throw firstError || e;
      if (!retryKeys.has(providerErrorKey(e))) throw e;
      firstError = e;
    }
  }
}

// Test Connection, Xtream: login + categories (+ account status)
async function testXtream(body, res) {
  const { server, username, password } = normalizeXtreamLogin(body.server, body.username, body.password);
  if (PLACEHOLDER_RE.test(server)) {
    return rejectTest(res, "xtream", "placeholder", PLACEHOLDER_HINT.replace("playlist link", "server address"));
  }
  if (isPlaylistLink(server)) {
    return rejectTest(res, "xtream", "playlist_link", "This is a playlist link — use the M3U tab instead.");
  }
  if (!server || !username || !password) {
    return rejectTest(res, "xtream", "missing", "Missing credentials.");
  }
  const serverProblem = await checkExternalUrl(server);
  if (serverProblem !== "ok") {
    return rejectTest(res, "xtream", serverProblem, urlProblemHint(serverProblem, "xtream"));
  }
  const { config, cats, account } = await loginWithEitherScheme(body.server, { server, username, password });
  const failure = xtreamTestProblem(cats, account);
  if (failure) {
    countCode("providerErrors", "test (xtream)", failure[0]);
    return res.json({ ok: false, error: failure[1] });
  }
  res.json({
    ok: true,
    message: `Connected! Found ${cats.length} live categories.`,
    account: formatAccountInfo(account),
    // The address that worked, scheme included: the configure page puts it in the
    // server field (users often type it without http://)
    server: config.server,
    // Lets the configure page fill the category picker without a second request
    categories: cats.map(c => ({ category_id: c.category_id, category_name: c.category_name || "" })),
  });
}

// Test Connection, M3U: playlist groups with channel counts
async function testM3u(m3uUrl, res) {
  if (!m3uUrl) {
    return rejectTest(res, "m3u", "missing", "Missing M3U URL.");
  }
  if (PLACEHOLDER_RE.test(m3uUrl)) {
    return rejectTest(res, "m3u", "placeholder", PLACEHOLDER_HINT);
  }
  const linkProblem = await checkExternalUrl(m3uUrl);
  if (linkProblem !== "ok") {
    return rejectTest(res, "m3u", linkProblem, urlProblemHint(linkProblem, "m3u"));
  }
  // Group counts only (no channel list in memory); shared with /api/m3u-groups,
  // so test + group picker cost one download
  const groups = await once(`groups:${m3uUrl}`, () => withDownloadSlot(() => m3u.parseM3UGroups(m3uUrl), "m3u test"));
  const total = groups.reduce((sum, g) => sum + g.count, 0);
  if (total === 0) {
    const { kind, message } = whyNoLiveChannels(groups.shape);
    countCode("providerErrors", "test (m3u)", kind);
    return res.json({ ok: false, error: message });
  }
  res.json({ ok: true, message: `Connected! Found ${total} channels.`, groups });
}

// A failed Test Connection: counted, listed (address shape only) and explained
function answerTestFailure(body, res, e) {
  const key = providerErrorKey(e);
  const source = body.type === "xtream" ? "xtream" : "m3u";
  countCode("providerErrors", `test (${source})`, key);
  if (key === "timeout") noteTimeout(`test (${source})`, e);
  // What kind of address failed (host/path/query hidden) — e.g. to tell a
  // wrong port from a path pasted into the Xtream server field
  const entered = source === "xtream"
    ? normalizeXtreamLogin(body.server, body.username, body.password).server
    : body.m3uUrl;
  noteRecent(recentTestFailures, { source, error: key, address: addressShape(entered) });
  // "Use http:// instead of https://" only helps if the address IS https://;
  // an http:// address can hit this too (provider redirects to https on a
  // port without a certificate)
  const sslOnHttp = key === "https_mismatch" && !/^https:/i.test(String(entered || ""));
  const hint = sslOnHttp
    ? "Your provider's server had a secure-connection (SSL) problem. Try again later, or check the address with your provider."
    : testErrorHint(key);
  res.json({ ok: false, error: hint || safeError(e) });
}

// Registered by addon.js at the same point as before (Express matches routes in
// order). The install-link helpers come from addon.js (they need its link store).
function registerApiRoutes(app, { linkStore, parseConfigPath, extractConfig, limitProviderChecks, limitConfig }) {
  app.use("/api", cleanLoginFields);
  // --- API: Fetch categories from provider ---
  app.post("/api/categories", limitProviderChecks, async (req, res) => {
    try {
      const { server, username, password } = normalizeXtreamLogin(req.body.server, req.body.username, req.body.password);
      if (!server || !username || !password) {
        return res.status(400).json({ error: "Missing credentials." });
      }
      if (!(await validateExternalUrl(server))) {
        return res.status(400).json({ error: "Invalid or blocked server URL." });
      }
      const config = { server: trimTrailingSlashes(server), username, password };
      const live = await xtream.getLiveCategories(config).catch(() => []);
      res.json({ live });
    } catch (e) {
      res.status(500).json({ error: safeError(e) });
    }
  });

  // --- API: channels per Xtream category (configure page: counts + limit warning) ---
  // Asked in the background after a successful test, so the test itself stays fast.
  // The whole list is downloaded once and only counted; concurrent requests for the
  // same login share it. Any failure just means "no counts" for the page.
  app.post("/api/xtream-counts", limitProviderChecks, async (req, res) => {
    try {
      const { server, username, password } = normalizeXtreamLogin(req.body.server, req.body.username, req.body.password);
      if (!server || !username || !password) {
        return res.status(400).json({ ok: false, error: "Missing credentials." });
      }
      if (!(await validateExternalUrl(server))) {
        return res.status(400).json({ ok: false, error: "Invalid or blocked server URL." });
      }
      const config = { server: trimTrailingSlashes(server), username, password };
      const counts = await once(`counts:${config.server}_${username}`, () => withDownloadSlot(() => xtream.countLiveStreams(config), "xtream counts"));
      res.json({ ok: true, total: counts.total, counts: counts.byCategory, limit: MAX_XTREAM_CHANNELS });
    } catch (e) {
      res.json({ ok: false, error: safeError(e) });
    }
  });

  // --- API: the "over the limit" question on the configure page ---
  // Counts per day how often it was shown and what people chose: back to the
  // categories, or Install / Save anyway (history limitShown / limitBack /
  // limitAnyway). Numbers only — nothing about the user or the selection.
  const LIMIT_CHOICES = { shown: "limitShown", back: "limitBack", anyway: "limitAnyway" };
  app.post("/api/limit-choice", limitConfig, (req, res) => {
    const counter = Object.hasOwn(LIMIT_CHOICES, req.body.choice) ? LIMIT_CHOICES[req.body.choice] : null;
    if (!counter) return res.status(400).json({ ok: false });
    countToday(counter);
    res.json({ ok: true });
  });

  // --- API: List M3U groups (configure page group picker) ---
  // Counts only — no channels are kept in memory, and concurrent clicks share one download
  app.post("/api/m3u-groups", limitProviderChecks, async (req, res) => {
    try {
      const { m3uUrl } = req.body;
      if (!m3uUrl) {
        return res.status(400).json({ error: "Missing M3U URL." });
      }
      if (!(await validateExternalUrl(m3uUrl))) {
        return res.status(400).json({ error: "Invalid or blocked M3U URL." });
      }
      const groups = await once(`groups:${m3uUrl}`, () => withDownloadSlot(() => m3u.parseM3UGroups(m3uUrl), "m3u test"));
      res.json({ groups });
    } catch (e) {
      res.status(500).json({ error: safeError(e) });
    }
  });

  // An older install link that really is a StreamVault setup (so random strings
  // can't be used to fill the store with overrides)
  function isUsableOldLink(link) {
    let c;
    try {
      c = parseConfigPath(link);
    } catch {
      // Can't be read, so it isn't a usable link (only the reading is guarded: a bug below is not hidden)
      return false;
    }
    if (c.type === "m3u") return !!c.url;
    if (c.type === "xtream") return !!(c.server && c.username && c.password);
    return false;
  }

  app.post("/api/encrypt", limitConfig, (req, res) => {
    try {
      const { error, sanitized } = sanitizeConfig(req.body);
      if (error) return res.status(400).json({ error });
      res.json({ config: "e-" + encryptConfig(sanitized) });
    } catch (e) {
      console.error("[ENCRYPT] failed:", e.message);
      res.status(500).json({ error: "Encryption failed." });
    }
  });

  // Install link from the configure page: a stable "s-<id>" link. When the page
  // was opened from an installed StreamVault ("editing" = its link), that link is
  // updated in place — same link, so apps don't add a second StreamVault. An "s-"
  // link gets its settings replaced; an older link (e-/base64/plain) gets an
  // override. Only a full store (or an unreadable old link) gives a new link.
  app.post("/api/link", limitConfig, (req, res) => {
    try {
      const { error, sanitized } = sanitizeConfig(req.body);
      if (error) return res.status(400).json({ error });
      const encrypted = encryptConfig(sanitized);
      // Saving reloads the channel list (configure page hint says so)
      const config = configFromSettings(sanitized);
      if (config.type === "xtream") Object.assign(config, normalizeXtreamLogin(config.server, config.username, config.password));
      forceRefresh(config);
      // Not truncated: a cut-off link would fingerprint as a different link
      const editing = typeof req.body.editing === "string" && req.body.editing.length <= 8192 ? req.body.editing : "";
      if (editing) {
        stats.reinstalls++;
        countToday("reinstalls");
      }
      countRowUse(config, req.body.rowsMoved);
      if (linkStore.isId(editing)) {
        if (linkStore.update(editing, encrypted)) return res.json({ config: editing, updated: true });
      } else if (editing && isUsableOldLink(editing) && linkStore.setOverride(editing, encrypted)) {
        return res.json({ config: editing, updated: true });
      }
      const id = linkStore.create(encrypted);
      const link = id || "e-" + encrypted;
      noteNewInstall(link);
      res.json({ config: link, updated: false });
    } catch (e) {
      console.error("[LINK] save failed:", e.message);
      res.status(500).json({ error: "Couldn't save your settings." });
    }
  });

  // --- API: Read back an install's settings (configure page opened from Stremio) ---
  // Whoever holds the install link can already use these credentials, so returning
  // them to the same link holder exposes nothing new.
  app.get("/api/config/:config", limitConfig, extractConfig, (req, res) => {
    const c = req.userConfig;
    res.setHeader("Cache-Control", "no-store");
    if (c.type === "xtream") {
      return res.json({
        type: "xtream", server: c.server, username: c.username, password: c.password,
        categories: (c.country || "").split(",").filter(Boolean), homeRows: c.homeRows,
      });
    }
    res.json({ type: "m3u", m3uUrl: c.url, categories: c.groups || [], homeRows: c.homeRows });
  });

  app.post("/api/test", limitProviderChecks, async (req, res) => {
    const { body } = req;
    try {
      if (isOwnAddress(body.type === "xtream" ? body.server : body.m3uUrl, req)) {
        return rejectTest(res, body.type === "xtream" ? "xtream" : "m3u", "own_address", OWN_ADDRESS_HINT);
      }
      if (body.type === "xtream") return await testXtream(body, res);
      if (body.type === "m3u") return await testM3u(body.m3uUrl, res);
      rejectTest(res, "unknown", "unknown_type", "Unknown source type.");
    } catch (e) {
      answerTestFailure(body, res, e);
    }
  });
}

module.exports = { registerApiRoutes, formatAccountInfo };
