const DEFAULT_SETTINGS = {
  assrtEnabled: true,
  assrtToken: "",
  assrtBaseUrl: "https://api.assrt.net/v1",
  assrtMirrorBaseUrl: "https://api.makedie.me/v1",
  opensubtitlesEnabled: true,
  opensubtitlesApiKey: "",
  opensubtitlesBaseUrl: "https://api.opensubtitles.com/api/v1",
  opensubtitlesJwt: "",
  opensubtitlesUserAgent: "CR External Subtitles v0.2.0",
  opensubtitlesLanguages: "en,zh-CN,zh-TW",
  opensubtitlesSubFormat: "srt",
  subtitleSourcePriority: "opensubtitles,assrt",
  aiBaseUrl: "",
  aiApiKey: "",
  aiModel: "deepseek-v4-pro",
  aiEnabled: true,
  autoDisableNativeCaptions: true,
  autoLoadBestMatch: true
};

const EXTENSIONS = ["srt", "ass", "ssa", "vtt"];
const CHINESE_HINT = /(简|繁|中|双语|chs|cht|gb|big5|zh|cn|sc|tc|chi|chinese)/i;

chrome.runtime.onInstalled.addListener(async () => {
  const { settings } = await chrome.storage.local.get("settings");
  if (!settings) {
    await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
  }
});

// Per-tab metadata relay: the top frame extracts the series/episode and beacons
// it here; the cross-origin Vilos player iframe (which has the <video> but not
// the title DOM) reads it back. Kept in memory; the top frame re-beacons every
// second, so an MV3 worker restart self-heals.
const tabMeta = new Map();

chrome.tabs.onRemoved.addListener((tabId) => tabMeta.delete(tabId));

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then((result) => sendResponse({ ok: true, result }))
    .catch((error) => sendResponse({ ok: false, error: toErrorMessage(error) }));
  return true;
});

async function handleMessage(message, sender) {
  if (!message || typeof message.type !== "string") {
    throw new Error("Invalid extension message");
  }

  switch (message.type) {
    case "settings:get":
      return getSettings();
    case "settings:update":
      return updateSettings(message.patch || message.payload || {});
    case "meta:set":
      return setTabMeta(sender, message.payload || {});
    case "meta:get":
      return getTabMeta(sender);
    case "assrt:quota":
      return fetchAssrtJson("/user/quota", {});
    case "assrt:search":
      return searchAssrt(message.payload || {});
    case "assrt:detail":
      return detailAssrt(message.payload?.id);
    case "opensubtitles:formats":
      return fetchOpenSubtitlesJson("/infos/formats", {});
    case "subtitle:search":
      return searchSubtitles(message.payload || {});
    case "subtitle:download":
      return downloadSubtitle(message.payload || {});
    case "ai:match":
      return aiMatch(message.payload || {});
    case "ai:titles":
      return aiResolveTitles(message.payload || {});
    default:
      throw new Error(`Unknown message type: ${message.type}`);
  }
}

function setTabMeta(sender, payload) {
  const tabId = sender?.tab?.id;
  if (typeof tabId !== "number") return { ok: false };
  tabMeta.set(tabId, { ...payload, ts: Date.now() });
  if (tabMeta.size > 200) {
    const oldest = [...tabMeta.entries()].sort((a, b) => a[1].ts - b[1].ts)[0];
    if (oldest) tabMeta.delete(oldest[0]);
  }
  return { ok: true };
}

function getTabMeta(sender) {
  const tabId = sender?.tab?.id;
  if (typeof tabId !== "number") return null;
  const entry = tabMeta.get(tabId);
  if (!entry) return null;
  if (Date.now() - entry.ts > 5 * 60 * 1000) return null;
  return entry;
}

async function getSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

async function updateSettings(patch) {
  const current = await getSettings();
  const next = { ...current, ...patch };
  await chrome.storage.local.set({ settings: next });
  return next;
}

