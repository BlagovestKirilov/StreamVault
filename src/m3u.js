/**
 * m3u.js — M3U/M3U8 playlist parser.
 *
 * Streams and parses #EXTINF metadata, filtering to live channels only.
 * Stops after MAX_LIVE_CHANNELS to prevent OOM. No byte-size limit.
 */

const axios = require("axios");
const readline = require("node:readline");
const { Transform } = require("node:stream");
const { assertExternalUrl, blockPrivateRedirects, guardedAgents, retryOnClosedConnection, PROVIDER_USER_AGENT, withSchemeFallback } = require("./urlguard");

// Memory safety cap on live channels per playlist
const MAX_LIVE_CHANNELS = 10_000;

/**
 * Determine if a URL is a live channel (not VOD).
 */
function isLiveUrl(url) {
  const lower = url.toLowerCase();
  // Xtream-style VOD paths
  if (/\/(movie|series|vod)\//i.test(lower)) return false;
  // File extensions that indicate VOD
  if (/\.(mp4|mkv|avi|mov|wmv|flv|webm)(\?.*)?$/.test(lower)) return false;
  return true;
}

/**
 * Line-by-line M3U parser shared by the string and streaming entry points.
 *
 * - IDs are unique: entries reusing a tvg-id (HD/FHD/UHD variants) get a
 *   "_v2", "_v3" suffix; the first keeps the bare tvg-id so existing library
 *   entries still resolve. `tvgId` is kept so the stream handler can offer
 *   the variants together.
 * - Request headers from #EXTVLCOPT, #EXTHTTP and Kodi-style "url|Header=..."
 *   are attached as `headers` (only when present).
 * - `groups` keeps only those group-titles. IDs are assigned before filtering,
 *   so a channel keeps its id whichever groups the user picked.
 * - `countOnly` stores no channels, just { group -> count } (cheap group listing).
 *
 * @param {Object} opts
 * @param {boolean} opts.liveOnly - drop VOD URLs and label everything "tv"
 * @param {Set<string>} [opts.groups] - keep only these groups
 * @param {boolean} [opts.countOnly] - only count channels per group
 */
function createLineParser({ liveOnly, groups = null, countOnly = false, limit = Infinity }) {
  const channels = [];
  // limit: channels kept at most; overflow = a channel came after that (the list is cut)
  let overflow = false;
  let entries = 0; // URL lines seen (kept or not)
  const categories = {};
  const groupCounts = new Map();
  const idCounts = new Map();
  let pendingMeta = null;
  let pendingHeaders = null;
  let channelIndex = 0;
  // What the file looked like — lets "no live channels" say why (only movies/
  // series, a web page instead of a playlist, or not an M3U at all)
  const shape = { lines: 0, extinf: 0, vod: 0, bareUrls: 0, html: false };

  // "#…" lines: EXTINF starts an entry, EXTVLCOPT/EXTHTTP add request headers
  // for it, anything else (#EXTM3U, comments) is skipped
  function addDirective(line) {
    if (line.startsWith("#EXTINF:")) {
      shape.extinf++;
      pendingMeta = parseExtInf(line);
    } else if (line.startsWith("#EXTVLCOPT:")) {
      pendingHeaders = parseVlcOpt(line, pendingHeaders);
    } else if (line.startsWith("#EXTHTTP:")) {
      pendingHeaders = parseExtHttp(line, pendingHeaders);
    }
  }

  function countGroup(group) {
    if (groupCounts.has(group) || groupCounts.size < MAX_GROUPS) {
      groupCounts.set(group, (groupCounts.get(group) || 0) + 1);
    }
  }

  // Unique id: the first entry keeps the bare tvg-id, later copies get _v2, _v3
  function nextChannelId(meta) {
    const baseId = meta.tvgId || generateId(meta.name, channelIndex);
    const seen = idCounts.get(baseId) || 0;
    idCounts.set(baseId, seen + 1);
    channelIndex++;
    return seen === 0 ? baseId : `${baseId}_v${seen + 1}`;
  }

  function keepChannel(channel, headers) {
    if (channels.length >= limit) {
      overflow = true;
      return;
    }
    if (headers && Object.keys(headers).length > 0) channel.headers = headers;
    channels.push(channel);
    if (!categories[channel.group]) categories[channel.group] = [];
    categories[channel.group].push(channel);
  }

  // The URL line that follows an EXTINF
  function addEntry(line) {
    entries++;
    const { url, headers: pipeHeaders } = splitPipeHeaders(line);
    const headers = pipeHeaders ? { ...pendingHeaders, ...pipeHeaders } : pendingHeaders;
    const meta = pendingMeta;
    pendingMeta = null;
    pendingHeaders = null;

    // Live filter already ran, so label it "tv" directly. Do NOT use guessType
    // here: it factors in group-title, which would misclassify genuine live
    // channels in groups named e.g. "Movies" and drop them from the catalog.
    if (liveOnly && !isLiveUrl(url)) {
      shape.vod++;
      return;
    }
    const group = meta.groupTitle || "Uncategorized";
    if (countOnly) {
      countGroup(group);
      return;
    }
    // Id assigned before the group filter, so it doesn't depend on the selection
    const id = nextChannelId(meta);
    if (groups && !groups.has(group)) return;

    keepChannel({
      id,
      tvgId: meta.tvgId,
      name: meta.name,
      logo: meta.tvgLogo || "",
      group,
      url,
      type: liveOnly ? "tv" : guessType(url, meta.groupTitle),
    }, headers);
  }

  function addLine(raw) {
    const line = raw.trim();
    if (!line) return;
    shape.lines++;
    if (shape.lines <= 20 && /^<(!doctype|html|head|body)/i.test(line)) shape.html = true;

    if (line.startsWith("#")) {
      addDirective(line);
    } else if (pendingMeta) {
      addEntry(line);
    } else {
      shape.bareUrls++; // a URL with no EXTINF before it
    }
  }

  return {
    addLine, channels, categories, groupCounts, shape,
    get overflow() { return overflow; },
    get entries() { return entries; },
  };
}

// Cap on distinct groups reported by parseM3UGroups (the picker stays usable)
const MAX_GROUPS = 3000;

/**
 * Parse raw M3U content string (synchronous, for testing).
 * Does NOT filter by live/VOD — includes all entries.
 * @param {string} content - Raw M3U text
 * @returns {Object} { channels: [...], categories: { groupTitle: [...] } }
 */
function parseM3UContent(content, groups) {
  const parser = createLineParser({ liveOnly: false, groups: groups?.length ? new Set(groups) : null });
  content.split(/\r?\n/).forEach(parser.addLine);
  return { channels: parser.channels, categories: parser.categories };
}

// --- Limits while a playlist downloads ---
// The download had none (2026-12-07 out-of-memory kill: heap 611 MB within seconds,
// 455 MB of it not cache). A playlist is read line by line, so its size isn't what
// fills memory — a LINE is: text with no line break is collected until one comes,
// and a link that answers with something else (an Xtream API link's one-line JSON
// of 100+ MB, a huge minified file) was kept whole in memory. Real playlist lines
// are a few KB at most.
//   MAX_LINE_BYTES     more than this without a line break → not a playlist, stop
//   MAX_PLAYLIST_BYTES safety net for the whole download (playlists with many
//                      movies/series are big and work, so this is far above 50 MB)
const CUT_LOOKAHEAD = 200; // entries read past the 10k cap to see if live channels follow (~30 KB)
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_PLAYLIST_BYTES = 500 * 1024 * 1024;
const LF = 10;
const CR = 13;

function guardPlaylist(source) {
  let bytes = 0;
  let lineBytes = 0;
  const guard = new Transform({
    transform(chunk, _encoding, done) {
      bytes += chunk.length;
      if (bytes > MAX_PLAYLIST_BYTES) return done(new Error(`maxContentLength size of ${MAX_PLAYLIST_BYTES} exceeded`));
      const lastBreak = Math.max(chunk.lastIndexOf(LF), chunk.lastIndexOf(CR));
      lineBytes = lastBreak === -1 ? lineBytes + chunk.length : chunk.length - lastBreak - 1;
      if (lineBytes > MAX_LINE_BYTES) return done(new Error("Not a playlist: no line break in over 1 MB"));
      done(null, chunk);
    },
  });
  // Whichever side ends or fails first takes the other down (no download left running)
  source.once("error", (e) => guard.destroy(e));
  guard.once("close", () => source.destroy());
  source.pipe(guard);
  return guard;
}

async function fetchPlaylistStream(url) {
  // Playlist URL comes from the user's config — block internal targets (each
  // scheme tried is checked); a wrong http/https is retried once with the other
  const response = await withSchemeFallback(url, async (u) => {
    await assertExternalUrl(u);
    return retryOnClosedConnection(() => axios.get(u, {
      timeout: 30000,
      responseType: "stream",
      headers: { "User-Agent": PROVIDER_USER_AGENT },
      beforeRedirect: blockPrivateRedirects,
      ...guardedAgents, // re-checks the address at connect time (DNS rebinding, redirects)
    }));
  });
  return guardPlaylist(response.data);
}

/**
 * List a playlist's live groups with channel counts, without keeping channels
 * in memory (used by the configure page's group picker).
 * @returns {Array<{name: string, count: number}>} in playlist order
 */
async function parseM3UGroups(url) {
  const stream = await fetchPlaylistStream(url);
  return new Promise((resolve, reject) => {
    const parser = createLineParser({ liveOnly: true, countOnly: true });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    rl.on("line", parser.addLine);
    rl.on("close", () => {
      const groups = [...parser.groupCounts].map(([name, count]) => ({ name, count }));
      groups.shape = parser.shape; // extra info for the "no live channels" message
      resolve(groups);
    });
    rl.on("error", reject);
    stream.on("error", reject);
  });
}

/**
 * Fetch and stream-parse an M3U playlist from a URL, extracting live channels only.
 * @param {string} url - The M3U playlist URL
 * @param {string[]} [groups] - keep only these group-titles (empty = all)
 * @returns {Object} { channels: [...], categories: { groupTitle: [...] } }
 */
async function parseM3U(url, groups) {
  const stream = await fetchPlaylistStream(url);

  return new Promise((resolve, reject) => {
    const parser = createLineParser({ liveOnly: true, groups: groups?.length ? new Set(groups) : null, limit: MAX_LIVE_CHANNELS });
    const { channels, categories } = parser;

    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    // At the cap, the next CUT_LOOKAHEAD entries are read: another live channel among
    // them = the playlist is really cut (counted: cutM3uLists); only movies/series or
    // the end = it isn't. One entry wasn't enough: playlists mix live channels with
    // movies. Reading stops there (as before, the rest isn't downloaded).
    let entriesAtCap = -1;
    let stopped = false;
    const stop = () => {
      stopped = true;
      stream.destroy();
      rl.close();
    };

    rl.on("line", (raw) => {
      if (stopped) return;
      parser.addLine(raw);
      if (parser.overflow) return stop();
      if (channels.length < MAX_LIVE_CHANNELS) return;
      if (entriesAtCap < 0) entriesAtCap = parser.entries;
      else if (parser.entries >= entriesAtCap + CUT_LOOKAHEAD) stop();
    });

    rl.on("close", () => resolve({ channels, categories, ...(parser.overflow && { cut: true }) }));
    rl.on("error", reject);
    stream.on("error", (err) => {
      if (err.code !== "ERR_STREAM_DESTROYED") reject(err);
      // ERR_STREAM_DESTROYED is expected when we call destroy() after hitting the cap
    });
  });
}

/**
 * Parse a single #EXTINF line to extract metadata.
 * Format: #EXTINF:-1 tvg-id="..." tvg-name="..." tvg-logo="..." group-title="...",Channel Name
 */
function parseExtInf(line) {
  const info = {
    tvgId: "",
    tvgName: "",
    tvgLogo: "",
    groupTitle: "",
    name: "",
  };

  // Extract tvg-id
  const tvgIdMatch = line.match(/tvg-id="([^"]*)"/i);
  if (tvgIdMatch) info.tvgId = tvgIdMatch[1];

  // Extract tvg-name
  const tvgNameMatch = line.match(/tvg-name="([^"]*)"/i);
  if (tvgNameMatch) info.tvgName = tvgNameMatch[1];

  // Extract tvg-logo
  const tvgLogoMatch = line.match(/tvg-logo="([^"]*)"/i);
  if (tvgLogoMatch) info.tvgLogo = tvgLogoMatch[1];

  // Extract group-title
  const groupMatch = line.match(/group-title="([^"]*)"/i);
  if (groupMatch) info.groupTitle = groupMatch[1];

  // Extract channel name (after the last comma)
  const commaIdx = line.lastIndexOf(",");
  if (commaIdx !== -1) {
    info.name = line.substring(commaIdx + 1).trim();
  }

  // Fallback name
  if (!info.name) info.name = info.tvgName || info.tvgId || "Unknown";

  return info;
}

