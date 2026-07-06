// Service Worker：字幕源 API 调用（assrt 主源 + OpenSubtitles 兜底 + AniList 标题映射）、
// 字幕缓存与配额记录。内容脚本通过 chrome.runtime.sendMessage 与这里通信，避免页面 CORS 限制。
import { CONFIG } from './config.js';

chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());

// API 密钥由用户在设置页填写
async function getSecrets() {
  const s = await chrome.storage.local.get(['ccs:assrtToken', 'ccs:osKey']);
  return {
    assrtToken: (s['ccs:assrtToken'] || '').trim(),
    osKey: (s['ccs:osKey'] || '').trim()
  };
}

async function requireOsKey() {
  const { osKey } = await getSecrets();
  if (!osKey) throw new Error('未设置 OpenSubtitles API Key（设置页填写）');
  return osKey;
}

// ==================== 射手网(伪) assrt.net ====================

// 简单滑动窗口节流：该 token 配额为每分钟 ASSRT_RATE_PER_MIN 次
const assrtTimes = [];

async function assrtThrottle() {
  const now = Date.now();
  while (assrtTimes.length && now - assrtTimes[0] > 60000) assrtTimes.shift();
  if (assrtTimes.length >= CONFIG.ASSRT_RATE_PER_MIN) {
    const wait = 61000 - (now - assrtTimes[0]);
    if (wait > 25000) throw new Error('assrt 请求频率受限（5次/分钟），请稍后重试');
    await new Promise(r => setTimeout(r, wait));
  }
  assrtTimes.push(Date.now());
}

// 可用 API 域名索引（跨 SW 重启记忆在 session storage）
let assrtBaseIdx = null;

async function assrtApi(path, params) {
  const { assrtToken } = await getSecrets();
  if (!assrtToken) throw new Error('未设置 assrt token（设置页填写）');
  await assrtThrottle();
  const p = new URLSearchParams(params);
  p.set('token', assrtToken);

  if (assrtBaseIdx == null) {
    assrtBaseIdx = (await chrome.storage.session.get('ccs:assrtBase'))['ccs:assrtBase'] ?? 0;
  }
  const bases = CONFIG.ASSRT_BASES;
  const order = [assrtBaseIdx, ...bases.map((_, i) => i).filter(i => i !== assrtBaseIdx)];

  let lastErr = null;
  for (const i of order) {
    let res;
    try {
      res = await fetch(`${bases[i]}${path}?${p}`, { headers: { 'Accept': 'application/json' } });
    } catch (e) {
      lastErr = e; // 网络层失败（如 SNI 拦截）→ 换下一个域名
      continue;
    }
    const j = await res.json().catch(() => ({}));
    if (j.status !== 0) {
      // API 层错误（配额/参数等）：换域名也没用，直接报错
      const hint = j.status === 30900 ? '（频率超限，稍后自动可用）' : '';
      throw new Error(`assrt: ${j.errmsg || 'HTTP ' + res.status}${hint}`);
    }
    if (i !== assrtBaseIdx) {
      assrtBaseIdx = i;
      chrome.storage.session.set({ 'ccs:assrtBase': i });
    }
    return j.sub || {};
  }
  throw new Error(`assrt: API 域名均不可达（${lastErr?.message || '网络错误'}）`);
}

// file0.assrt.net 的 https 证书有效，把 API 返回的 http 下载链接升级为 https
function normalizeFileUrl(u) {
  if (!u) return u;
  return u.replace(/^http:\/\/([a-z0-9.-]*assrt\.net)/i, 'https://$1');
}

// assrt 后端在空结果等情况下会把数组序列化成对象（如 "subs":{}），统一归一化
function toArray(x) {
  if (Array.isArray(x)) return x;
  if (x && typeof x === 'object') return Object.values(x);
  return [];
}