async function searchSubtitles(payload) {
  const settings = await getSettings();
  const sources = payload.source
    ? [normalizeSourceName(payload.source)].filter(Boolean)
    : orderedSubtitleSources(settings);
  if (!sources.length) {
    throw new Error("No subtitle source is enabled");
  }

  const settled = [];
  for (const source of sources) {
    settled.push(await runSourceSearch(source, () => searchSubtitleSource(source, payload, settings)));
  }
  const subs = dedupSubtitles(settled.flatMap((item) => item.subs));
  const errors = settled.flatMap((item) => item.errors);
  if (!subs.length && errors.length) {
    throw new Error(errors.join("; "));
  }
  return { subs, errors };
}

async function runSourceSearch(source, fn) {
  try {
    const result = await fn();
    return { source, subs: result?.subs || [], errors: [] };
  } catch (error) {
    return { source, subs: [], errors: [`${sourceLabel(source)}: ${toErrorMessage(error)}`] };
  }
}

async function searchSubtitleSource(source, payload, settings) {
  if (source === "opensubtitles") {
    if (settings.opensubtitlesEnabled === false) return { subs: [] };
    return searchOpenSubtitles(payload);
  }
  if (source === "assrt") {
    if (settings.assrtEnabled === false) return { subs: [] };
    return searchAssrt(payload);
  }
  throw new Error(`Unknown subtitle source: ${source}`);
}

async function searchAssrt(payload) {
  const q = String(payload.query || "").trim();
  if (q.length < 3) {
    return { subs: [], keyword: q, result: "keyword_too_short" };
  }

  const params = {
    q,
    pos: Number.isFinite(payload.pos) ? String(payload.pos) : "0",
    cnt: String(Math.min(Math.max(Number(payload.cnt) || 10, 1), 15))
  };
  if (payload.isFile) params.is_file = "1";
  if (payload.noMuxer) params.no_muxer = "1";
  if (payload.filelist) params.filelist = "1";

  const data = await fetchAssrtJson("/sub/search", params);
  return {
    subs: toSubArray(data?.sub?.subs),
    keyword: data?.sub?.keyword || q,
    result: data?.sub?.result || "unknown"
  };
}

async function searchOpenSubtitles(payload) {
  const q = String(payload.query || "").trim();
  if (q.length < 2) {
    return { subs: [], keyword: q, result: "keyword_too_short" };
  }

  const settings = await getSettings();
  const metadata = payload.metadata || {};
  const params = {
    query: q,
    languages: normalizeOpenSubtitlesLanguages(payload.languages || settings.opensubtitlesLanguages),
    page: String(Math.max(Number(payload.page) || 1, 1)),
    hearing_impaired: "include",
    foreign_parts_only: "include",
    machine_translated: "exclude",
    ai_translated: "include"
  };
  if (metadata.episodeNumber) {
    params.type = "episode";
    params.episode_number = String(Number(metadata.episodeNumber));
  }
  if (metadata.seasonNumber) {
    params.season_number = String(Number(metadata.seasonNumber));
  }

  const data = await fetchOpenSubtitlesJson("/subtitles", params);
  const cnt = Math.min(Math.max(Number(payload.cnt) || 10, 1), 25);
  return {
    subs: toOpenSubtitlesArray(data?.data).slice(0, cnt),
    keyword: q,
    result: data?.total_count ? "success" : "no_result"
  };
}

// ASSRT returns `subs` as an array, a single object, or omits it entirely.
// Normalize to an array of real entries (those with an id).
function toSubArray(raw) {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? [raw] : [];
  return list.map(normalizeSub).filter((sub) => sub.id !== undefined && sub.id !== null && sub.id !== "");
}

function toOpenSubtitlesArray(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return list.map(normalizeOpenSubtitlesSub).filter((sub) => sub.id && sub.fileId);
}

async function detailAssrt(id) {
  if (!id) throw new Error("Missing subtitle id");
  const data = await fetchAssrtJson("/sub/detail", { id: String(id) });
  const subs = toSubArray(data?.sub?.subs);
  if (!subs.length) {
    throw new Error("ASSRT detail returned no subtitle item");
  }
  return { sub: subs[0], raw: data };
}