// Header names we pass on to the player; anything else in the playlist is ignored
const VLC_OPT_HEADERS = {
  "http-user-agent": "User-Agent",
  "http-referrer": "Referer",
  "http-referer": "Referer",
  "http-origin": "Origin",
};
const MAX_HEADER_VALUE = 512;

function setHeader(headers, name, value) {
  const v = String(value || "").trim();
  if (!v || v.length > MAX_HEADER_VALUE || /[\r\n]/.test(v)) return headers;
  return { ...headers, [name]: v };
}

/** #EXTVLCOPT:http-user-agent=Mozilla/5.0 */
function parseVlcOpt(line, headers) {
  const opt = line.slice("#EXTVLCOPT:".length);
  const idx = opt.indexOf("=");
  if (idx === -1) return headers;
  const name = VLC_OPT_HEADERS[opt.slice(0, idx).trim().toLowerCase()];
  return name ? setHeader(headers, name, opt.slice(idx + 1)) : headers;
}

/** #EXTHTTP:{"User-Agent":"...","Referer":"..."} */
function parseExtHttp(line, headers) {
  let obj;
  try {
    obj = JSON.parse(line.slice("#EXTHTTP:".length));
  } catch {
    // Malformed JSON: the line adds no headers
    return headers;
  }
  for (const [k, v] of Object.entries(obj || {})) {
    if (typeof v === "string" && /^[A-Za-z0-9-]{1,64}$/.test(k)) headers = setHeader(headers, k, v);
  }
  return headers;
}

