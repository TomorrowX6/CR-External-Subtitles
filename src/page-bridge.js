// MAIN world 脚本（document_start）：
// 1. 拦截 Crunchyroll 自身 API 响应，提取当前剧集元数据（系列名/季/集）
// 2. 通过播放器内部 tracksOrchestrator 切换到无字幕(clean)视频流，实现"关闭内置字幕"
//    （Crunchyroll 的字幕是硬字幕：每种语言是一条独立视频流，CSS 无法隐藏）
// 与扩展内容脚本之间通过 window.postMessage({ __ccs: true, ... }) 通信。
(() => {
  'use strict';
  if (window.__ccsBridgeLoaded) return;
  window.__ccsBridgeLoaded = true;

  const post = (data) => window.postMessage({ __ccs: true, ...data }, window.location.origin);

  // ---------- 元数据拦截 ----------

  let lastMetaKey = '';

  function emitMeta(meta) {
    if (!meta || !meta.series) return;
    const key = JSON.stringify(meta);
    if (key === lastMetaKey) return;
    lastMetaKey = key;
    post({ type: 'meta', meta });
  }

  function extractFromObjects(json) {
    const items = json?.data;
    if (!Array.isArray(items)) return;
    for (const item of items) {
      const em = item?.episode_metadata;
      if (em && em.series_title) {
        emitMeta({
          id: item.id || null,
          series: em.series_title,
          season: em.season_number ?? null,
          episode: em.episode_number ?? null,
          seasonTitle: em.season_title || null,
          title: item.title || null
        });
        return;
      }
      // 剧场版等：无 episode_metadata，回退用条目自身标题
      if (item?.type === 'movie' || item?.movie_metadata) {
        emitMeta({
          id: item.id || null,
          series: item.title || item.movie_metadata?.movie_listing_title || '',
          season: null,
          episode: null,
          seasonTitle: null,
          title: item.title || null
        });
        return;
      }
    }
  }

  const origFetch = window.fetch;
  window.fetch = async function (...args) {
    const res = await origFetch.apply(this, args);
    try {
      const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');
      if (/\/content\/v2\/cms\/objects\//.test(url)) {
        res.clone().json().then(extractFromObjects).catch(() => {});
      }
    } catch (_) { /* 拦截失败不影响页面 */ }
    return res;
  };

  // ---------- 内置字幕开关（clean 流切换） ----------

  function getTracksOrchestrator() {
    const el = document.querySelector('.player-container');
    if (!el) return null;
    const key = Object.keys(el).find(k => k.startsWith('__reactFiber'));
    if (!key) return null;
    const comp = el[key]?.return?.stateNode;
    return comp?.player?._katamariPlayer?.playerOrchestrator?.tracksOrchestrator || null;
  }

  function setNativeSubs(off) {
    const tracks = getTracksOrchestrator();
    const avail = tracks?._availableTextTracks;
    if (!avail || !avail.length) return false;

    if (off) {
      let clean = avail.find(t => t.language === 'off');
      if (!clean) {
        const url0 = avail[0]?.videoUrl?.href || avail[0]?.videoUrl;
        if (!url0) return false;
        const cleanUrl = String(url0).replace(/\/\d+\/[^/]+\/(dash\/manifest\.mpd)/, '/1/clean/$1');
        if (cleanUrl === String(url0)) return false;
        clean = { role: 2, format: 2, language: 'off', displayName: 'None', videoUrl: new URL(cleanUrl) };
        avail.push(clean);
      }
      tracks.setTextTrack(clean);
    } else {
      const t = avail.find(x => x.language !== 'off');
      if (!t) return false;
      tracks.setTextTrack(t);
    }
    return true;
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.__ccs !== true) return;
    if (e.data.type === 'native-subs') {
      let ok = false;
      try { ok = setNativeSubs(!!e.data.off); } catch (_) { ok = false; }
      post({ type: 'native-subs-result', ok, off: !!e.data.off, reqId: e.data.reqId || null });
    }
  });
})();