async function fetchAssrtJson(path, params, triedMirror = false) {
  const settings = await getSettings();
  const baseUrl = triedMirror ? settings.assrtMirrorBaseUrl : settings.assrtBaseUrl;
  const url = new URL(path.replace(/^\//, ""), ensureTrailingSlash(baseUrl));
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, value);
    }
  }

  const response = await fetch(url.toString(), {
    headers: {
      "Authorization": `Bearer ${settings.assrtToken}`,
      "Accept": "application/json"
    }
  });
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`ASSRT returned non-JSON response (${response.status})`);
  }

  if (!response.ok || data.status !== 0) {
    const message = data?.error?.message || data?.message || data?.errmsg || `ASSRT request failed (${response.status})`;
    if (!triedMirror && response.status >= 500) {
      return fetchAssrtJson(path, params, true);
    }
    throw new Error(message);
  }
  return data;
}

async function fetchOpenSubtitlesJson(path, params, options = {}) {
  const settings = await getSettings();
  if (!settings.opensubtitlesApiKey) {
    throw new Error("Missing OpenSubtitles API key");
  }

  const url = new URL(path.replace(/^\//, ""), ensureTrailingSlash(settings.opensubtitlesBaseUrl));
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, value);
    }
  }

  const headers = {
    "Api-Key": settings.opensubtitlesApiKey,
    "X-User-Agent": settings.opensubtitlesUserAgent || DEFAULT_SETTINGS.opensubtitlesUserAgent,
    "Accept": "application/json"
  };
  if (settings.opensubtitlesJwt) {
    headers.Authorization = `Bearer ${settings.opensubtitlesJwt}`;
  }
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(url.toString(), {
    method: options.method || "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    cache: "no-store",
    redirect: "follow"
  });
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`OpenSubtitles returned non-JSON response (${response.status})`);
  }

  if (!response.ok) {
    const message = openSubtitlesErrorMessage(data) || `OpenSubtitles request failed (${response.status})`;
    throw new Error(message);
  }
  return data;
}

function openSubtitlesErrorMessage(data) {
  if (!data || typeof data !== "object") return "";
  if (typeof data.message === "string") return data.message;
  if (typeof data.error === "string") return data.error;
  if (Array.isArray(data.errors)) {
    return data.errors.map((item) => item?.message || item?.title || String(item)).filter(Boolean).join("; ");
  }
  return "";
}

async function downloadSubtitle(payload) {
  let sub = payload.sub || null;
  if (isOpenSubtitlesSub(sub) || isOpenSubtitlesId(payload.id)) {
    return downloadOpenSubtitles(sub || { id: payload.id }, payload);
  }

  if (!sub && payload.id) {
    sub = (await detailAssrt(payload.id)).sub;
  }
  if (!sub) throw new Error("Missing subtitle detail");

  const files = chooseSubtitleFiles(sub, payload.episode);
  if (!files.length) {
    throw new Error("No directly downloadable subtitle file found in ASSRT detail");
  }

  const errors = [];
  for (const file of files) {
    try {
      const downloaded = await fetchSubtitleFile(file);
      const resolved = await resolveSubtitleBytes(
        downloaded.bytes,
        file.name || sub.filename || "",
        downloaded.contentType,
        payload.episode
      );
      const text = decodeSubtitleText(resolved.bytes);

      return {
        id: sub.id,
        title: sub.title || sub.native_name || sub.filename || file.name || "",
        fileName: resolved.name || file.name || sub.filename || "",
        sourceUrl: downloaded.url,
        subtype: sub.subtype || "",
        lang: sub.lang || null,
        text
      };
    } catch (error) {
      errors.push(`${file.name || "subtitle"}: ${toErrorMessage(error)}`);
    }
  }

  const hosts = unique(files.flatMap((file) => candidateFileUrls(file.url).map(urlHost).filter(Boolean)));
  throw new Error([
    `字幕下载失败：无法访问 ASSRT 文件服务器${hosts.length ? `（${hosts.join(", ")}）` : ""}`,
    "请检查代理规则是否允许 file*.assrt.net，或稍后重试",
    errors[0] ? `最后错误：${errors[0]}` : ""
  ].filter(Boolean).join("。"));
}