// %-decoded text, or the raw text when the encoding is malformed
function decodeOrRaw(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    // Malformed %-encoding: keep it as written in the playlist
    return value;
  }
}

/** Kodi-style "http://host/stream.m3u8|User-Agent=abc&Referer=http://x" */
function splitPipeHeaders(line) {
  const idx = line.indexOf("|");
  if (idx === -1) return { url: line, headers: null };
  let headers = null;
  for (const pair of line.slice(idx + 1).split("&")) {
    const eq = pair.indexOf("=");
    if (eq === -1) continue;
    const key = pair.slice(0, eq).trim();
    if (!/^[A-Za-z0-9-]{1,64}$/.test(key)) continue;
    headers = setHeader(headers, key, decodeOrRaw(pair.slice(eq + 1)));
  }
  return { url: line.slice(0, idx), headers };
}

/**
 * Guess content type from URL extension or group title.
 */
function guessType(url, groupTitle) {
  const lower = url.toLowerCase();
  const groupLower = (groupTitle || "").toLowerCase();

  // VOD indicators
  if (lower.endsWith(".mp4") || lower.endsWith(".mkv") || lower.endsWith(".avi")) {
    return "movie";
  }
  if (groupLower.includes("vod") || groupLower.includes("movie") || groupLower.includes("film")) {
    return "movie";
  }
  if (groupLower.includes("series") || groupLower.includes("episode")) {
    return "series";
  }

  // Default to live TV
  return "tv";
}

/**
 * Generate a unique ID for a channel without tvg-id.
 */
function generateId(name, index) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  return `m3u_${slug}_${index}`;
}

module.exports = { parseM3U, parseM3UContent, parseM3UGroups };
