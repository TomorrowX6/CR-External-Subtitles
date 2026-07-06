// 内容脚本（isolated world）：字幕叠加层 + 控制面板 + 自动匹配流程。
// 匹配顺序：assrt（射手网伪，经 AniList 标题映射）→ OpenSubtitles 兜底。
// 元数据来自 page-bridge.js 拦截的 Crunchyroll API（DOM 解析作兜底），
// 所有外部请求经由 background service worker 转发。
(() => {
  'use strict';
  if (window.top !== window || window.__ccsPlayerLoaded) return;
  window.__ccsPlayerLoaded = true;

  const state = {
    meta: null,
    results: [],       // 混合结果：{source:'assrt'|'os', ...}
    activeKey: null,   // 'assrt:{id}' 或 'os:{fileId}'
    cues: [],
    offset: 0,
    fontScale: 1,
    bottomPos: 7,
    showSubs: true,
    autoNativeOff: true,
    nativeOff: false,
    video: null,
    matchRun: 0,
    lastRenderedText: null
  };

  const bg = (msg) => chrome.runtime.sendMessage(msg).catch(err => ({ error: err?.message || String(err) }));

  // ---------- 与 MAIN world 桥接 ----------

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.__ccs !== true) return;
    if (e.data.type === 'meta') onMeta(e.data.meta);
    if (e.data.type === 'native-subs-result') onNativeResult(e.data);
  });

  let nativeRetryTimer = null;
  let nativeRetryCount = 0;

  function requestNativeSubs(off) {
    clearTimeout(nativeRetryTimer);
    nativeRetryCount = 0;
    sendNativeReq(off);
  }

  function sendNativeReq(off) {
    window.postMessage({ __ccs: true, type: 'native-subs', off }, window.location.origin);
  }

  function onNativeResult({ ok, off }) {
    if (ok) {
      state.nativeOff = off;
      if (ui.nativeCheck) ui.nativeCheck.checked = off;
      setStatus(off ? '已切换到无字幕视频流' : '已恢复内置字幕', true);
      return;
    }
    if (nativeRetryCount < 15) {
      nativeRetryCount++;
      nativeRetryTimer = setTimeout(() => sendNativeReq(off), 2000);
    } else {
      setStatus('切换内置字幕失败（播放器未就绪？）', true);
    }
  }

  // ---------- 元数据 ----------

  function onMeta(meta) {
    if (!meta || !meta.series) return;
    const key = `${meta.series}|${meta.season}|${meta.episode}`;
    const oldKey = state.meta ? `${state.meta.series}|${state.meta.season}|${state.meta.episode}` : '';
    if (key === oldKey) return;

    state.meta = meta;
    state.cues = [];
    state.results = [];
    state.activeKey = null;
    state.nativeOff = false;
    state.lastRenderedText = null;
    loadOffsetFor(meta.series);
    if (ui.root) {
      ui.queryInput.value = meta.series || '';
      ui.epInput.value = meta.episode ?? '';
      renderResults();
    }
    autoMatch();
  }

  // DOM 兜底：API 拦截失败时从页面元素提取
  function domMeta() {
    if (!/\/watch\//.test(location.pathname)) return null;
    const seriesEl = document.querySelector('a[class*="show-title"], .show-title-link, h4[class*="show-title"]');
    const series = seriesEl?.textContent?.replace(/\s+/g, ' ').trim() || null;
    const h1 = document.querySelector('h1')?.textContent || '';
    let season = null, episode = null, title = null;
    const m = h1.match(/^\s*(?:S(\d+)\s*)?E(\d+)\s*[-–—:]?\s*(.*)$/i);
    if (m) {
      if (m[1]) season = +m[1];
      episode = +m[2];
      title = m[3]?.trim() || null;
    }
    if (season == null) {
      const tm = document.title.match(/Season\s+(\d+)/i);
      if (tm) season = +tm[1];
    }
    if (!series || episode == null) return null;
    return { id: location.pathname, series, season, episode, seasonTitle: null, title };
  }

  setInterval(() => {
    if (!state.meta) {
      const m = domMeta();
      if (m) onMeta(m);
    }
  }, 4000);

  // ---------- 通用工具 ----------

  async function getLangs() {
    const { 'ccs:langs': langs } = await chrome.storage.local.get('ccs:langs');
    return Array.isArray(langs) && langs.length ? langs : ['zh-cn', 'zh-tw', 'ze'];
  }

  const SUB_EXT_RE = /\.(ass|ssa|srt|vtt)$/i;
  const extractEpisode = (name) => window.CCSubParser.extractEpisode(name);
  const variantScore = (name, langs) => window.CCSubParser.variantScore(name, langs);

  // ---------- 自动匹配：assrt 优先，OpenSubtitles 兜底 ----------

  async function autoMatch() {
    const meta = state.meta;
    if (!meta?.series) return;
    const run = ++state.matchRun;
    const label = `${meta.series}${meta.season ? ` S${meta.season}` : ''}${meta.episode != null ? ` E${meta.episode}` : ''}`;
    setStatus(`搜索字幕：${label} …`);
    const langs = await getLangs();
    state.results = [];
    renderResults();

    const { 'ccs:primarySource': pref } = await chrome.storage.local.get('ccs:primarySource');
    const order = pref === 'os' ? ['os', 'assrt'] : ['assrt', 'os'];
    const NAME = { assrt: 'assrt', os: 'OpenSubtitles' };

    for (let i = 0; i < order.length; i++) {
      let done = false;
      try {
        done = order[i] === 'assrt'
          ? await assrtMatch(meta, langs, run)
          : await osMatch(meta, langs, run);
      } catch (_) { done = false; }
      if (run !== state.matchRun || done) return;
      if (i === 0) setStatus(`${NAME[order[0]]} 未命中，回退 ${NAME[order[1]]} …`);
    }
    setStatus(state.results.length
      ? '自动匹配不确定，请在列表中手动选择'
      : `两个源都未找到「${label}」的中文字幕，可手动搜索`);
  }

  // ----- assrt 主源 -----

  async function assrtMatch(meta, langs, run) {
    const t = await bg({ type: 'titles:lookup', name: meta.series });
    if (run !== state.matchRun) return true;

    const queries = [];
    if (t?.chinese) queries.push(t.chinese.split(/[：:]/)[0].trim());
    if (t?.romaji) queries.push(t.romaji);
    queries.push(meta.series);

    let subs = [];
    const tried = new Set();
    for (const q of queries) {
      const qq = (q || '').trim();
      if (!qq || qq.length < 2 || tried.has(qq.toLowerCase())) continue;
      tried.add(qq.toLowerCase());
      setStatus(`assrt 搜索：${qq} …`);
      const r = await bg({ type: 'assrt:search', query: qq });
      if (run !== state.matchRun) return true;
      if (r?.error) { setStatus(`assrt：${r.error}`); continue; }
      if (r?.subs?.length) { subs = r.subs; break; }
      if (tried.size >= 3) break;
    }
    if (!subs.length) return false;

    state.results = [...state.results, ...subs.map(s => ({ source: 'assrt', ...s }))];
    renderResults();

    // 逐个尝试评分最高的前 2 个字幕包（省配额）
    const ranked = rankAssrt(subs, langs, meta);
    for (const sub of ranked.slice(0, 2)) {
      const ok = await loadAssrtSub(sub, run);
      if (run !== state.matchRun) return true;
      if (ok) return true;
    }
    setStatus(`assrt 找到 ${subs.length} 个字幕包但未匹配到第 ${meta.episode ?? '?'} 集，可点击列表手动尝试`);
    return false;
  }

  function rankAssrt(subs, langs, meta) {
    const wantTrad = langs[0] === 'zh-tw';
    return [...subs].map(s => {
      let score = 0;
      const d = s.lang || '';
      if (/简/.test(d) && /繁/.test(d)) score += 3;
      else if (wantTrad ? /繁/.test(d) : /简/.test(d)) score += 3;
      else if (/简|繁|双语/.test(d)) score += 1;
      if (/ass|ssa/i.test(s.subtype)) score += 1;
      if (s.votes != null) score += Math.min(2, s.votes / 5);
      const ep = meta.episode != null ? extractEpisode(s.name) : null;
      if (ep != null) score += ep === meta.episode ? 4 : -3; // 包名带集数：对上加分，对不上降权
      return { s, score };
    }).sort((a, b) => b.score - a.score).map(x => x.s);
  }

  async function loadAssrtSub(sub, run = state.matchRun) {
    const meta = state.meta;
    const langs = await getLangs();
    setStatus(`获取文件列表：${sub.name} …`);
    const d = await bg({ type: 'assrt:detail', id: sub.id });
    if (run !== state.matchRun) return false;
    if (d?.error) { setStatus(`assrt：${d.error}`); return false; }

    const files = (d.files || []).filter(f => SUB_EXT_RE.test(f.name));
    if (!files.length) { setStatus(`「${sub.name}」内没有可用字幕文件（可能是 rar 整包）`); return false; }

    const file = pickAssrtFile(files, meta, langs);
    if (!file) { setStatus(`「${sub.name}」内未找到第 ${meta?.episode ?? '?'} 集`); return false; }

    setStatus(`下载字幕：${file.name} …`);
    const r = await bg({ type: 'assrt:download', id: sub.id, name: file.name, url: file.url });
    if (run !== state.matchRun) return false;
    if (r?.error || !r?.text) { setStatus(`下载失败：${r?.error || '未知错误'}`); return false; }

    return applyCues(r.text, file.name, `assrt:${sub.id}`, sub.site ? `来源 ${sub.site}` : '来源 assrt');
  }

  function pickAssrtFile(files, meta, langs) {
    let candidates = files;
    if (meta?.episode != null) {
      const withEp = files.filter(f => extractEpisode(f.name) === meta.episode);
      if (withEp.length) candidates = withEp;
      else if (files.length > 1) return null; // 多文件但没有对上集数：不猜
    }
    let best = null, bestScore = -1;
    for (const f of candidates) {
      const s = variantScore(f.name, langs);
      if (s > bestScore) { bestScore = s; best = f; }
    }
    return best;
  }

  // ----- OpenSubtitles 兜底 -----

  async function osMatch(meta, langs, run) {
    const attempts = [];
    const seen = new Set();
    const push = (a) => {
      const k = JSON.stringify(a);
      if (a.query && !seen.has(k)) { seen.add(k); attempts.push(a); }
    };
    push({ query: meta.series, season: meta.season ?? undefined, episode: meta.episode ?? undefined });
    if (meta.seasonTitle && meta.seasonTitle !== meta.series) {
      push({ query: meta.seasonTitle, episode: meta.episode ?? undefined });
    }
    if (meta.season) push({ query: meta.series, episode: meta.episode ?? undefined });
    push({ query: meta.series });

    let data = [];
    for (const a of attempts) {
      const resp = await bg({ type: 'os:search', ...a, languages: langs });
      if (run !== state.matchRun) return true;
      if (resp?.error) { setStatus(`OpenSubtitles：${resp.error}`); return false; }
      data = resp?.data || [];
      if (data.length) break;
    }
    if (!data.length) return false;

    state.results = [...state.results, ...data.map(x => ({ source: 'os', ...x }))];
    renderResults();

    const best = pickBestOs(data, langs, meta);
    if (best && (meta.episode == null || best.feature.episode === meta.episode)) {
      return await loadOsSub(best, run);
    }
    return false;
  }

  function pickBestOs(data, langPref, meta) {
    let best = null, bestScore = -Infinity;
    for (const x of data) {
      let s = 0;
      const li = langPref.indexOf(x.lang);
      s += li >= 0 ? (langPref.length - li) * 60 : -100;
      if (meta.episode != null) {
        if (x.feature.episode === meta.episode) s += 1000;
        else if (x.feature.episode != null) s -= 800;
      }
      if (meta.season != null && x.feature.season != null) {
        s += x.feature.season === meta.season ? 200 : -150;
      }
      if (!x.ai) s += 80;
      s += Math.min(90, Math.log10((x.downloads || 0) + 1) * 30);
      if (s > bestScore) { bestScore = s; best = x; }
    }
    return best;
  }

  async function loadOsSub(item, run = state.matchRun) {
    setStatus(`下载字幕：${item.fileName} …`);
    const resp = await bg({ type: 'os:download', fileId: item.fileId });
    if (run !== state.matchRun) return false;

    if (resp?.needLogin) {
      setStatus('OpenSubtitles 下载需登录账号（assrt 源无需登录）');
      ui.loginHint.classList.remove('ccs-hidden');
      return false;
    }
    if (resp?.error || !resp?.text) {
      setStatus(`下载失败：${resp?.error || '未知错误'}`);
      return false;
    }
    const quota = resp.remaining != null ? `，今日剩余配额 ${resp.remaining}` : (resp.cached ? '，缓存' : '');
    return applyCues(resp.text, item.fileName, `os:${item.fileId}`, `来源 OpenSubtitles${quota}`);
  }

  // ----- 加载结果统一入口 -----

  function applyCues(text, fileName, activeKey, sourceNote) {
    const cues = window.CCSubParser.parse(text);
    if (!cues.length) {
      setStatus(`字幕解析失败：${fileName}`);
      return false;
    }
    state.cues = cues;
    state.activeKey = activeKey;
    state.lastRenderedText = null;
    if (ui.loginHint) ui.loginHint.classList.add('ccs-hidden');
    renderResults();
    setStatus(`已加载 ${cues.length} 条字幕（${sourceNote}）`, true);
    if (state.autoNativeOff && !state.nativeOff) requestNativeSubs(true);
    return true;
  }

  // ---------- 手动搜索（两个源都查） ----------

  async function manualSearch() {
    const query = ui.queryInput.value.trim();
    if (!query) return;
    const ep = parseInt(ui.epInput.value, 10);
    const run = ++state.matchRun;
    const langs = await getLangs();
    setStatus(`搜索：${query}${Number.isFinite(ep) ? ` E${ep}` : ''} …`);

    const a = await bg({ type: 'assrt:search', query });
    if (run !== state.matchRun) return;
    const assrtItems = (a?.subs || []).map(s => ({ source: 'assrt', ...s }));

    const o = await bg({
      type: 'os:search',
      query,
      episode: Number.isFinite(ep) ? ep : undefined,
      languages: langs
    });
    if (run !== state.matchRun) return;
    const osItems = (o?.data || []).map(x => ({ source: 'os', ...x }));

    state.results = [...assrtItems, ...osItems];
    renderResults();
    const errs = [a?.error, o?.error].filter(Boolean).join('；');
    setStatus(state.results.length
      ? `assrt ${assrtItems.length} 条 + OpenSubtitles ${osItems.length} 条，点击加载${errs ? `（${errs}）` : ''}`
      : errs || '没有找到结果');
  }

  // ---------- UI ----------

  const ui = {};
  const OS_LANG_LABEL = { 'zh-cn': '简', 'zh-tw': '繁', 'ze': '双语' };

  function assrtLangLabel(desc) {
    const hasS = /简/.test(desc), hasT = /繁/.test(desc);
    if (hasS && hasT) return '简繁';
    if (hasS) return '简';
    if (hasT) return '繁';
    return desc ? desc.slice(0, 3) : '中文';
  }

  function buildUi(mount) {
    const root = document.createElement('div');
    root.className = 'ccs-root';
    root.innerHTML = `
      <div class="ccs-overlay"></div>
      <div class="ccs-fab" title="中文字幕设置">中</div>
      <div class="ccs-panel ccs-hidden">
        <div class="ccs-status">等待剧集信息…</div>
        <div class="ccs-list"></div>
        <div class="ccs-row">
          <input class="ccs-query" type="text" placeholder="系列名（支持中文名搜 assrt）" spellcheck="false">
          <input class="ccs-ep" type="text" placeholder="集" size="3">
          <button class="ccs-btn ccs-search">搜索</button>
          <button class="ccs-btn ccs-rematch" title="按当前剧集重新自动匹配">重新匹配</button>
        </div>
        <div class="ccs-row">
          <span class="ccs-label">时间轴</span>
          <button class="ccs-btn" data-off="-0.5">-0.5</button>
          <button class="ccs-btn" data-off="-0.1">-0.1</button>
          <span class="ccs-offset">+0.0s</span>
          <button class="ccs-btn" data-off="0.1">+0.1</button>
          <button class="ccs-btn" data-off="0.5">+0.5</button>
          <button class="ccs-btn ccs-zero">归零</button>
        </div>
        <div class="ccs-row">
          <span class="ccs-label">字号</span>
          <button class="ccs-btn ccs-font-dec">A-</button>
          <button class="ccs-btn ccs-font-inc">A+</button>
          <span class="ccs-label">位置</span>
          <button class="ccs-btn ccs-pos-up">↑</button>
          <button class="ccs-btn ccs-pos-down">↓</button>
        </div>
        <div class="ccs-row">
          <label><input type="checkbox" class="ccs-show" checked> 显示字幕</label>
          <label><input type="checkbox" class="ccs-native" checked> 关闭内置字幕</label>
        </div>
        <div class="ccs-login-hint ccs-hidden">
          OpenSubtitles 源需要账号，<a class="ccs-open-options" href="#">点此打开设置登录</a>
        </div>
      </div>`;
    mount.appendChild(root);

    ui.root = root;
    ui.overlay = root.querySelector('.ccs-overlay');
    ui.fab = root.querySelector('.ccs-fab');
    ui.panel = root.querySelector('.ccs-panel');
    ui.status = root.querySelector('.ccs-status');
    ui.list = root.querySelector('.ccs-list');
    ui.queryInput = root.querySelector('.ccs-query');
    ui.epInput = root.querySelector('.ccs-ep');
    ui.offsetLabel = root.querySelector('.ccs-offset');
    ui.showCheck = root.querySelector('.ccs-show');
    ui.nativeCheck = root.querySelector('.ccs-native');
    ui.loginHint = root.querySelector('.ccs-login-hint');

    ui.fab.addEventListener('click', () => ui.panel.classList.toggle('ccs-hidden'));
    root.querySelector('.ccs-search').addEventListener('click', manualSearch);
    ui.queryInput.addEventListener('keydown', e => { if (e.key === 'Enter') manualSearch(); e.stopPropagation(); });
    ui.epInput.addEventListener('keydown', e => { if (e.key === 'Enter') manualSearch(); e.stopPropagation(); });
    root.querySelector('.ccs-rematch').addEventListener('click', () => autoMatch());
    root.querySelectorAll('[data-off]').forEach(b =>
      b.addEventListener('click', () => changeOffset(parseFloat(b.dataset.off))));
    root.querySelector('.ccs-zero').addEventListener('click', () => changeOffset(null));
    root.querySelector('.ccs-font-dec').addEventListener('click', () => adjustStyle('fontScale', -0.1));
    root.querySelector('.ccs-font-inc').addEventListener('click', () => adjustStyle('fontScale', 0.1));
    root.querySelector('.ccs-pos-up').addEventListener('click', () => adjustStyle('bottomPos', 1.5));
    root.querySelector('.ccs-pos-down').addEventListener('click', () => adjustStyle('bottomPos', -1.5));
    ui.showCheck.addEventListener('change', () => { state.showSubs = ui.showCheck.checked; });
    ui.nativeCheck.addEventListener('change', () => requestNativeSubs(ui.nativeCheck.checked));
    root.querySelector('.ccs-open-options').addEventListener('click', (e) => {
      e.preventDefault();
      bg({ type: 'ui:openOptions' });
    });
    // 阻止面板内点击触发播放器快捷键/暂停
    ui.panel.addEventListener('click', e => e.stopPropagation());
    ui.fab.addEventListener('click', e => e.stopPropagation());

    if (state.meta) {
      ui.queryInput.value = state.meta.series || '';
      ui.epInput.value = state.meta.episode ?? '';
    }
    ui.nativeCheck.checked = state.autoNativeOff;

    // 跟随播放器 UI 的鼠标活动显示/隐藏按钮
    let hideTimer = null;
    document.addEventListener('mousemove', () => {
      root.classList.add('ccs-cursor-active');
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        if (ui.panel.classList.contains('ccs-hidden')) {
          root.classList.remove('ccs-cursor-active');
        }
      }, 3000);
    }, { passive: true });
  }

  function setStatus(text, ok = false) {
    if (!ui.status) return;
    ui.status.textContent = text;
    ui.status.classList.toggle('ccs-ok', !!ok);
  }

  function rowKey(x) {
    return x.source === 'assrt' ? `assrt:${x.id}` : `os:${x.fileId}`;
  }

  function renderResults() {
    if (!ui.list) return;
    ui.list.textContent = '';
    for (const x of state.results.slice(0, 30)) {
      const isAssrt = x.source === 'assrt';
      const row = document.createElement('div');
      row.className = 'ccs-item' + (rowKey(x) === state.activeKey ? ' ccs-item-active' : '');

      const src = document.createElement('span');
      src.className = 'ccs-src' + (isAssrt ? ' ccs-src-assrt' : '');
      src.textContent = isAssrt ? '射手' : 'OS';

      const lang = document.createElement('span');
      lang.className = 'ccs-tag';
      lang.textContent = isAssrt ? assrtLangLabel(x.lang) : (OS_LANG_LABEL[x.lang] || x.lang);

      const name = document.createElement('span');
      name.className = 'ccs-name';
      name.textContent = isAssrt ? x.name : x.fileName;
      name.title = name.textContent;

      const info = document.createElement('span');
      info.className = 'ccs-info';
      if (isAssrt) {
        info.textContent = `${x.site || ''}${x.votes != null && x.votes > 0 ? ` ★${x.votes}` : ''}`;
      } else {
        const se = x.feature.episode != null ? ` S${x.feature.season ?? '?'}E${x.feature.episode}` : '';
        info.textContent = `↓${x.downloads}${se}${x.ai ? ' AI' : ''}`;
      }

      row.append(src, lang, name, info);
      row.addEventListener('click', () => {
        const run = ++state.matchRun;
        if (isAssrt) loadAssrtSub(x, run);
        else loadOsSub(x, run);
      });
      ui.list.appendChild(row);
    }
  }

  // ---------- 时间轴偏移（按系列记忆） ----------

  let offsetSaveTimer = null;

  function offsetKey(series) {
    return `ccs:offset:${series}`;
  }

  async function loadOffsetFor(series) {
    const key = offsetKey(series);
    const v = (await chrome.storage.local.get(key))[key];
    state.offset = typeof v === 'number' ? v : 0;
    updateOffsetLabel();
  }

  function changeOffset(delta) {
    state.offset = delta == null ? 0 : Math.round((state.offset + delta) * 10) / 10;
    state.lastRenderedText = null;
    updateOffsetLabel();
    clearTimeout(offsetSaveTimer);
    if (state.meta?.series) {
      const key = offsetKey(state.meta.series);
      offsetSaveTimer = setTimeout(() => chrome.storage.local.set({ [key]: state.offset }), 500);
    }
  }

  function updateOffsetLabel() {
    if (ui.offsetLabel) {
      ui.offsetLabel.textContent = `${state.offset >= 0 ? '+' : ''}${state.offset.toFixed(1)}s`;
    }
  }

  // ---------- 字幕外观微调（字号/位置，全局记忆） ----------

  let styleSaveTimer = null;

  function adjustStyle(prop, delta) {
    if (prop === 'fontScale') {
      state.fontScale = Math.min(2, Math.max(0.6, Math.round((state.fontScale + delta) * 10) / 10));
    } else {
      state.bottomPos = Math.min(40, Math.max(2, Math.round((state.bottomPos + delta) * 10) / 10));
    }
    applyOverlayStyle();
    clearTimeout(styleSaveTimer);
    styleSaveTimer = setTimeout(() => chrome.storage.local.set({
      'ccs:fontScale': state.fontScale,
      'ccs:bottomPos': state.bottomPos
    }), 500);
  }

  function applyOverlayStyle() {
    if (!ui.root) return;
    const v = state.video;
    const base = v ? Math.max(16, Math.round(v.clientHeight * 0.045)) : 24;
    ui.root.style.setProperty('--ccs-fs', `${Math.round(base * state.fontScale)}px`);
    ui.root.style.setProperty('--ccs-bottom', `${state.bottomPos}%`);
  }

  // ---------- 渲染循环 ----------

  function escapeHtml(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function renderTick() {
    if (!ui.overlay) return;
    const v = state.video;
    if (!v || !state.showSubs || !state.cues.length) {
      if (state.lastRenderedText !== '') {
        state.lastRenderedText = '';
        ui.overlay.innerHTML = '';
      }
      return;
    }
    const t = v.currentTime + state.offset;
    const parts = [];
    for (const c of state.cues) {
      if (c.start > t) break;
      if (t <= c.end) parts.push(c.text);
    }
    const text = parts.join('\n');
    if (text === state.lastRenderedText) return;
    state.lastRenderedText = text;
    ui.overlay.innerHTML = text ? escapeHtml(text).replace(/\n/g, '<br>') : '';
  }

  // ---------- 挂载与视频跟踪 ----------

  function mountPoint(video) {
    return document.querySelector('.player-container') || video.parentElement || document.body;
  }

  setInterval(() => {
    const video = document.querySelector('video');
    if (video && video !== state.video) state.video = video;

    if (video) {
      if (!ui.root || !ui.root.isConnected) {
        if (ui.root) ui.root.remove();
        buildUi(mountPoint(video));
        renderResults();
        updateOffsetLabel();
        if (state.meta) {
          setStatus(state.cues.length ? `已加载 ${state.cues.length} 条字幕` : '等待字幕…');
        }
      }
      applyOverlayStyle();
    } else if (ui.root) {
      ui.overlay.innerHTML = '';
      state.lastRenderedText = '';
    }
  }, 1000);

  setInterval(renderTick, 100);

  // 全屏时隐藏悬浮球与面板（字幕叠加层保留）
  document.addEventListener('fullscreenchange', () => {
    const fs = !!document.fullscreenElement;
    if (ui.root) {
      ui.root.classList.toggle('ccs-fullscreen', fs);
      if (fs) ui.panel.classList.add('ccs-hidden');
    }
  });

  // 初始化偏好
  chrome.storage.local.get(['ccs:autoNativeOff', 'ccs:fontScale', 'ccs:bottomPos'])
    .then((s) => {
      state.autoNativeOff = s['ccs:autoNativeOff'] !== false;
      if (typeof s['ccs:fontScale'] === 'number') state.fontScale = s['ccs:fontScale'];
      if (typeof s['ccs:bottomPos'] === 'number') state.bottomPos = s['ccs:bottomPos'];
      if (ui.nativeCheck) ui.nativeCheck.checked = state.autoNativeOff;
      applyOverlayStyle();
    });
})();