async function downloadOpenSubtitles(sub, payload) {
  const settings = await getSettings();
  const fileId = openSubtitlesFileId(sub);
  if (!fileId) throw new Error("Missing OpenSubtitles file_id");

  const body = {
    file_id: Number(fileId),
    sub_format: settings.opensubtitlesSubFormat || "srt"
  };
  const requestedName = sub.filename || sub.title || "";
  if (requestedName) body.file_name = requestedName;

  const data = await fetchOpenSubtitlesJson("/download", {}, {
    method: "POST",
    body
  });
  if (!data?.link) {
    throw new Error("OpenSubtitles did not return a download link");
  }

  const file = {
    name: data.file_name || sub.filename || `${fileId}.${settings.opensubtitlesSubFormat || "srt"}`,
    url: data.link
  };
  const downloaded = await fetchSubtitleFile(file);
  const resolved = await resolveSubtitleBytes(
    downloaded.bytes,
    file.name,
    downloaded.contentType,
    payload.episode
  );
  return {
    id: sub.id,
    source: "opensubtitles",
    title: sub.title || sub.native_name || file.name,
    fileName: resolved.name || file.name,
    sourceUrl: downloaded.url,
    subtype: extensionOf(resolved.name || file.name) || "srt",
    lang: sub.lang || null,
    text: decodeSubtitleText(resolved.bytes)
  };
}

function chooseSubtitleFiles(sub, episode) {
  const files = [];
  if (Array.isArray(sub.filelist)) {
    for (const item of sub.filelist) {
      files.push({
        name: item.f || item.filename || "",
        size: item.s || item.size || "",
        url: item.url || item.u || ""
      });
    }
  }
  if (sub.url) {
    files.push({ name: sub.filename || sub.title || "", size: sub.size || "", url: sub.url });
  }

  const scored = files
    .filter((file) => file.url)
    .map((file) => ({
      ...file,
      isArchive: looksLikeArchiveName(file.name || file.url),
      episodeHit: episode ? matchesEpisode(file.name || file.url, episode) : false,
      score: scoreSubtitleFile(file, sub, episode)
    }))
    .sort((a, b) => b.score - a.score);

  if (!episode) return scored;

  const episodeFiles = scored.filter((file) => file.episodeHit);
  if (!episodeFiles.length) return scored;

  // Avoid silently loading another episode when a season pack exposes every
  // episode in filelist. Archives stay as a fallback because we can extract the
  // best subtitle from the package.
  const archives = scored.filter((file) => file.isArchive);
  return [...episodeFiles, ...archives.filter((archive) => !episodeFiles.some((file) => file.url === archive.url))];
}