async function assrtSearch(query) {
  const key = `ccs:assrtq:${query.toLowerCase().trim()}`;
  const cached = (await chrome.storage.session.get(key))[key];
  if (cached && Date.now() - cached.ts < 30 * 60 * 1000) return cached.subs;

  const sub = await assrtApi('/sub/search', { q: query, cnt: 15, pos: 0 });
  const subs = toArray(sub.subs).map(s => ({
    id: s.id,
    name: s.native_name || s.videoname || String(s.id),
    videoname: s.videoname || '',
    lang: s.lang?.desc || '',
    subtype: s.subtype || '',
    site: s.release_site || '',
    votes: s.vote_score ?? null,
    time: s.upload_time || ''
  }));
  await chrome.storage.session.set({ [key]: { ts: Date.now(), subs } });
  return subs;
}

// 详情：拿压缩包内文件列表。下载 URL 有时效，缓存时间要短。
async function assrtDetail(id, force = false) {
  const key = `ccs:assrtd:${id}`;
  if (!force) {
    const cached = (await chrome.storage.session.get(key))[key];
    if (cached && Date.now() - cached.ts < 8 * 60 * 1000) return cached.data;
  }
  const sub = await assrtApi('/sub/detail', { id });
  const s = toArray(sub.subs)[0];
  if (!s) throw new Error('assrt: 详情为空');
  const files = toArray(s.filelist).map(f => ({ name: f.f, size: f.s || '', url: f.url }));
  // 非压缩包：单文件直接给 url
  if (!files.length && s.url) {
    files.push({ name: s.filename || s.native_name || String(id), size: s.size || '', url: s.url });
  }
  const data = { id, files };
  await chrome.storage.session.set({ [key]: { ts: Date.now(), data } });
  return data;
}

async function assrtDownload({ id, name, url }) {
  const cacheId = `assrt:${id}:${name}`;
  const k = `ccs:sub:${cacheId}`;
  const cached = (await chrome.storage.local.get(k))[k];
  if (cached?.text) return { text: cached.text, fileName: name, cached: true };

  // 每个链接先试 https（file0 证书有效），失败退回原始 http
  const fetchFile = async (link) => {
    if (!link) return null;
    for (const u of [...new Set([normalizeFileUrl(link), link])]) {
      try {
        const res = await fetch(u);
        if (res.ok) return await res.arrayBuffer();
      } catch (_) { /* 换下一个变体 */ }
    }
    return null;
  };

  let buf = await fetchFile(url);
  if (!buf) {
    // 链接可能已过期，强制刷新详情后重试一次
    const d = await assrtDetail(id, true);
    const f = d.files.find(x => x.name === name);
    buf = await fetchFile(f?.url);
  }
  if (!buf) return { error: 'assrt: 字幕文件下载失败（链接失效或网络受限）' };

  const text = decodeSubtitle(buf);
  await cacheSubtitle(cacheId, { text, name, ts: Date.now() });
  return { text, fileName: name };
}

// ==================== AniList 标题映射 ====================

// CR 给英文官方名，assrt 上多为中文译名/罗马字；用 AniList 查同一部作品的各语言标题
async function lookupTitles(name) {
  const key = `ccs:titles:${name.toLowerCase().trim()}`;
  const cached = (await chrome.storage.local.get(key))[key];
  if (cached) return cached;

  let m = null;
  try {
    const res = await fetch(CONFIG.ANILIST_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({
        query: 'query($s:String){Media(search:$s,type:ANIME){title{romaji english native}synonyms}}',
        variables: { s: name }
      })
    });
    m = (await res.json())?.data?.Media || null;
  } catch (_) { /* AniList 不可用时直接用原名 */ }

  // 中文名：含 CJK 表意文字且不含假名（排除日文标题）
  const zh = (m?.synonyms || []).find(s =>
    /[一-鿿]/.test(s) && !/[぀-ヿ]/.test(s)
  ) || null;

  const titles = {
    romaji: m?.title?.romaji || null,
    english: m?.title?.english || null,
    native: m?.title?.native || null,
    chinese: zh
  };
  if (m) await chrome.storage.local.set({ [key]: titles });
  return titles;
}

// ==================== OpenSubtitles（兜底源） ====================

function apiHeaders(key, extra = {}) {
  return {
    'Api-Key': key,
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'User-Agent': CONFIG.APP_UA,
    'X-User-Agent': CONFIG.APP_UA,
    ...extra
  };
}

async function apiBase() {
  const { 'ccs:apiBase': base } = await chrome.storage.local.get('ccs:apiBase');
  return base || CONFIG.API_BASE;
}

