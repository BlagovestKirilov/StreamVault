/**
 * stats.js — Usage statistics: counters saved in stats.json (all-time totals,
 * per-day history rows, unique users as one-way codes) and the in-memory
 * "recent" lists shown in /stats. Saved every minute and on shutdown.
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const net = require("node:net");
const { ROOT, safeError } = require("./util");
const { CONFIG_SECRET } = require("./configlink");
const { alert, reportBug } = require("./alerts");

// STATS_DIR env only for tests (a throwaway folder); production uses the /data volume
const STATS_DIR = process.env.STATS_DIR || (fs.existsSync("/data") ? "/data" : ROOT);
const STATS_FILE = path.join(STATS_DIR, "stats.json");
const stats = {
  installs: 0, configures: 0, streams: 0, searches: 0,
  reconfigures: 0, // Configure opened from an installed StreamVault (all time)
  reinstalls: 0,   // Save changes pressed there (all time)
  users: new Set(), startedAt: new Date().toISOString(),
  streamsByType: { tv: 0, movie: 0, series: 0 },
  configType: { xtream: 0, m3u: 0 },
  installsByType: { xtream: 0, m3u: 0 },
  kofiClicks: { dialog: 0, footer: 0, other: 0 }, // clicks on the Ko-fi link (all time, every click)
  catchupPlays: 0,  // catch-up programmes started (all time; TS only — HLS goes to the provider directly)
  dailyActive: {},  // { "2026-05-31": Set([user keys]) } — app loaded StreamVault
  dailyViewers: {}, // same, but users who opened a channel and got something to play
  dailyCatchup: {}, // same, users who started a catch-up programme
  dailyBare: {},    // same, users whose app loads StreamVault without settings (never set up)
  dailySetups: {},  // { day: Set([setup codes]) } — different setups (install links) the apps loaded
  dailySetupMeta: {},   // users whose app asked for the setup tile's details (meta)
  dailySetupStream: {}, // users whose app asked for the setup tile's play options (stream)
  dailyNewSetups: {},   // { day: Set([setup codes]) } — setups created that day (Install with a new setup)
  dailyFewerRows: {},   // { day: Set([setup codes]) } — setups loaded that day that chose fewer than 8 home rows
  bareUsers: new Set(), // seen without settings and not set up since — bareConverted when they are
  history: {},      // { "2026-05-31": { launches, installs, ..., catalogErrors, dau, viewers } }
};

// Unique users are counted by a one-way code of the IP, never the IP itself, so
// stats.json holds no personal data. Keyed with a secret derived from
// CONFIG_SECRET: without it the codes can't be reversed by trying every IPv4.
const userKeySecret = crypto.createHash("sha256").update(`stats-users|${CONFIG_SECRET}`).digest();
const USER_KEY_RE = /^[0-9a-f]{16}$/;
function hmacKey(value) {
  return crypto.createHmac("sha256", userKeySecret).update(String(value)).digest("hex").slice(0, 16);
}
// Phones and PCs change the second half of their IPv6 address every few hours
// (privacy addresses), so one person kept turning into a "new" user. Count IPv6
// by its first half (/64, one home or phone network); IPv4 by the whole address.
function userNetwork(ip) {
  const s = String(ip || "").replace(/^::ffff:/i, "").split("%")[0];
  if (!net.isIPv6(s)) return s;
  const [head, tail = ""] = s.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  if (s.includes("::")) {
    const right = tail ? tail.split(":") : [];
    left.push(...new Array(8 - left.length - right.length).fill("0"));
  }
  return `${left.slice(0, 4).map(part => part.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}
function userKey(ip) {
  return hmacKey(userNetwork(ip));
}
// One setup = one install link (s-…, e-…, older forms). Counted by a one-way code
// of the link, like users by IP, so how many setups are in use can be compared with
// how many exist — without keeping the links (they contain credentials).
function setupKey(configStr) {
  return hmacKey(`setup|${configStr}`);
}
// Codes saved before the /64 change were made from the full IPv6 address: a
// returning user with such a code is moved over to the network code once, so the
// switch doesn't count every IPv6 user as a new install again
function knownUser(ip) {
  const user = userKey(ip);
  if (stats.users.has(user)) return user;
  const old = hmacKey(String(ip || "").replace(/^::ffff:/i, ""));
  if (old !== user) {
    for (const set of [stats.users, stats.bareUsers]) {
      if (set.delete(old)) set.add(user);
    }
  }
  return user;
}
// Entries saved before this change are plain IPs — convert them on load
function toUserKeys(list) {
  return new Set((list || []).map(v => (USER_KEY_RE.test(v) ? v : userKey(v))));
}

// --- Loading stats.json at start ---
// No file = first start. A file that can't be read (damaged) or can't be converted
// (a bug in the code below) is kept aside as stats.json.corrupt-<time>, logged and
// alerted — before, both silently restarted every counter from zero and the next
// save (60 s later) overwrote the old file.
function setStatsAside(e, what) {
  const aside = `${STATS_FILE}.corrupt-${Date.now()}`;
  let kept = true;
  try {
    fs.renameSync(STATS_FILE, aside);
  } catch {
    // Can't move it: the next save overwrites it — said in the log line below
    kept = false;
  }
  const where = kept ? `moved to ${path.basename(aside)}` : "could NOT be moved aside (will be overwritten)";
  console.error(`[STATS] stats.json ${what} (${safeError(e)}) — ${where}; statistics restart from zero`);
  alert("stats", `StreamVault stats.json ${what} — ${where}; statistics restart from zero`);
}

function readSavedStats() {
  if (!fs.existsSync(STATS_FILE)) return null; // first start
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(STATS_FILE, "utf-8"));
  } catch (e) {
    setStatsAside(e, "could not be read");
    return null;
  }
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) {
    setStatsAside(new Error("not a stats object"), "could not be read");
    return null;
  }
  return saved;
}

// Saved file → the stats object (fills fields added since, converts old formats).
// Builds a new object: if it fails halfway, the running stats are untouched.
// Fields added after the first stats.json: filled when missing
const STATS_DEFAULTS = () => ({
  streamsByType: { tv: 0, movie: 0, series: 0 },
  configType: { xtream: 0, m3u: 0 },
  installsByType: { xtream: 0, m3u: 0 },
  kofiClicks: { dialog: 0, footer: 0, other: 0 },
  dailyActive: {}, dailyViewers: {}, dailyCatchup: {}, dailyBare: {}, dailySetups: {},
  dailySetupMeta: {}, dailySetupStream: {}, dailyNewSetups: {}, dailyFewerRows: {},
  history: {},
});
const DAILY_SETS = ["dailyActive", "dailyViewers", "dailyCatchup", "dailyBare", "dailySetups", "dailySetupMeta", "dailySetupStream", "dailyNewSetups", "dailyFewerRows"];

function statsFromSaved(saved) {
  const loaded = { ...saved, users: toUserKeys(saved.users), bareUsers: toUserKeys(saved.bareUsers) };
  for (const [key, value] of Object.entries(STATS_DEFAULTS())) {
    if (!loaded[key]) loaded[key] = value;
  }
  if (typeof loaded.catchupPlays !== "number") loaded.catchupPlays = 0;
  // All-time totals started after the daily counters: seed them from the rows
  for (const counter of ["reconfigures", "reinstalls"]) {
    if (typeof loaded[counter] !== "number") {
      loaded[counter] = Object.values(loaded.history).reduce((sum, row) => sum + (row[counter] || 0), 0);
    }
  }
  // Restore the per-day Sets
  for (const name of DAILY_SETS) {
    const daily = loaded[name];
    for (const day of Object.keys(daily)) daily[day] = toUserKeys(daily[day]);
  }
  return loaded;
}

const savedStats = readSavedStats();
if (savedStats) {
  try {
    const loaded = statsFromSaved(savedStats);
    // Other modules hold this same object: replace its contents, not the object
    for (const key of Object.keys(stats)) delete stats[key];
    Object.assign(stats, loaded);
  } catch (e) {
    reportBug("loading stats.json", e);
    setStatsAside(e, "could not be converted (a bug in stats.js)");
  }
}

const MAX_TRACKED_USERS = 10000;

function saveStatsData() {
  // Cap users Set to prevent unbounded growth
  if (stats.users.size > MAX_TRACKED_USERS) {
    const arr = [...stats.users];
    stats.users = new Set(arr.slice(arr.length - MAX_TRACKED_USERS));
  }
  if (stats.bareUsers.size > MAX_TRACKED_USERS) {
    stats.bareUsers = new Set([...stats.bareUsers].slice(-MAX_TRACKED_USERS));
  }
  // Keep 90 days of per-day rows; freeze each day's unique-user counts into its
  // row so they survive after the per-day lists (30 days) are dropped
  const historyCutoff = new Date();
  historyCutoff.setDate(historyCutoff.getDate() - HISTORY_DAYS);
  const history = {};
  for (const [day, row] of Object.entries(stats.history)) {
    if (new Date(day) < historyCutoff) continue;
    history[day] = { ...row, ...uniqueCounts(day) };
  }
  stats.history = history;
  return {
    ...stats, users: [...stats.users], bareUsers: [...stats.bareUsers],
    dailyActive: lastDays(stats.dailyActive, 30), dailyViewers: lastDays(stats.dailyViewers, 30),
    dailyCatchup: lastDays(stats.dailyCatchup, 30),
    dailyBare: lastDays(stats.dailyBare, 30),
    dailySetups: lastDays(stats.dailySetups, 30),
    dailySetupMeta: lastDays(stats.dailySetupMeta, 30),
    dailySetupStream: lastDays(stats.dailySetupStream, 30),
    dailyNewSetups: lastDays(stats.dailyNewSetups, 30),
    dailyFewerRows: lastDays(stats.dailyFewerRows, 30),
  };
}

// Only the last `days` days of a { day: Set } map, as arrays (for stats.json)
function lastDays(daily, days) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - days);
  const kept = {};
  for (const [day, keys] of Object.entries(daily)) {
    if (new Date(day) >= cutoff) kept[day] = [...keys];
  }
  return kept;
}

// { dau, viewers, catchupUsers, bareUsers, activeSetups } for a day still in the per-day lists (older days: {})
function uniqueCounts(day) {
  const counts = {};
  if (stats.dailyActive[day]) counts.dau = stats.dailyActive[day].size;
  if (stats.dailyViewers[day]) counts.viewers = stats.dailyViewers[day].size;
  if (stats.dailyCatchup[day]) counts.catchupUsers = stats.dailyCatchup[day].size;
  if (stats.dailyBare[day]) counts.bareUsers = stats.dailyBare[day].size;
  if (stats.dailySetups[day]) counts.activeSetups = stats.dailySetups[day].size;
  if (stats.dailySetupMeta[day]) counts.setupMetaUsers = stats.dailySetupMeta[day].size;
  if (stats.dailySetupStream[day]) counts.setupStreamUsers = stats.dailySetupStream[day].size;
  if (stats.dailySetups[day]) counts.reusedSetups = reusedSetups(day);
  if (stats.dailyFewerRows[day]) counts.fewerRowSetups = stats.dailyFewerRows[day].size;
  return counts;
}

function addDailyUser(daily, user) {
  const today = todayKey();
  if (!daily[today]) daily[today] = new Set();
  daily[today].add(user);
}

// Does setting up after the "Set up StreamVault first" tile work? A user whose app
// loads StreamVault without settings, and who never loaded a configured one, is
// counted per day (bareUsers); if they later install a configured StreamVault,
// that's one bareConverted. By IP code like dau, so a new IP looks like a new user.
function noteBareUser(user, ua) {
  if (stats.users.has(user)) return; // has a configured StreamVault (an extra empty one)
  stats.bareUsers.add(user);
  // Which app installs StreamVault without settings: each user once per day, by app
  // family only (never the full User-Agent) — history "bareUsersByApp"
  if (!stats.dailyBare[todayKey()]?.has(user)) {
    const row = dayRow();
    const byApp = row.bareUsersByApp || (row.bareUsersByApp = {});
    const app = appFamily(ua);
    byApp[app] = (byApp[app] || 0) + 1;
  }
  addDailyUser(stats.dailyBare, user);
}

// Coarse app name from a User-Agent. Nuvio sends "Nuvio/…" (iOS, TV) or okhttp
// (Android); Stremio's Android app sends none.
function appFamily(ua) {
  const s = String(ua || "");
  if (/nuvio/i.test(s)) return "nuvio";
  if (/okhttp/i.test(s)) return "okhttp";
  if (/stremio/i.test(s)) return "stremio";
  if (!s || s === "none") return "none";
  if (/mozilla/i.test(s)) return "browser";
  return "other";
}

// The setup tile's funnel after "saw it": its app asked for the tile's details
// (meta) or its play options (stream) — unique users per day. Then setupTaps
// (/setup?via=…) and bareConverted (a configured install from the same user).
function noteSetupStep(user, step) {
  addDailyUser(step === "meta" ? stats.dailySetupMeta : stats.dailySetupStream, user);
}

// A new install: Install pressed on the configure page and a NEW setup created
// (not Save changes on an existing one). Counted per day (newInstalls) and its
// one-way setup code remembered for the day, so the setups apps load that day
// can be split into new ones and reused ones (created before that day).
function noteNewInstall(configStr) {
  countToday("newInstalls");
  addDailyUser(stats.dailyNewSetups, setupKey(configStr));
}

// Setups used on a day that were not created that day
function reusedSetups(day) {
  const used = stats.dailySetups[day];
  if (!used) return 0;
  const created = stats.dailyNewSetups[day];
  if (!created) return used.size;
  let n = 0;
  for (const code of used) if (!created.has(code)) n++;
  return n;
}

function noteSetupDone(user) {
  if (stats.bareUsers.delete(user)) countToday("bareConverted");
}

// --- Per-day history (trends) + failures (provider problems) ---
const HISTORY_DAYS = 90;
const MAX_RECENT_ERRORS = 20;
// In memory only (reset on restart), newest first, never URLs/credentials:
const recentErrors = [];        // provider failures
const recentUnknownPaths = [];  // requests StreamVault answered 404 (paths masked)
const recentEmptyStreams = [];  // stream requests that returned nothing, and why
const recentUnconfigured = [];  // requests from installs without settings (+ which app)
const recentPlayRejects = [];   // /play redirects refused, and which check failed
const recentBadLinks = [];      // install links refused (manifest/catalog/meta/stream), and why
const recentTestFailures = [];  // failed Test Connections: error + address shape (private parts hidden)

function noteRecent(list, entry) {
  list.unshift({ at: new Date().toISOString(), ...entry });
  if (list.length > MAX_RECENT_ERRORS) list.pop();
}

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function dayRow() {
  const day = todayKey();
  if (!stats.history[day]) {
    stats.history[day] = {
      launches: 0, installs: 0, configures: 0, searches: 0, streams: 0,
      catalogErrors: 0, metaErrors: 0, streamErrors: 0, emptyStreams: 0,
      // what users' providers returned, by where it happened: { catalog: { "503": 2 } }
      providerErrors: {},
      // what StreamVault answered with status >= 400, by endpoint: { "POST /api/test": { "429": 3 } }
      responseErrors: {},
    };
  }
  return stats.history[day];
}


function countToday(field) {
  const row = dayRow();
  row[field] = (row[field] || 0) + 1;
}

// Per-day count by where + code: row[mapName][where][code]. Each level only takes
// so many distinct keys, so random status codes can't bloat stats.json — extras
// go to "other".
const MAX_KEYS_PER_LEVEL = 30;
function boundedKey(obj, key) {
  return obj[key] !== undefined || Object.keys(obj).length < MAX_KEYS_PER_LEVEL ? key : "other";
}
// Per-day count by one key: row[mapName][key] (same cap: extras go to "other")
function countKey(mapName, key) {
  const row = dayRow();
  const map = row[mapName] || (row[mapName] = {});
  const k = boundedKey(map, key);
  map[k] = (map[k] || 0) + 1;
}

// First language of an Accept-Language header, primary subtag only:
// "fr-FR,fr;q=0.9,en;q=0.8" → "fr". Missing → "none"; anything odd → "other".
function primaryLanguage(header) {
  const first = String(header || "").split(",")[0].trim().split(/[-;_]/)[0].toLowerCase();
  if (!first) return "none";
  return /^[a-z]{2,3}$/.test(first) ? first : "other";
}

function countCode(mapName, where, code) {
  const row = dayRow();
  const map = row[mapName] || (row[mapName] = {}); // rows from before error tracking have none
  const w = boundedKey(map, where);
  const codes = map[w] || (map[w] = {});
  const c = boundedKey(codes, code);
  codes[c] = (codes[c] || 0) + 1;
}

// Provider failure → HTTP status ("503") or, without one, what went wrong
function providerErrorKey(e) {
  const msg = String(e?.message || "");
  const status = (/status code (\d{3})/.exec(msg) || [])[1];
  if (status) return status;
  // https:// address on a server that only speaks plain http on that port
  if (/EPROTO|wrong version number|SSL routines/i.test(msg)) return "https_mismatch";
  // Response over the 50 MB download limit (a huge playlist)
  if (/maxContentLength|maxBodyLength/.test(msg)) return "too_big";
  // The link answered with something that has no line breaks (m3u.js guardPlaylist)
  if (/^Not a playlist/.test(msg)) return "not_playlist";
  if (/Invalid or blocked URL|ENOTFOUND|EAI_AGAIN|ECONNREFUSED/i.test(msg)) return "bad_address";
  if (/timeout|ETIMEDOUT|ECONNRESET|socket hang up/i.test(msg)) return "timeout";
  return "other";
}

// A "timeout" provider error, split by what happened (for logs and stats only,
// users see the same message): the connection never opened (provider down, or
// blocking StreamVault's server), it opened but no full answer came in time (slow
// provider), or it was cut off (reset / hang up). Decides whether a longer wait
// would help. Sockets are marked by urlguard's agents (markConnects).
function timeoutKind(e) {
  const msg = String(e?.message || "");
  if (/ECONNRESET|socket hang up/i.test(msg)) return "dropped";
  if (e?.providerConnected) return "slow";
  if (/ETIMEDOUT/.test(msg) || e?.code === "ETIMEDOUT") return "no_connection";
  const socket = e?.request?.socket;
  if (!socket) return "unknown";
  return socket.providerConnected ? "slow" : "no_connection";
}

// Counted per day (history timeoutKinds[where][kind]) and logged as one line:
// "[TIMEOUT] test (xtream): no_connection"
function noteTimeout(where, e) {
  const kind = timeoutKind(e);
  countCode("timeoutKinds", where, kind);
  console.warn(`[TIMEOUT] ${where}: ${kind}`);
}

// where = "catalog" | "meta" | "stream"
function recordError(where, config, e) {
  countToday(`${where}Errors`);
  const place = `${where} (${config?.type || "unknown"})`;
  const key = providerErrorKey(e);
  countCode("providerErrors", place, key);
  if (key === "timeout") noteTimeout(place, e);
  noteRecent(recentErrors, { where, source: config?.type, error: safeError(e) });
}

// Saves write a temp file and rename it over stats.json. A rename is all-or-nothing,
// so a crash/deploy mid-save leaves the previous stats.json intact instead of a
// half-written file (which would fail to load and reset all stats to zero).
let saving = false;

function saveStats() {
  if (saving) return; // previous save still running — the next interval saves again
  let data;
  try {
    data = JSON.stringify(saveStatsData(), null, 2);
  } catch {
    // Nothing started, so the flag is never left stuck on
    return;
  }
  saving = true;
  const tmp = `${STATS_FILE}.tmp`;
  fs.promises.writeFile(tmp, data)
    .then(() => fs.promises.rename(tmp, STATS_FILE))
    .catch(() => { /* disk error: the old stats.json stays; the next interval tries again */ })
    .finally(() => { saving = false; });
}

// On shutdown: sync (the process exits right after) and its own temp file, since an
// async save may be writing stats.json.tmp at this very moment
function saveStatsSync() {
  try {
    const tmp = `${STATS_FILE}.exit.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(saveStatsData(), null, 2));
    fs.renameSync(tmp, STATS_FILE);
  } catch {
    // Shutting down anyway; at worst the last minute of stats is lost
  }
}

setInterval(saveStats, 60000);

module.exports = {
  STATS_DIR, stats, userKey, setupKey, knownUser, userNetwork, uniqueCounts, addDailyUser, noteBareUser, noteSetupStep, noteNewInstall, reusedSetups, noteSetupDone, todayKey,
  dayRow, countToday, countCode, countKey, primaryLanguage, providerErrorKey, timeoutKind, noteTimeout, recordError, noteRecent, saveStats,
  saveStatsSync, recentErrors, recentUnknownPaths, recentEmptyStreams, recentUnconfigured,
  recentPlayRejects, recentBadLinks, recentTestFailures,
};