function scoreSubtitleFile(file, sub, episode) {
  const name = String(file.name || file.url || "");
  const ext = extensionOf(name);
  let score = 0;
  if (EXTENSIONS.includes(ext)) score += 60;
  if (ext === "srt") score += 12;
  if (ext === "ass" || ext === "ssa") score += 10;
  if (CHINESE_HINT.test(name)) score += 18;
  if (CHINESE_HINT.test(sub?.lang?.desc || "")) score += 12;
  if (/\.zip(?:[?#]|$)/i.test(name) || /\.zip(?:[?#]|$)/i.test(file.url)) score += 10;
  if (/\.rar(?:[?#]|$)/i.test(name) || /\.rar(?:[?#]|$)/i.test(file.url)) score -= 30;
  // Inside a season pack, strongly prefer the file for THIS episode.
  if (episode && matchesEpisode(name, episode)) score += 80;
  return score;
}

async function fetchSubtitleFile(file) {
  const errors = [];
  for (const url of candidateFileUrls(file.url)) {
    try {
      const response = await fetch(url, {
        headers: {
          "Accept": "text/plain, application/octet-stream, application/zip, */*"
        },
        cache: "no-store",
        redirect: "follow"
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!bytes.length) throw new Error("empty response");
      return {
        url: response.url || url,
        contentType: response.headers.get("content-type") || "",
        bytes
      };
    } catch (error) {
      errors.push(`${safeUrlLabel(url)} ${toErrorMessage(error)}`);
    }
  }
  throw new Error(summarizeFetchErrors(errors));
}

function candidateFileUrls(url) {
  const raw = String(url || "").trim();
  if (!raw) return [];

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return [raw];
  }

  const urls = [parsed.toString()];
  if (parsed.protocol === "http:") {
    const https = new URL(parsed);
    https.protocol = "https:";
    urls.push(https.toString());
  } else if (parsed.protocol === "https:") {
    const http = new URL(parsed);
    http.protocol = "http:";
    urls.push(http.toString());
  }

  const fileHost = parsed.hostname.match(/^file\d+\.assrt\.net$/i);
  if (fileHost) {
    for (const host of ["file0.assrt.net", "file1.assrt.net", "file2.assrt.net"]) {
      for (const protocol of ["http:", "https:"]) {
        const next = new URL(parsed);
        next.hostname = host;
        next.protocol = protocol;
        urls.push(next.toString());
      }
    }
  }

  return unique(urls);
}

function safeUrlLabel(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.hostname}`;
  } catch {
    return String(url || "").slice(0, 120);
  }
}

function urlHost(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function looksLikeArchiveName(name) {
  return /\.(zip|rar)(?:[?#]|$)/i.test(String(name || ""));
}

function summarizeFetchErrors(errors) {
  const summary = unique(errors.map((entry) => {
    const match = String(entry).match(/^(https?:\/\/[^ ]+)\s+(.+)$/i);
    return match ? `${match[1]} ${match[2]}` : entry;
  }));
  return summary.slice(0, 4).join("; ");
}

// Does a subtitle filename refer to the given episode number? Handles
// "第1集/话", "E01", "EP1", and standalone "- 01 -" style tokens while avoiding
// false hits on years/resolutions (e.g. 2016, 1080).
function matchesEpisode(name, episode) {
  const n = String(episode).replace(/^0+/, "") || "0";
  const pad = `0*${escapeRegExp(n)}`;
  const patterns = [
    new RegExp(`第\\s*${pad}\\s*[话話集]`),
    new RegExp(`\\bE(?:P|pisode)?\\s*${pad}\\b`, "i"),
    new RegExp(`(?:^|[\\s._\\-\\[(])${pad}(?=[\\s._\\-\\].)]|$)`)
  ];
  return patterns.some((pattern) => pattern.test(name));
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function resolveSubtitleBytes(bytes, fileName, contentType, episode) {
  if (looksLikeRar(bytes, fileName, contentType)) {
    throw new Error("Downloaded subtitle is a RAR archive. Pick a filelist item with srt/ass/ssa/vtt, or download/extract it manually.");
  }
  if (looksLikeZip(bytes, fileName, contentType)) {
    return extractBestSubtitleFromZip(bytes, episode);
  }
  return { name: fileName, bytes };
}

function looksLikeZip(bytes, fileName, contentType) {
  return bytes[0] === 0x50 && bytes[1] === 0x4b ||
    /\.zip(?:[?#]|$)/i.test(fileName || "") ||
    /zip/i.test(contentType || "");
}

function looksLikeRar(bytes, fileName, contentType) {
  return bytes[0] === 0x52 && bytes[1] === 0x61 && bytes[2] === 0x72 ||
    /\.rar(?:[?#]|$)/i.test(fileName || "") ||
    /rar/i.test(contentType || "");
}

async function extractBestSubtitleFromZip(bytes, episode) {
  const entries = readZipCentralDirectory(bytes)
    .filter((entry) => EXTENSIONS.includes(extensionOf(entry.name)))
    .map((entry) => ({ ...entry, score: scoreSubtitleFile({ name: entry.name, url: "" }, {}, episode) }))
    .sort((a, b) => b.score - a.score);
  if (!entries.length) {
    throw new Error("ZIP archive contains no supported subtitle file");
  }

  const entry = entries[0];
  const data = await readZipEntry(bytes, entry);
  return { name: entry.name, bytes: data };
}

function readZipCentralDirectory(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 66000); i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Invalid ZIP archive");

  const totalEntries = view.getUint16(eocd + 10, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  const entries = [];
  let offset = centralOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (view.getUint32(offset, true) !== 0x02014b50) break;
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);
    const nameBytes = bytes.slice(offset + 46, offset + 46 + nameLength);
    const name = decodeZipName(nameBytes);
    entries.push({ name, method, compressedSize, uncompressedSize, localHeaderOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

async function readZipEntry(bytes, entry) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const offset = entry.localHeaderOffset;
  if (view.getUint32(offset, true) !== 0x04034b50) {
    throw new Error("Invalid ZIP local file header");
  }
  const nameLength = view.getUint16(offset + 26, true);
  const extraLength = view.getUint16(offset + 28, true);
  const dataStart = offset + 30 + nameLength + extraLength;
  const compressed = bytes.slice(dataStart, dataStart + entry.compressedSize);
  if (entry.method === 0) return compressed;
  if (entry.method === 8) return inflateRaw(compressed);
  throw new Error(`Unsupported ZIP compression method: ${entry.method}`);
}

async function inflateRaw(bytes) {
  if (typeof DecompressionStream !== "function") {
    throw new Error("This Chrome version cannot inflate ZIP subtitles in extensions");
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function decodeSubtitleText(bytes) {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(bytes.slice(3));
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(bytes.slice(2));
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(bytes.slice(2));
  }

  const candidates = ["utf-8", "gb18030", "big5", "shift_jis"];
  for (const encoding of candidates) {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(bytes);
    } catch {
      // Try the next common subtitle encoding.
    }
  }
  return new TextDecoder("utf-8").decode(bytes);
}

function decodeZipName(bytes) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("gb18030").decode(bytes);
  }
}

async function aiMatch(payload) {
  const settings = await getSettings();
  if (!settings.aiEnabled) throw new Error("AI matching is disabled");
  if (!settings.aiApiKey) throw new Error("Missing AI API key");

  const metadata = payload.metadata || {};
  const candidates = Array.isArray(payload.candidates) ? payload.candidates.slice(0, 12) : [];
  if (!candidates.length) throw new Error("No candidates for AI matching");

  const compactCandidates = candidates.map((sub) => ({
    id: sub.id,
    source: sub.source || "assrt",
    native_name: sub.native_name || "",
    videoname: sub.videoname || "",
    title: sub.title || "",
    filename: sub.filename || "",
    subtype: sub.subtype || "",
    lang: sub.lang?.desc || "",
    vote_score: sub.vote_score || 0,
    upload_time: sub.upload_time || ""
  }));

  const response = await fetch(`${settings.aiBaseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${settings.aiApiKey}`,
      "Content-Type": "application/json",
      "Accept": "application/json"
    },
    body: JSON.stringify({
      model: settings.aiModel,
      temperature: 0,
      messages: [
        {
          role: "system",
          content: [
            "You match Crunchyroll anime episodes to external subtitle search results.",
            "Return only compact JSON with keys: id, confidence, reason.",
            "confidence must be a number from 0 to 1.",
            "If none match, return id null with confidence 0."
          ].join(" ")
        },
        {
          role: "user",
          content: JSON.stringify({
            crunchyroll: metadata,
            candidates: compactCandidates
          })
        }
      ]
    })
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`AI matching failed (${response.status})`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("AI endpoint returned non-JSON response");
  }
  const content = data?.choices?.[0]?.message?.content || "";
  const parsed = parseAiJson(content);
  if (parsed.id !== null && parsed.id !== undefined) {
    const matched = candidates.find((candidate) => String(candidate.id) === String(parsed.id));
    if (!matched) {
      throw new Error("AI returned an unknown subtitle id");
    }
    parsed.sub = matched;
  }
  return parsed;
}

function parseAiJson(content) {
  const trimmed = String(content || "").trim();
  const withoutFence = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const match = withoutFence.match(/\{[\s\S]*\}/);
  if (!match) throw new Error("AI did not return JSON");
  const parsed = JSON.parse(match[0]);
  return {
    id: parsed.id ?? null,
    confidence: Number(parsed.confidence) || 0,
    reason: String(parsed.reason || "")
  };
}

// Crunchyroll exposes English/romaji titles, but ASSRT is indexed by the
// original Japanese title and Chinese fansub titles. Resolve those via the AI
// so the subtitle search actually hits. Cached per series across sessions.
const titleCache = new Map();

async function aiResolveTitles(payload) {
  const series = String(payload.series || "").trim();
  if (!series) return {};
  const key = series.toLowerCase();
  if (titleCache.has(key)) return titleCache.get(key);

  const stored = (await chrome.storage.local.get("titleCache")).titleCache || {};
  if (stored[key]) {
    titleCache.set(key, stored[key]);
    return stored[key];
  }

  const settings = await getSettings();
  if (!settings.aiEnabled || !settings.aiApiKey) return {};

  let result = {};
  try {
    const content = await aiChat(settings, [
      {
        role: "system",
        content: [
          "You are an anime title resolver. Given an English/romaji anime title (and optional episode title),",
          "return ONLY compact JSON: {\"ja\":\"\",\"zh_hans\":\"\",\"zh_hant\":\"\",\"romaji\":\"\"}.",
          "ja = the official original Japanese title (kanji/kana).",
          "zh_hans / zh_hant = the common Simplified / Traditional Chinese titles used by fansub groups.",
          "romaji = the Hepburn romanization. Use empty strings for anything you are unsure about."
        ].join(" ")
      },
      { role: "user", content: JSON.stringify({ series, episodeTitle: payload.episodeTitle || "" }) }
    ]);
    const parsed = JSON.parse((content.match(/\{[\s\S]*\}/) || ["{}"])[0]);
    result = {
      ja: String(parsed.ja || "").trim(),
      zh_hans: String(parsed.zh_hans || "").trim(),
      zh_hant: String(parsed.zh_hant || "").trim(),
      romaji: String(parsed.romaji || "").trim()
    };
  } catch {
    result = {};
  }

  titleCache.set(key, result);
  stored[key] = result;
  // Keep the persisted cache bounded.
  const keys = Object.keys(stored);
  if (keys.length > 300) delete stored[keys[0]];
  await chrome.storage.local.set({ titleCache: stored });
  return result;
}

async function aiChat(settings, messages) {
  const response = await fetch(`${settings.aiBaseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${settings.aiApiKey}`,
      "Content-Type": "application/json",
      "Accept": "application/json"
    },
    body: JSON.stringify({ model: settings.aiModel, temperature: 0, messages })
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`AI request failed (${response.status})`);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("AI endpoint returned non-JSON response");
  }
  return data?.choices?.[0]?.message?.content || "";
}

function normalizeSub(sub) {
  return {
    source: "assrt",
    id: sub.id,
    native_name: sub.native_name || "",
    videoname: sub.videoname || "",
    revision: sub.revision || 0,
    subtype: sub.subtype || "",
    upload_time: sub.upload_time || "",
    vote_score: sub.vote_score || 0,
    release_site: sub.release_site || "",
    lang: sub.lang || null,
    filename: sub.filename || "",
    size: sub.size || "",
    url: sub.url || "",
    title: sub.title || "",
    view_count: sub.view_count || 0,
    down_count: sub.down_count || 0,
    filelist: Array.isArray(sub.filelist) ? sub.filelist : []
  };
}

function normalizeOpenSubtitlesSub(item) {
  const attributes = item?.attributes || {};
  const feature = attributes.feature_details || {};
  const files = Array.isArray(attributes.files) ? attributes.files : [];
  const file = files[0] || {};
  const subtitleId = attributes.subtitle_id || item?.id || "";
  const fileId = file.file_id || "";
  const episodeLabel = feature.episode_number
    ? `${feature.season_number ? `S${feature.season_number} ` : ""}E${feature.episode_number}`
    : "";
  const titleParts = [
    feature.parent_title || "",
    episodeLabel,
    feature.title || ""
  ].filter(Boolean);
  const release = attributes.release || attributes.slug || file.file_name || "";
  const language = attributes.language || "";

  return {
    source: "opensubtitles",
    id: `opensubtitles:${subtitleId}:${fileId}`,
    sourceId: String(subtitleId),
    fileId,
    native_name: release,
    videoname: titleParts.join(" - ") || feature.movie_name || "",
    revision: 0,
    subtype: "srt",
    upload_time: attributes.upload_date || "",
    vote_score: Number(attributes.ratings || attributes.votes || 0),
    release_site: "OpenSubtitles",
    lang: language ? { code: language, desc: openSubtitlesLanguageLabel(language) } : null,
    filename: file.file_name || release,
    size: "",
    url: attributes.url || "",
    title: feature.movie_name || titleParts.join(" - ") || release,
    view_count: 0,
    down_count: attributes.download_count || attributes.new_download_count || 0,
    filelist: files.map((entry) => ({
      f: entry.file_name || "",
      filename: entry.file_name || "",
      file_id: entry.file_id,
      cd_number: entry.cd_number || 1,
      url: ""
    })),
    trusted: Boolean(attributes.from_trusted),
    ai_translated: Boolean(attributes.ai_translated),
    machine_translated: Boolean(attributes.machine_translated)
  };
}

function openSubtitlesLanguageLabel(code) {
  const labels = {
    en: "English",
    "zh-CN": "简体中文",
    "zh-TW": "繁体中文",
    ze: "中文双语"
  };
  return labels[code] || code;
}

function openSubtitlesFileId(sub) {
  if (sub?.fileId) return sub.fileId;
  if (sub?.file_id) return sub.file_id;
  const first = Array.isArray(sub?.filelist) ? sub.filelist.find((file) => file.file_id) : null;
  if (first?.file_id) return first.file_id;
  const match = String(sub?.id || "").match(/^opensubtitles:[^:]*:(\d+)$/);
  return match ? match[1] : "";
}

function isOpenSubtitlesSub(sub) {
  return sub?.source === "opensubtitles" || isOpenSubtitlesId(sub?.id) || !!sub?.fileId;
}

function isOpenSubtitlesId(id) {
  return /^opensubtitles:/i.test(String(id || ""));
}

function orderedSubtitleSources(settings) {
  const configured = String(settings.subtitleSourcePriority || DEFAULT_SETTINGS.subtitleSourcePriority)
    .split(/[,\s>]+/)
    .map(normalizeSourceName)
    .filter(Boolean);
  const ordered = unique([...configured, "opensubtitles", "assrt"]);
  return ordered.filter((source) => {
    if (source === "opensubtitles") {
      return settings.opensubtitlesEnabled !== false && !!settings.opensubtitlesApiKey;
    }
    if (source === "assrt") {
      return settings.assrtEnabled !== false && !!settings.assrtToken;
    }
    return false;
  });
}

function normalizeSourceName(value) {
  const source = String(value || "").trim().toLowerCase();
  if (!source) return "";
  if (["open", "opensubtitle", "opensubtitles", "os"].includes(source)) return "opensubtitles";
  if (["assrt", "shooter", "射手", "射手网"].includes(source)) return "assrt";
  return "";
}

function sourceLabel(source) {
  return source === "opensubtitles" ? "OpenSubtitles" : "ASSRT";
}

function normalizeOpenSubtitlesLanguages(value) {
  const mapped = String(value || DEFAULT_SETTINGS.opensubtitlesLanguages)
    .split(/[,\s]+/)
    .map((code) => {
      const normalized = code.trim();
      const lower = normalized.toLowerCase();
      if (!lower) return "";
      if (["zh", "zh-cn", "zh-hans", "chs", "cn", "chi", "zho"].includes(lower)) return "zh-CN";
      if (["zh-tw", "zh-hant", "cht", "tw"].includes(lower)) return "zh-TW";
      if (lower === "pt-br") return "pt-BR";
      if (lower === "pt-pt") return "pt-PT";
      return lower;
    })
    .filter(Boolean);
  return unique(mapped).sort((a, b) => a.localeCompare(b)).join(",");
}

function dedupSubtitles(list) {
  const seen = new Set();
  const out = [];
  for (const sub of list) {
    const key = `${sub.source || "assrt"}:${sub.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(sub);
  }
  return out;
}

function extensionOf(name) {
  const clean = String(name || "").split(/[?#]/)[0].toLowerCase();
  const match = clean.match(/\.([a-z0-9]+)$/);
  return match ? match[1] : "";
}

function ensureTrailingSlash(value) {
  return String(value || "").replace(/\/?$/, "/");
}

function unique(values) {
  return Array.from(new Set(values.map((value) => String(value || "").trim()).filter(Boolean)));
}

function toErrorMessage(error) {
  return error && typeof error.message === "string" ? error.message : String(error);
}