async function login(username, password) {
  const key = await requireOsKey();
  const res = await fetch(`${CONFIG.API_BASE}/login`, {
    method: 'POST',
    headers: apiHeaders(key),
    body: JSON.stringify({ username, password })
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.token) {
    throw new Error(j.message || `登录失败 (HTTP ${res.status})`);
  }
  const store = {
    'ccs:token': j.token,
    'ccs:cred': { username, password },
    'ccs:user': {
      name: j.user?.nickname || username,
      vip: !!j.user?.vip,
      allowedDownloads: j.user?.allowed_downloads ?? null,
      level: j.user?.level || ''
    }
  };
  if (j.base_url) store['ccs:apiBase'] = `https://${j.base_url}/api/v1`;
  await chrome.storage.local.set(store);
  return store['ccs:user'];
}

async function ensureToken() {
  const { 'ccs:token': token, 'ccs:cred': cred } = await chrome.storage.local.get(['ccs:token', 'ccs:cred']);
  if (token) return token;
  if (cred?.username) return (await loginAndGetToken(cred));
  return null;
}

async function loginAndGetToken(cred) {
  await login(cred.username, cred.password);
  const { 'ccs:token': token } = await chrome.storage.local.get('ccs:token');
  return token;
}

async function search({ query, season, episode, languages }) {
  const langs = (languages && languages.length ? languages : CONFIG.DEFAULT_LANGS)
    .map(l => l.toLowerCase()).sort();
  const p = new URLSearchParams();
  p.set('query', String(query || '').toLowerCase().trim());
  if (episode != null) p.set('episode_number', String(episode));
  if (season != null) p.set('season_number', String(season));
  p.set('languages', langs.join(','));
  p.set('order_by', 'download_count');
  p.set('order_direction', 'desc');

  const key = await requireOsKey();
  const res = await fetch(`${await apiBase()}/subtitles?${p}`, { headers: apiHeaders(key) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.message || `搜索失败 (HTTP ${res.status})`);

  return (j.data || []).map(d => {
    const a = d.attributes || {};
    const ft = a.feature_details || {};
    const file = (a.files || [])[0] || {};
    return {
      id: d.id,
      lang: (a.language || '').toLowerCase(),
      release: a.release || '',
      downloads: a.download_count || 0,
      ai: !!(a.ai_translated || a.machine_translated),
      hi: !!a.hearing_impaired,
      feature: {
        type: ft.feature_type || '',
        title: ft.title || '',
        parent: ft.parent_title || '',
        season: ft.season_number ?? null,
        episode: ft.episode_number ?? null,
        year: ft.year ?? null
      },
      fileId: file.file_id,
      fileName: file.file_name || a.release || String(d.id)
    };
  }).filter(x => x.fileId);
}

async function download(fileId) {
  const cacheId = `os:${fileId}`;
  const cacheKey = `ccs:sub:${cacheId}`;
  const cached = (await chrome.storage.local.get(cacheKey))[cacheKey];
  if (cached?.text) return { text: cached.text, fileName: cached.name, cached: true };

  let token = await ensureToken();
  if (!token) return { error: '未登录 OpenSubtitles', needLogin: true };

  const key = await requireOsKey();
  const doRequest = async (tk) => fetch(`${await apiBase()}/download`, {
    method: 'POST',
    headers: apiHeaders(key, { Authorization: `Bearer ${tk}` }),
    body: JSON.stringify({ file_id: fileId })
  });

  let res = await doRequest(token);
  if (res.status === 401 || res.status === 403) {
    const { 'ccs:cred': cred } = await chrome.storage.local.get('ccs:cred');
    if (!cred?.username) return { error: '登录已过期，请重新登录', needLogin: true };
    await chrome.storage.local.remove('ccs:token');
    token = await loginAndGetToken(cred);
    res = await doRequest(token);
  }

  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.link) {
    return { error: j.message || `下载失败 (HTTP ${res.status})` };
  }

  await chrome.storage.local.set({
    'ccs:quota': {
      remaining: j.remaining ?? null,
      requests: j.requests ?? null,
      resetTime: j.reset_time_utc || j.reset_time || null,
      ts: Date.now()
    }
  });

  const fileRes = await fetch(j.link);
  if (!fileRes.ok) return { error: `字幕文件获取失败 (HTTP ${fileRes.status})` };
  const text = decodeSubtitle(await fileRes.arrayBuffer());

  await cacheSubtitle(cacheId, { text, name: j.file_name || String(fileId), ts: Date.now() });
  return { text, fileName: j.file_name, remaining: j.remaining ?? null };
}

// ==================== 字幕本地缓存（LRU） ====================

async function cacheSubtitle(cacheId, entry) {
  const { 'ccs:subIndex': index = [] } = await chrome.storage.local.get('ccs:subIndex');
  const next = index.filter(id => id !== cacheId);
  next.push(cacheId);
  const toSet = { [`ccs:sub:${cacheId}`]: entry };
  const toRemove = [];
  while (next.length > CONFIG.SUB_CACHE_MAX) {
    toRemove.push(`ccs:sub:${next.shift()}`);
  }
  toSet['ccs:subIndex'] = next;
  await chrome.storage.local.set(toSet);
  if (toRemove.length) await chrome.storage.local.remove(toRemove);
}

// ==================== 编码检测：UTF-8 → GB18030/Big5 择优 ====================

function decodeSubtitle(buf) {
  const bytes = new Uint8Array(buf);
  try {
    return stripBom(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (_) { /* 不是合法 UTF-8，尝试传统中文编码 */ }

  let best = null;
  let bestScore = -Infinity;
  for (const enc of ['gb18030', 'big5', 'utf-16le', 'utf-16be']) {
    let text;
    try { text = new TextDecoder(enc).decode(bytes); } catch (_) { continue; }
    const s = cjkScore(text);
    if (s > bestScore) { bestScore = s; best = text; }
  }
  return stripBom(best ?? new TextDecoder('utf-8').decode(bytes));
}

function stripBom(s) {
  return s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s;
}

// 统计非 ASCII 字符中常用 CJK 的占比，用于在候选编码之间择优
function cjkScore(text) {
  let cjk = 0, bad = 0, total = 0;
  const sample = text.slice(0, 8000);
  for (const ch of sample) {
    const c = ch.codePointAt(0);
    if (c <= 127) continue;
    total++;
    if ((c >= 0x4E00 && c <= 0x9FFF) ||   // CJK 统一表意文字
        (c >= 0x3000 && c <= 0x303F) ||   // CJK 标点
        (c >= 0xFF00 && c <= 0xFFEF)) {   // 全角字符
      cjk++;
    } else if (c === 0xFFFD || (c >= 0xE000 && c <= 0xF8FF)) {
      bad++;
    }
  }
  if (!total) return 0;
  return (cjk - bad * 3) / total;
}

// ==================== 消息路由 ====================

async function handle(msg) {
  switch (msg.type) {
    // assrt 主源
    case 'assrt:search':
      return { subs: await assrtSearch(msg.query) };
    case 'assrt:detail':
      return await assrtDetail(msg.id, !!msg.force);
    case 'assrt:download':
      return await assrtDownload(msg);
    // AniList 标题映射
    case 'titles:lookup':
      return await lookupTitles(msg.name);
    // OpenSubtitles 兜底
    case 'os:search':
      return { data: await search(msg) };
    case 'os:download':
      return await download(msg.fileId);
    case 'os:login':
      return { user: await login(msg.username, msg.password) };
    case 'os:logout':
      await chrome.storage.local.remove(['ccs:token', 'ccs:cred', 'ccs:user', 'ccs:quota', 'ccs:apiBase']);
      return { ok: true };
    case 'ui:openOptions':
      chrome.runtime.openOptionsPage();
      return { ok: true };
    case 'os:status': {
      const s = await chrome.storage.local.get(['ccs:user', 'ccs:quota', 'ccs:cred']);
      return {
        loggedIn: !!s['ccs:cred'],
        user: s['ccs:user'] || null,
        quota: s['ccs:quota'] || null
      };
    }
    default:
      return { error: `未知消息类型: ${msg.type}` };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handle(msg)
    .then(sendResponse)
    .catch(err => sendResponse({ error: err?.message || String(err) }));
  return true; // 异步响应
});
