(() => {
  "use strict";

  // ---------------------------------------------------------------------------
  // Constants & state
  // ---------------------------------------------------------------------------
  const PAGE_HIDE_STYLE_ID = "cr-external-subtitles-hide-native";
  const CACHE_KEY = "crExternalSubtitleCache";
  const STYLE_KEY = "crSubtitleStyle";
  const FONTS_KEY = "crSubtitleFonts";
  const DOCK_KEY = "crSubtitleDockPosition";

  const DEFAULT_STYLE = {
    fontScale: 1,          // multiplier applied to a height-relative base size
    color: "#ffffff",
    strokeWidth: 1.8,      // px at the base size, scaled with the rendered size
    strokeColor: "#000000",
    shadow: true,
    bgOpacity: 0,          // 0..1 dark box behind the text
    bottomPct: 7,          // vertical position, % from the bottom of the video
    fontFamily: "",        // "" = built-in stack; otherwise a key/imported name
    fontWeight: 600,
    lineHeight: 1.28
  };

  // Subtitle cap size as a fraction of the video height. ~3.8% reads like a
  // normal streaming-caption default rather than oversized fansub text.
  const SUB_SIZE_RATIO = 0.038;

  const FONT_PRESETS = [
    { key: "", label: "默认（无衬线）" },
    { key: "serif", label: "衬线 Serif" },
    { key: "rounded", label: "圆体 Rounded" },
    { key: "mono", label: "等宽 Mono" }
  ];

  const FONT_STACKS = {
    "": `"Microsoft YaHei", "PingFang SC", "Hiragino Sans GB", Arial, sans-serif`,
    serif: `"Source Han Serif SC", "Noto Serif CJK SC", "SimSun", Georgia, serif`,
    rounded: `"Yuanti SC", "Hiragino Maru Gothic ProN", "Comic Sans MS", sans-serif`,
    mono: `"Cascadia Code", "Consolas", "Microsoft YaHei", monospace`
  };

  const GENERIC_TITLE_HINTS = [
    "watch popular anime",
    "play games & shop online",
    "crunchyroll: watch popular anime"
  ];
  const GENERIC_EXACT = new Set(["crunchyroll", "discover", "watch", "browse", "home"]);

  const CHINESE_HINT = /(简|繁|中|双语|chs|cht|gb|big5|zh|cn|sc|tc|chi|chinese)/i;
  const STOP_WORDS = new Set([
    "the", "a", "an", "and", "or", "to", "of", "on", "in", "watch", "crunchyroll",
    "episode", "ep", "season", "sub", "dub", "online", "anime"
  ]);

  const state = {
    settings: null,
    style: { ...DEFAULT_STYLE },
    fonts: [],
    host: null,
    shadow: null,
    video: null,
    cues: [],
    activeIndex: -1,
    offsetMs: 0,
    metadata: null,
    remoteMeta: null,
    titleVariants: null,
    titleVariantsFor: "",
    candidates: [],
    selectedSub: null,
    open: false,
    resultsOpen: false,
    styleOpen: false,
    dockPosition: null,
    dockDrag: null,
    dragSuppressClick: false,
    lastUrl: location.href,
    autoStartedForKey: "",
    metaReadyForKey: "",
    lastEpisodeKey: "",
    lastBeacon: "",
    isRenderer: false,
    geometryListenersInstalled: false,
    el: {}
  };

  const IS_TOP = window.top === window;

  bootstrap();

  async function bootstrap() {
    state.settings = await send("settings:get");
    const stored = await chrome.storage.local.get([STYLE_KEY, FONTS_KEY, DOCK_KEY]);
    state.style = { ...DEFAULT_STYLE, ...(stored[STYLE_KEY] || {}) };
    state.fonts = Array.isArray(stored[FONTS_KEY]) ? stored[FONTS_KEY] : [];
    state.dockPosition = stored[DOCK_KEY] || null;

    setInterval(scan, 1000);
    requestAnimationFrame(renderLoop);
    await scan();
  }

  // ---------------------------------------------------------------------------
  // Page scanning
  //
  // The script runs in every frame. The Crunchyroll watch page (top frame) holds
  // the series/episode DOM; the Vilos player (a cross-origin static.crunchyroll
  // .com iframe) holds the actual <video>. So:
  //   - the top frame always extracts metadata and beacons it to the background;
  //   - whichever frame owns the <video> renders the overlay + control row and
  //     pulls metadata from the background when its own DOM has none.
  // ---------------------------------------------------------------------------
  async function scan() {
    if (location.href !== state.lastUrl) {
      state.lastUrl = location.href;
      resetForNavigation();
    }

    const localWatch = isLocalWatchPage();

    // Top frame: extract + beacon metadata for the whole tab.
    if (IS_TOP && localWatch) {
      state.metadata = extractMetadata();
      beaconMetadata(state.metadata);
    }

    const video = findMainVideo();
    if (video && video !== state.video) attachVideo(video);

    // Decide whether THIS frame should render the UI: it needs a real <video>,
    // and the tab must be a watch page (known locally, or relayed for an iframe).
    if (!IS_TOP || !localWatch) state.remoteMeta = await fetchRemoteMeta();
    const watchActive = localWatch || !!state.remoteMeta?.watchActive || window.__CR_SUB_TEST__ === true;
    const shouldRender = !!state.video && watchActive;

    if (shouldRender) ensureRenderer();
    setDockVisible(shouldRender);
    if (!shouldRender) return;

    if (state.settings?.autoDisableNativeCaptions) disableNativeCaptions();

    const meta = effectiveMetadata();
    if (state.el.search && !state.el.search.value && meta.query) {
      state.el.search.value = meta.query;
    }

    const key = episodeKey();
    if (key && key !== state.lastEpisodeKey) {
      if (state.lastEpisodeKey) resetForNavigation();
      state.lastEpisodeKey = key;
    }

    if (meta.ready && state.metaReadyForKey !== key) {
      state.metaReadyForKey = key;
      const label = [meta.series, meta.episodeLabel].filter(Boolean).join(" · ");
      if (label) setStatus("idle", `已识别：${label}`);
    }

    if (key && meta.ready && state.autoStartedForKey !== key) {
      state.autoStartedForKey = key;
      await tryLoadCachedOrAutoSearch(key);
    }
  }

  function resetForNavigation() {
    state.cues = [];
    state.activeIndex = -1;
    state.selectedSub = null;
    state.candidates = [];
    state.autoStartedForKey = "";
    state.metaReadyForKey = "";
    setSubtitleText("");
    if (state.host) {
      renderResults();
      if (state.el.search) state.el.search.value = "";
      setStatus("idle", "页面已切换，等待视频");
    }
  }

  function ensureRenderer() {
    if (state.isRenderer) return;
    state.isRenderer = true;
    createUi();
    installGeometryListeners();
    installNativeCaptionHider();
    applyStyle();
    injectFonts();
    refreshFontSelect();
  }

  function effectiveMetadata() {
    if (state.metadata?.ready) return state.metadata;
    if (state.remoteMeta?.metadata?.ready) return state.remoteMeta.metadata;
    return state.metadata || state.remoteMeta?.metadata || extractMetadata();
  }

  async function beaconMetadata(metadata) {
    const fingerprint = `${location.href}|${metadata.series}|${metadata.episodeNumber}|${metadata.ready}`;
    if (fingerprint === state.lastBeacon) return;
    state.lastBeacon = fingerprint;
    try {
      await send("meta:set", { watchUrl: location.href, watchActive: true, metadata });
    } catch {
      // Background may be asleep; the next tick re-beacons.
    }
  }

  async function fetchRemoteMeta() {
    try {
      return await send("meta:get");
    } catch {
      return state.remoteMeta;
    }
  }

  function isLocalWatchPage() {
    return window.__CR_SUB_TEST__ === true || /\/watch\//i.test(location.pathname);
  }

  function findMainVideo() {
    const videos = Array.from(document.querySelectorAll("video"));
    if (!videos.length) return null;
    // Prefer a properly laid-out player; ignore tiny tracking/preview videos.
    const sized = videos
      .map((video) => ({ video, area: videoArea(video) }))
      .filter((item) => item.area >= 200 * 120)
      .sort((a, b) => b.area - a.area);
    if (sized.length) return sized[0].video;
    // Fall back to the largest element so the dock can appear before playback.
    return videos.sort((a, b) => videoArea(b) - videoArea(a))[0] || null;
  }

  function videoArea(video) {
    const rect = video.getBoundingClientRect();
    return rect.width * rect.height;
  }

  function attachVideo(video) {
    state.video = video;
    video.addEventListener("loadedmetadata", updateGeometry, { passive: true });
    video.addEventListener("resize", updateGeometry, { passive: true });
    video.textTracks?.addEventListener?.("addtrack", disableNativeCaptions);
    updateGeometry();
    disableNativeCaptions();
    setStatus("idle", "已检测到 Crunchyroll 视频");
  }

  // ---------------------------------------------------------------------------
  // Metadata extraction (robust against the generic SPA title)
  // ---------------------------------------------------------------------------
  function extractMetadata() {
    const watch = location.pathname.match(/\/watch\/([^/]+)(?:\/([^/?#]+))?/i);
    const episodeId = watch?.[1] || "";
    const slugRaw = decodeURIComponent(watch?.[2] || canonicalSlug() || "");
    const slug = slugRaw.replace(/[-_]+/g, " ").trim();

    // SERIES — the ONLY reliable source. Crunchyroll's <title>/og:title are
    // episode-level (e.g. "Season 1 | E1 - To You in 2016"), so they must never
    // be used as the series name. The series link/heading is what we trust.
    const series = pickSeriesName();

    // og:title carries clean "Season X | EY - Episode Title" info.
    const ogTitle = document.querySelector('meta[property="og:title"]')?.content || "";
    // The main heading is the episode title, usually prefixed: "E1 - To You…".
    const h1 = cleanText(firstText([
      '[class*="current-media" i] h1',
      'h1[class*="heading" i]',
      'h1[class*="title" i]',
      'h1'
    ]));

    const se = parseSeasonEpisode([
      h1,
      isGeneric(ogTitle) ? "" : ogTitle,
      isGeneric(document.title) ? "" : document.title,
      slugRaw
    ]);

    let episodeTitle = stripEpisodePrefix(h1);
    if (!episodeTitle || isGeneric(episodeTitle) || sameText(episodeTitle, series)) {
      episodeTitle = se.episodeTitle || "";
    }
    if (!episodeTitle && slug && !sameText(slug, series)) episodeTitle = titleCase(slug);

    const seasonNumber = se.season;
    const episodeNumber = se.episode;
    const episodeLabel = episodeNumber
      ? `${seasonNumber ? `S${seasonNumber} ` : ""}E${episodeNumber}`
      : "";

    const ready = !!series && !isGeneric(series);
    const query = buildQuery(series, episodeNumber, episodeTitle, slug);

    return {
      url: location.href,
      episodeId,
      slug,
      title: cleanText([series, episodeTitle].filter(Boolean).join(" - ")) || slug,
      series,
      episodeTitle,
      seasonNumber,
      episodeNumber,
      episodeLabel,
      query,
      ready
    };
  }

  // The series name lives in the /series/ link near the player (and as a bold
  // heading). Skip header/nav links and any generic text.
  function pickSeriesName() {
    // Note: the series link sits inside a media-"header" block, so only the
    // real top-level site navigation may be excluded — not class*=header.
    const anchors = Array.from(document.querySelectorAll('a[href*="/series/"]'));
    for (const anchor of anchors) {
      if (anchor.closest('nav, [role="navigation"]')) continue;
      const text = cleanText(anchor.textContent);
      if (text && text.length >= 2 && !isGeneric(text)) return text;
    }
    const heading = cleanText(firstText([
      '[data-t="series-title"]',
      'h4[class*="is-bold" i][class*="is-l" i]',
      'a[href*="/series/"] h4'
    ]));
    return heading && !isGeneric(heading) ? heading : "";
  }

  // Pulls season/episode numbers and the episode title out of strings like
  // "Season 1 | E1 - To You in 2016", "S1E1", "Episode 1: ...", "第1话 …".
  function parseSeasonEpisode(sources) {
    const text = sources.filter(Boolean).join("  •  ").replace(/ /g, " ");
    const season = (text.match(/\bS(?:eason)?\s*0*(\d{1,2})\b/i) || [])[1] || "";
    const episode =
      (text.match(/\bE(?:p(?:isode)?)?\.?\s*0*(\d{1,4})\b/i) || [])[1] ||
      (text.match(/第\s*0*(\d{1,4})\s*[话話集]/) || [])[1] || "";
    let episodeTitle = "";
    const titled =
      text.match(/\bE(?:pisode)?\.?\s*\d{1,4}\s*[-–—:]\s*([^•|]+)/i) ||
      text.match(/第\s*\d{1,4}\s*[话話集]\s*[-–—:]?\s*([^•|]+)/);
    if (titled) episodeTitle = cleanText(titled[1]);
    return { season, episode, episodeTitle };
  }

  function stripEpisodePrefix(text) {
    return cleanText(String(text || "")
      .replace(/^\s*(?:S\d+\s*)?E(?:pisode)?\.?\s*\d+\s*[-–—:|]\s*/i, "")
      .replace(/^\s*第\s*\d+\s*[话話集]\s*[-–—:|]?\s*/, ""));
  }

  function buildQuery(series, episodeNumber, episodeTitle, slug) {
    const base = series || episodeTitle || titleCase(slug) || "";
    return cleanupSearchQuery(base);
  }

  function canonicalSlug() {
    const href = document.querySelector('link[rel="canonical"]')?.href || "";
    const match = href.match(/\/watch\/[^/]+\/([^/?#]+)/i);
    return match?.[1] || "";
  }

  function isGeneric(value) {
    const n = normalizeText(value);
    if (!n) return true;
    if (GENERIC_EXACT.has(n)) return true;
    return GENERIC_TITLE_HINTS.some((hint) => n.includes(normalizeText(hint)));
  }

  // ---------------------------------------------------------------------------
  // Subtitle search / matching
  // ---------------------------------------------------------------------------
  async function tryLoadCachedOrAutoSearch(key) {
    const cache = await getCache();
    const cached = cache[key];
    if (cached?.sub?.id) {
      setStatus("loading", "正在加载上次选择的字幕");
      try {
        await loadSubtitle(cached.sub, { fromCache: true });
        if (Number.isFinite(cached.offsetMs)) setOffset(cached.offsetMs, false);
        return;
      } catch (error) {
        setStatus("warn", `缓存字幕加载失败：${error.message}`);
      }
    }
    if (state.settings?.autoLoadBestMatch) autoSearch();
  }

  async function autoSearch() {
    const metadata = effectiveMetadata();
    if (!metadata.series && !metadata.slug) {
      setStatus("warn", "无法从页面提取关键词，请手动搜索");
      return;
    }

    setStatus("loading", "正在自动搜索字幕");
    // 1) Cheap first pass with what Crunchyroll gives us (English/romaji/slug).
    let variants = currentTitleVariants(metadata);
    let candidates = await searchMany(unique([metadata.series, metadata.slug]), metadata, variants);

    // 2) ASSRT is indexed by Japanese/Chinese titles, so if the English pass is
    //    weak, resolve the real titles via AI and search those.
    if (!isConfident(candidates[0])) {
      setStatus("loading", "正在用 AI 识别原片名…");
      const resolved = await resolveTitles(metadata);
      variants = currentTitleVariants(metadata);
      const extra = await searchMany(
        unique([resolved.ja, resolved.zh_hans, resolved.zh_hant, resolved.romaji]),
        metadata, variants
      );
      candidates = rankCandidates(dedupById([...candidates, ...extra]), metadata, variants);
    }

    state.candidates = candidates;
    renderResults();
    const best = candidates[0];
    if (isConfident(best)) {
      try {
        await loadSubtitle(best);
      } catch (error) {
        setStatus("warn", toDownloadErrorMessage(error));
        setResultsOpen(true);
      }
      return;
    }
    if (candidates.length) {
      setStatus("warn", "找到候选字幕，请选择或用 AI 匹配");
      setResultsOpen(true);
    } else {
      setStatus("warn", "未匹配到字幕，请手动搜索");
    }
  }

  async function manualSearch() {
    const query = (state.el.search.value || "").trim();
    if (query.length < 2) {
      setStatus("warn", "关键词至少 2 个字符");
      return;
    }
    setStatus("loading", "正在搜索字幕");
    setResultsOpen(true);
    try {
      const meta = effectiveMetadata();
      let variants = currentTitleVariants(meta);
      let queries = buildSearchQueries(query, meta, variants);
      let candidates = await searchMany(queries, meta, variants, { cnt: 15, stopOnConfident: true });

      if (!isConfident(candidates[0])) {
        const resolved = await resolveTitles(meta);
        variants = currentTitleVariants(meta);
        const extraQueries = buildSearchQueries("", meta, [
          ...variants,
          resolved.ja,
          resolved.zh_hans,
          resolved.zh_hant,
          resolved.romaji
        ]).filter((item) => !queries.includes(item));
        const extra = await searchMany(extraQueries, meta, variants, { cnt: 15, stopOnConfident: true });
        candidates = rankCandidates(
          dedupById([...candidates, ...extra]),
          meta,
          variants
        );
      }

      state.candidates = candidates;
      renderResults();
      setStatus(state.candidates.length ? "ok" : "warn",
        state.candidates.length ? `找到 ${state.candidates.length} 个候选字幕` : "没有搜索结果");
    } catch (error) {
      setStatus("warn", `搜索失败：${error.message}`);
    }
  }

  // Run subtitle queries in configured source order. By default this tries
  // OpenSubtitles first and only falls back to ASSRT when no confident match is
  // found.
  async function searchMany(queries, metadata, variants, options = {}) {
    const valid = unique(queries.map(cleanupSearchQuery)).filter((q) => q && q.length >= 2);
    const sources = subtitleSourceOrder();
    let merged = [];

    for (const source of sources) {
      let sourceMerged = [];
      for (const query of valid) {
        try {
          const result = await send("subtitle:search", {
            source,
            query,
            cnt: options.cnt || 12,
            metadata,
            noMuxer: false
          });
          if (result.subs?.length) {
            sourceMerged = dedupById([...sourceMerged, ...result.subs]);
            merged = dedupById([...merged, ...result.subs]);
          }
          const sourceRanked = rankCandidates(sourceMerged, metadata, variants);
          if (isConfident(sourceRanked[0])) return rankCandidates(merged, metadata, variants);
        } catch (error) {
          setStatus("warn", `${sourceLabel(source)} 搜索失败：${error.message}`);
        }
      }
    }
    return rankCandidates(merged, metadata, variants);
  }

  function subtitleSourceOrder() {
    const settings = state.settings || {};
    const configured = String(settings.subtitleSourcePriority || "opensubtitles,assrt")
      .split(/[,\s>]+/)
      .map(normalizeSourceName)
      .filter(Boolean);
    return unique([...configured, "opensubtitles", "assrt"]).filter((source) => {
      if (source === "opensubtitles") return settings.opensubtitlesEnabled !== false;
      if (source === "assrt") return settings.assrtEnabled !== false;
      return false;
    });
  }

  function normalizeSourceName(value) {
    const source = String(value || "").trim().toLowerCase();
    if (["open", "opensubtitle", "opensubtitles", "os"].includes(source)) return "opensubtitles";
    if (["assrt", "shooter", "射手", "射手网"].includes(source)) return "assrt";
    return "";
  }

  function sourceLabel(source) {
    return source === "opensubtitles" ? "OpenSubtitles" : "ASSRT";
  }

  function buildSearchQueries(seed, metadata, variants = []) {
    return unique([
      seed,
      stripSearchEpisodeTokens(seed),
      metadata.series,
      metadata.slug,
      titleCase(metadata.slug),
      ...variants
    ]).map(cleanupSearchQuery).filter((q) => q.length >= 2);
  }

  function stripSearchEpisodeTokens(value) {
    return cleanupSearchQuery(String(value || "")
      .replace(/\bS\s*\d+\s*E\s*\d+\b/gi, " ")
      .replace(/\bE(?:p(?:isode)?)?\.?\s*\d+\b/gi, " ")
      .replace(/第\s*\d+\s*[话話集]/g, " "));
  }

  async function resolveTitles(metadata) {
    if (state.titleVariants && state.titleVariantsFor === metadata.series) {
      return state.titleVariants;
    }
    try {
      const resolved = await send("ai:titles", {
        series: metadata.series,
        episodeTitle: metadata.episodeTitle
      });
      state.titleVariants = resolved || {};
      state.titleVariantsFor = metadata.series;
      return state.titleVariants;
    } catch {
      return {};
    }
  }

  function currentTitleVariants(metadata) {
    const resolved = state.titleVariantsFor === metadata.series ? state.titleVariants || {} : {};
    return unique([
      metadata.series, metadata.episodeTitle,
      resolved.ja, resolved.zh_hans, resolved.zh_hant, resolved.romaji
    ]);
  }

  function isConfident(best) {
    return !!best && best._titleHit && best._score >= 48;
  }

  function dedupById(list) {
    const seen = new Set();
    const out = [];
    for (const sub of list) {
      const id = `${sub.source || "assrt"}:${sub.id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(sub);
    }
    return out;
  }

  async function runAiMatch() {
    if (!state.candidates.length) await manualSearch();
    if (!state.candidates.length) {
      setStatus("warn", "没有候选字幕可供 AI 匹配");
      return;
    }
    setStatus("loading", "正在请求 AI 匹配");
    try {
      const result = await send("ai:match", {
        metadata: effectiveMetadata(),
        candidates: state.candidates.slice(0, 12)
      });
      if (!result.sub || result.confidence < 0.35) {
        setStatus("warn", result.reason ? `AI 未确认匹配：${result.reason}` : "AI 未确认匹配");
        return;
      }
      setStatus("ok", `AI 选择字幕，置信度 ${Math.round(result.confidence * 100)}%`);
      try {
        await loadSubtitle(result.sub);
      } catch (error) {
        setStatus("warn", toDownloadErrorMessage(error));
        setResultsOpen(true);
      }
    } catch (error) {
      setStatus("warn", `AI 匹配失败：${error.message}`);
    }
  }

  async function loadSubtitle(sub, options = {}) {
    state.selectedSub = sub;
    setStatus("loading", "正在下载字幕");
    const meta = effectiveMetadata();
    const payload = await send("subtitle:download", { id: sub.id, sub, episode: meta.episodeNumber });
    const cues = parseSubtitle(payload.text, payload.fileName);
    if (!cues.length) throw new Error("字幕文件中没有可解析的时间轴");
    state.cues = cues;
    state.activeIndex = -1;
    setStatus("ok", `已加载 ${payload.fileName || payload.title || "字幕"}（${cues.length} 条）`);
    renderResults();
    if (!options.fromCache) {
      await saveCache({
        sub: {
          id: sub.id,
          source: sub.source || "assrt",
          sourceId: sub.sourceId,
          fileId: sub.fileId,
          native_name: sub.native_name,
          videoname: sub.videoname,
          subtype: sub.subtype,
          lang: sub.lang,
          filename: sub.filename,
          title: sub.title,
          release_site: sub.release_site,
          filelist: sub.filelist
        },
        offsetMs: state.offsetMs,
        savedAt: Date.now()
      });
    }
  }

  function clearSubtitle() {
    state.cues = [];
    state.activeIndex = -1;
    state.selectedSub = null;
    setSubtitleText("");
    setStatus("idle", "已清空外挂字幕");
    renderResults();
  }

  function toDownloadErrorMessage(error) {
    const message = error?.message || String(error);
    return /^字幕下载失败/.test(message) ? message : `字幕下载失败：${message}`;
  }

  function candidateTitle(sub) {
    const first = Array.isArray(sub.filelist) && sub.filelist.length
      ? (sub.filelist[0].f || sub.filelist[0].filename || "")
      : "";
    return sub.native_name || sub.title || sub.videoname || sub.filename || first || `字幕 ${sub.id}`;
  }

  function rankCandidates(candidates, metadata, variants = []) {
    return candidates
      .map((sub) => ({ ...sub, ...scoreCandidate(sub, metadata, variants) }))
      .sort((a, b) => b._score - a._score || (b.vote_score || 0) - (a.vote_score || 0));
  }

  // Score a candidate by how well its name overlaps with ANY known title
  // variant (English, Japanese, Chinese). `_titleHit` gates auto-loading so a
  // keyword-stuffed "合集" sub with zero real overlap is never auto-selected.
  function scoreCandidate(sub, metadata, variants = []) {
    const haystack = normalizeText([sub.native_name, sub.videoname, sub.title, sub.filename]
      .filter(Boolean).join(" "));
    const titles = unique([...variants, metadata.series, metadata.episodeTitle, metadata.query])
      .map(normalizeText)
      .filter((t) => t.length >= 2);

    let bestOverlap = 0;
    for (const title of titles) {
      bestOverlap = Math.max(bestOverlap, tokenOverlapScore(haystack, title));
    }
    let score = bestOverlap * 70;

    let episodeHit = false;
    if (metadata.episodeNumber) {
      const n = escapeRegExp(String(metadata.episodeNumber).replace(/^0+/, "") || "0");
      const patterns = [
        new RegExp(`\\be0*${n}\\b`, "i"),
        new RegExp(`\\bep(?:isode)?\\s*0*${n}\\b`, "i"),
        new RegExp(`第\\s*0*${n}\\s*[话話集]`, "i")
      ];
      episodeHit = patterns.some((p) => p.test(haystack));
      if (episodeHit) score += 14;
    }
    if (/srt|ass|ssa|vtt/i.test(sub.subtype || "")) score += 8;
    if (CHINESE_HINT.test(sub.lang?.desc || "")) score += 10;
    if (CHINESE_HINT.test(haystack)) score += 6;
    score += Math.min(Number(sub.vote_score) || 0, 50) / 10;

    return { _score: score, _titleHit: bestOverlap >= 0.5, _episodeHit: episodeHit };
  }

  // ---------------------------------------------------------------------------
  // Rendering loop
  // ---------------------------------------------------------------------------
  function renderLoop() {
    if (state.host) {
      updateGeometry();
      disableNativeCaptions();
      renderActiveCue();
    }
    requestAnimationFrame(renderLoop);
  }

  function renderActiveCue() {
    const video = state.video;
    if (!video || !state.cues.length) return;
    const now = video.currentTime * 1000 + state.offsetMs;
    let index = state.activeIndex;
    if (index < 0 || !isCueActive(state.cues[index], now)) {
      index = binarySearchCue(state.cues, now);
      state.activeIndex = index;
    }
    setSubtitleText(index >= 0 ? state.cues[index].text : "");
  }

  function binarySearchCue(cues, ms) {
    let lo = 0;
    let hi = cues.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const cue = cues[mid];
      if (ms < cue.start) hi = mid - 1;
      else if (ms > cue.end) lo = mid + 1;
      else return mid;
    }
    return -1;
  }

  function isCueActive(cue, ms) {
    return cue && ms >= cue.start && ms <= cue.end;
  }

  function setSubtitleText(text) {
    const node = state.el.subtitleText;
    if (!node) return;
    if (node.dataset.raw === text) return;
    node.dataset.raw = text;
    node.textContent = "";
    if (!text) return;
    text.split("\n").forEach((line, idx) => {
      if (idx) node.appendChild(document.createElement("br"));
      const span = document.createElement("span");
      span.className = "line";
      span.textContent = line;
      node.appendChild(span);
    });
  }

  function updateGeometry() {
    ensureHostAttachment();
    const layer = state.el.layer;
    if (!layer) return;
    const rect = state.video?.getBoundingClientRect();
    const visible = visibleRect(rect);
    if (!visible || visible.width < 40 || visible.height < 40) {
      layer.style.display = "none";
      return;
    }
    layer.style.display = "flex";
    layer.style.left = `${visible.left}px`;
    layer.style.top = `${visible.top}px`;
    layer.style.width = `${visible.width}px`;
    layer.style.height = `${visible.height}px`;

    // Size text and outline relative to the actual video height so it looks
    // consistent windowed and fullscreen.
    const h = Math.min(rect.height, window.innerHeight);
    const size = clamp(Math.round(h * SUB_SIZE_RATIO * state.style.fontScale), 12, 96);
    const stroke = (state.style.strokeWidth * size) / 32;
    const root = state.shadow.host;
    root.style.setProperty("--sub-size", `${size}px`);
    root.style.setProperty("--sub-stroke", `${stroke.toFixed(2)}px`);
  }

  function installGeometryListeners() {
    if (state.geometryListenersInstalled) return;
    state.geometryListenersInstalled = true;
    const update = () => updateGeometry();
    window.addEventListener("scroll", update, { passive: true, capture: true });
    document.addEventListener("scroll", update, { passive: true, capture: true });
    window.addEventListener("resize", update, { passive: true });
    document.addEventListener("fullscreenchange", update, { passive: true });
    window.visualViewport?.addEventListener?.("scroll", update, { passive: true });
    window.visualViewport?.addEventListener?.("resize", update, { passive: true });
    setInterval(update, 250);
  }

  function visibleRect(rect) {
    if (!rect) return null;
    const left = clamp(rect.left, 0, window.innerWidth);
    const top = clamp(rect.top, 0, window.innerHeight);
    const right = clamp(rect.right, 0, window.innerWidth);
    const bottom = clamp(rect.bottom, 0, window.innerHeight);
    const width = right - left;
    const height = bottom - top;
    if (width <= 0 || height <= 0) return null;
    return { left, top, width, height };
  }

  function ensureHostAttachment() {
    if (!state.host) return;
    const fs = document.fullscreenElement;
    const target = fs && state.video && fs.contains(state.video) ? fs : document.documentElement;
    if (state.host.parentNode !== target) target.appendChild(state.host);
  }

  // ---------------------------------------------------------------------------
  // Native caption suppression
  // ---------------------------------------------------------------------------
  function installNativeCaptionHider() {
    if (document.getElementById(PAGE_HIDE_STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = PAGE_HIDE_STYLE_ID;
    style.textContent = `
      video::cue { color: transparent !important; background: transparent !important; opacity: 0 !important; }
      [class*="erc-subtitle" i],
      [class*="subtitle-overlay" i],
      [class*="caption-overlay" i],
      [class*="caption-window" i],
      .libassjs-canvas-parent { opacity: 0 !important; visibility: hidden !important; pointer-events: none !important; }
    `;
    document.documentElement.appendChild(style);
  }

  function disableNativeCaptions() {
    if (!state.video || !state.settings?.autoDisableNativeCaptions) return;
    try {
      for (const track of Array.from(state.video.textTracks || [])) {
        if (track.mode !== "disabled") track.mode = "disabled";
      }
      for (const el of Array.from(document.querySelectorAll("track[kind='subtitles'], track[kind='captions']"))) {
        if (el.track) el.track.mode = "disabled";
      }
    } catch {
      // Player-managed text tracks can be transient during navigation.
    }
  }

  // ---------------------------------------------------------------------------
  // UI
  // ---------------------------------------------------------------------------
  function createUi() {
    if (state.host) return;

    const host = document.createElement("cr-external-subtitles");
    host.style.position = "fixed";
    host.style.inset = "0";
    host.style.pointerEvents = "none";
    host.style.zIndex = "2147483647";
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>${STYLE_CSS}</style>
      <style id="cr-sub-fonts"></style>
      <div class="subtitle-layer" part="subtitle-layer">
        <div class="subtitle-text" part="subtitle-text"></div>
      </div>

      <div class="dock" data-open="false">
        <button class="handle" title="CR 外挂字幕">字<span class="dot"></span></button>
        <div class="bar">
          <span class="brand">字幕</span>
          <input class="search" placeholder="搜索字幕关键词…" />
          <button class="btn primary act-search">搜索</button>
          <button class="btn act-ai">AI</button>
          <span class="offset">
            <button class="btn icon act-minus" title="字幕提前">−</button>
            <span class=" off-val">0.0s</span>
            <button class="btn icon act-plus" title="字幕延后">＋</button>
          </span>
          <button class="btn act-results">候选 ▾</button>
          <button class="btn act-style">样式</button>
          <button class="btn act-cc" title="关闭/恢复内置字幕">关内置</button>
          <button class="btn icon act-collapse" title="收起">×</button>
        </div>
      </div>

      <div class="pop results-pop" hidden>
        <div class="pop-head"><span>候选字幕</span><button class="btn icon act-results-close">×</button></div>
        <div class="status-line"></div>
        <div class="results"></div>
      </div>

      <div class="pop style-pop" hidden>
        <div class="pop-head"><span>字幕样式</span><button class="btn icon act-style-close">×</button></div>
        <div class="style-grid">
          <label>字号 <output class="o-size"></output></label>
          <input type="range" min="0.5" max="2.4" step="0.05" data-style="fontScale" />
          <label>颜色</label>
          <input type="color" data-style="color" />
          <label>描边 <output class="o-stroke"></output></label>
          <input type="range" min="0" max="6" step="0.5" data-style="strokeWidth" />
          <label>描边颜色</label>
          <input type="color" data-style="strokeColor" />
          <label>背景 <output class="o-bg"></output></label>
          <input type="range" min="0" max="1" step="0.05" data-style="bgOpacity" />
          <label>位置（底部）<output class="o-bottom"></output></label>
          <input type="range" min="0" max="45" step="1" data-style="bottomPct" />
          <label>粗细 <output class="o-weight"></output></label>
          <input type="range" min="400" max="900" step="100" data-style="fontWeight" />
          <label>字体</label>
          <select data-style="fontFamily" class="font-select"></select>
          <label>导入字体</label>
          <div class="font-import">
            <button class="btn act-import-font">选择字体文件…</button>
            <input type="file" class="font-file" accept=".ttf,.otf,.woff,.woff2,font/*" hidden />
          </div>
        </div>
        <div class="font-list"></div>
        <div class="style-actions">
          <button class="btn act-style-reset">恢复默认样式</button>
        </div>
      </div>
    `;
    document.documentElement.appendChild(host);

    state.host = host;
    state.shadow = shadow;
    state.el = {
      fontsStyle: shadow.getElementById("cr-sub-fonts"),
      layer: shadow.querySelector(".subtitle-layer"),
      subtitleText: shadow.querySelector(".subtitle-text"),
      dock: shadow.querySelector(".dock"),
      handle: shadow.querySelector(".handle"),
      dot: shadow.querySelector(".handle .dot"),
      bar: shadow.querySelector(".bar"),
      search: shadow.querySelector(".search"),
      offVal: shadow.querySelector(".off-val"),
      resultsPop: shadow.querySelector(".results-pop"),
      results: shadow.querySelector(".results"),
      statusLine: shadow.querySelector(".status-line"),
      stylePop: shadow.querySelector(".style-pop"),
      fontSelect: shadow.querySelector(".font-select"),
      fontFile: shadow.querySelector(".font-file"),
      fontList: shadow.querySelector(".font-list")
    };

    // Keep our own interactions from reaching the Crunchyroll player WITHOUT
    // swallowing them before they reach our buttons. Listening in the BUBBLE
    // phase on our containers means our controls handle the event first, then we
    // stop it from bubbling on to the player's document-level shortcuts.
    // (A capture-phase listener on the host would cancel real composed clicks
    // before they ever reach the buttons — which made the UI un-clickable.)
    const isolate = (e) => e.stopPropagation();
    for (const sel of [".dock", ".style-pop", ".results-pop"]) {
      const node = shadow.querySelector(sel);
      for (const type of ["click", "dblclick", "mousedown", "mouseup", "pointerdown",
        "pointerup", "keydown", "keyup", "keypress", "wheel"]) {
        node.addEventListener(type, isolate);
      }
    }

    applyDockPosition();
    installDockDrag();

    on(".handle", "click", (event) => {
      if (state.dragSuppressClick) {
        event.preventDefault();
        state.dragSuppressClick = false;
        return;
      }
      setOpen(true);
    });
    on(".act-collapse", "click", () => setOpen(false));
    on(".act-search", "click", manualSearch);
    on(".act-ai", "click", runAiMatch);
    on(".act-results", "click", () => setResultsOpen(!state.resultsOpen));
    on(".act-results-close", "click", () => setResultsOpen(false));
    on(".act-style", "click", () => setStyleOpen(!state.styleOpen));
    on(".act-style-close", "click", () => setStyleOpen(false));
    on(".act-cc", "click", toggleNativeCaptions);
    on(".act-minus", "click", () => setOffset(state.offsetMs - 500));
    on(".act-plus", "click", () => setOffset(state.offsetMs + 500));
    on(".act-style-reset", "click", resetStyle);
    on(".act-import-font", "click", () => state.el.fontFile.click());

    state.el.search.addEventListener("keydown", (e) => {
      if (e.key === "Enter") manualSearch();
    });
    state.el.fontFile.addEventListener("change", onFontFileChosen);

    for (const input of shadow.querySelectorAll("[data-style]")) {
      input.addEventListener("input", () => onStyleInput(input));
      input.addEventListener("change", () => onStyleInput(input));
    }

    state.el.cc = shadow.querySelector(".act-cc");
    updateCcLabel();
    syncStyleControls();
    setDockVisible(false);
  }

  function updateCcLabel() {
    if (!state.el.cc) return;
    const off = state.settings?.autoDisableNativeCaptions;
    state.el.cc.textContent = off ? "关内置" : "开内置";
    state.el.cc.title = off ? "已关闭内置字幕，点击恢复" : "已显示内置字幕，点击关闭";
  }

  function on(selector, type, handler) {
    state.shadow.querySelector(selector).addEventListener(type, handler);
  }

  function setDockVisible(visible) {
    if (!state.host) return;
    state.el.dock.style.display = visible ? "" : "none";
    if (!visible) {
      setResultsOpen(false);
      setStyleOpen(false);
    }
  }

  function installDockDrag() {
    const handle = state.el.handle;
    handle.addEventListener("pointerdown", onDockPointerDown);
    handle.addEventListener("pointermove", onDockPointerMove);
    handle.addEventListener("pointerup", onDockPointerUp);
    handle.addEventListener("pointercancel", onDockPointerUp);
    window.addEventListener("resize", () => {
      if (!state.host) return;
      state.dockPosition = normalizedDockPosition(state.dockPosition);
      applyDockPosition();
      saveDockPosition();
    }, { passive: true });
  }

  function onDockPointerDown(event) {
    if (event.button !== 0) return;
    const rect = state.el.dock.getBoundingClientRect();
    state.dockDrag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTop: rect.top,
      startRight: window.innerWidth - rect.right,
      moved: false
    };
    state.el.handle.setPointerCapture?.(event.pointerId);
  }

  function onDockPointerMove(event) {
    const drag = state.dockDrag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (Math.abs(dx) + Math.abs(dy) > 4) {
      drag.moved = true;
      state.dragSuppressClick = true;
    }
    const next = normalizedDockPosition({
      top: drag.startTop + dy,
      right: drag.startRight - dx
    });
    state.dockPosition = next;
    applyDockPosition();
    event.preventDefault();
  }

  function onDockPointerUp(event) {
    const drag = state.dockDrag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    state.el.handle.releasePointerCapture?.(event.pointerId);
    state.dockDrag = null;
    if (drag.moved) {
      saveDockPosition();
      setTimeout(() => { state.dragSuppressClick = false; }, 0);
    }
  }

  function applyDockPosition() {
    if (!state.el.dock) return;
    const pos = normalizedDockPosition(state.dockPosition);
    state.dockPosition = pos;
    state.el.dock.style.top = `${pos.top}px`;
    state.el.dock.style.right = `${pos.right}px`;
    state.el.dock.style.left = "auto";
    updatePanelPosition(pos);
  }

  function updatePanelPosition(pos) {
    const top = clamp(pos.top + 50, 8, Math.max(8, window.innerHeight - 160));
    const right = clamp(pos.right + 2, 8, Math.max(8, window.innerWidth - 80));
    for (const pop of [state.el.resultsPop, state.el.stylePop]) {
      if (!pop) continue;
      pop.style.top = `${top}px`;
      pop.style.right = `${right}px`;
      pop.style.left = "auto";
    }
  }

  function normalizedDockPosition(pos) {
    const raw = pos && typeof pos === "object" ? pos : {};
    return {
      top: clamp(Number(raw.top) || 12, 4, Math.max(4, window.innerHeight - 42)),
      right: clamp(Number(raw.right) || 12, 4, Math.max(4, window.innerWidth - 42))
    };
  }

  const saveDockPosition = debounce(() => {
    if (state.dockPosition) chrome.storage.local.set({ [DOCK_KEY]: state.dockPosition });
  }, 150);

  function setOpen(open) {
    state.open = open;
    state.el.dock.dataset.open = String(open);
    if (!open) {
      setResultsOpen(false);
      setStyleOpen(false);
    }
  }

  function setResultsOpen(open) {
    if (!state.host) return;
    state.resultsOpen = open;
    state.el.resultsPop.hidden = !open;
    if (open) setStyleOpen(false);
  }

  function setStyleOpen(open) {
    if (!state.host) return;
    state.styleOpen = open;
    state.el.stylePop.hidden = !open;
    if (open) setResultsOpen(false);
  }

  function toggleNativeCaptions() {
    state.settings.autoDisableNativeCaptions = !state.settings.autoDisableNativeCaptions;
    send("settings:update", { autoDisableNativeCaptions: state.settings.autoDisableNativeCaptions });
    if (state.settings.autoDisableNativeCaptions) {
      installNativeCaptionHider();
      disableNativeCaptions();
      setStatus("ok", "已关闭页面内置字幕");
    } else {
      const hider = document.getElementById(PAGE_HIDE_STYLE_ID);
      if (hider) hider.remove();
      setStatus("idle", "已恢复页面内置字幕（刷新后完全生效）");
    }
    updateCcLabel();
  }

  function renderResults() {
    const box = state.el.results;
    if (!box) return;
    box.textContent = "";
    if (!state.candidates.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "暂无候选字幕";
      box.appendChild(empty);
      return;
    }
    for (const sub of state.candidates) {
      const item = document.createElement("div");
      item.className = "result";
      if (state.selectedSub && String(state.selectedSub.id) === String(sub.id)) {
        item.classList.add("active");
      }
      const main = document.createElement("div");
      main.className = "result-main";
      const title = document.createElement("div");
      title.className = "result-title";
      title.textContent = candidateTitle(sub);
      const meta = document.createElement("div");
      meta.className = "result-meta";
      meta.textContent = [
        sourceLabel(sub.source || "assrt"),
        `#${sub.id}`,
        sub.subtype,
        sub.lang?.desc,
        sub.release_site,
        sub._score ? `匹配 ${Math.round(sub._score)}` : ""
      ].filter(Boolean).join(" · ");
      main.append(title, meta);
      const btn = document.createElement("button");
      btn.className = "btn primary";
      btn.textContent = "使用";
      btn.addEventListener("click", () => loadSubtitle(sub).catch((e) => setStatus("warn", toDownloadErrorMessage(e))));
      item.append(main, btn);
      box.appendChild(item);
    }
  }

  // ---------------------------------------------------------------------------
  // Styling & fonts
  // ---------------------------------------------------------------------------
  function applyStyle() {
    const s = state.style;
    const root = state.shadow.host;
    root.style.setProperty("--sub-color", s.color);
    root.style.setProperty("--sub-stroke-color", s.strokeColor);
    root.style.setProperty("--sub-bg", `rgba(0,0,0,${clamp(s.bgOpacity, 0, 1)})`);
    root.style.setProperty("--sub-bottom", `${clamp(s.bottomPct, 0, 45)}%`);
    root.style.setProperty("--sub-weight", String(s.fontWeight));
    root.style.setProperty("--sub-line", String(s.lineHeight));
    root.style.setProperty("--sub-shadow", s.shadow ? "0 2px 6px rgba(0,0,0,.85)" : "none");
    root.style.setProperty("--sub-font", resolveFontStack(s.fontFamily));
    updateGeometry();
  }

  function resolveFontStack(key) {
    if (!key) return FONT_STACKS[""];
    if (FONT_STACKS[key]) return FONT_STACKS[key];
    const font = state.fonts.find((f) => f.name === key);
    if (font) return `"${cssFontName(font.name)}", ${FONT_STACKS[""]}`;
    return FONT_STACKS[""];
  }

  function cssFontName(name) {
    return `crfont-${String(name).replace(/[^a-z0-9_-]+/gi, "-")}`;
  }

  function injectFonts() {
    const css = state.fonts.map((font) => {
      const family = cssFontName(font.name);
      return `@font-face{font-family:"${family}";src:url(${font.dataUrl}) format("${font.format || "woff2"}");font-display:swap;}`;
    }).join("\n");
    state.el.fontsStyle.textContent = css;
  }

  function refreshFontSelect() {
    const select = state.el.fontSelect;
    select.textContent = "";
    const groups = [
      ...FONT_PRESETS,
      ...state.fonts.map((f) => ({ key: f.name, label: `导入：${f.name}` }))
    ];
    for (const opt of groups) {
      const option = document.createElement("option");
      option.value = opt.key;
      option.textContent = opt.label;
      select.appendChild(option);
    }
    select.value = state.style.fontFamily || "";
    renderFontList();
  }

  function renderFontList() {
    const box = state.el.fontList;
    box.textContent = "";
    if (!state.fonts.length) return;
    for (const font of state.fonts) {
      const row = document.createElement("div");
      row.className = "font-row";
      const name = document.createElement("span");
      name.textContent = font.name;
      const del = document.createElement("button");
      del.className = "btn icon";
      del.textContent = "×";
      del.title = "删除字体";
      del.addEventListener("click", () => removeFont(font.name));
      row.append(name, del);
      box.appendChild(row);
    }
  }

  function syncStyleControls() {
    const s = state.style;
    for (const input of state.shadow.querySelectorAll("[data-style]")) {
      const key = input.dataset.style;
      if (input.type === "color" || input.tagName === "SELECT") input.value = s[key];
      else input.value = s[key];
    }
    setOutput(".o-size", `${Math.round(s.fontScale * 100)}%`);
    setOutput(".o-stroke", `${s.strokeWidth}px`);
    setOutput(".o-bg", `${Math.round(s.bgOpacity * 100)}%`);
    setOutput(".o-bottom", `${s.bottomPct}%`);
    setOutput(".o-weight", String(s.fontWeight));
  }

  function setOutput(selector, text) {
    const el = state.shadow.querySelector(selector);
    if (el) el.textContent = text;
  }

  function onStyleInput(input) {
    const key = input.dataset.style;
    let value = input.value;
    if (input.type === "range") value = Number(value);
    state.style[key] = value;
    applyStyle();
    syncStyleControls();
    saveStyle();
  }

  function resetStyle() {
    state.style = { ...DEFAULT_STYLE };
    applyStyle();
    refreshFontSelect();
    syncStyleControls();
    saveStyle();
    setStatus("idle", "已恢复默认字幕样式");
  }

  const saveStyle = debounce(() => {
    chrome.storage.local.set({ [STYLE_KEY]: state.style });
  }, 250);

  async function onFontFileChosen(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > 12 * 1024 * 1024) {
      setStatus("warn", "字体文件过大（限制 12MB）");
      return;
    }
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const name = file.name.replace(/\.[^.]+$/, "");
      const format = fontFormat(file.name);
      state.fonts = state.fonts.filter((f) => f.name !== name);
      state.fonts.push({ name, format, dataUrl });
      await chrome.storage.local.set({ [FONTS_KEY]: state.fonts });
      injectFonts();
      state.style.fontFamily = name;
      applyStyle();
      refreshFontSelect();
      syncStyleControls();
      saveStyle();
      setStatus("ok", `已导入字体：${name}`);
    } catch (error) {
      setStatus("warn", `导入字体失败：${error.message}`);
    }
  }

  async function removeFont(name) {
    state.fonts = state.fonts.filter((f) => f.name !== name);
    await chrome.storage.local.set({ [FONTS_KEY]: state.fonts });
    injectFonts();
    if (state.style.fontFamily === name) {
      state.style.fontFamily = "";
      saveStyle();
    }
    applyStyle();
    refreshFontSelect();
    syncStyleControls();
  }

  function fontFormat(fileName) {
    const ext = (fileName.split(".").pop() || "").toLowerCase();
    if (ext === "ttf") return "truetype";
    if (ext === "otf") return "opentype";
    if (ext === "woff") return "woff";
    return "woff2";
  }

  // ---------------------------------------------------------------------------
  // Subtitle parsing
  // ---------------------------------------------------------------------------
  function parseSubtitle(text, fileName) {
    const clean = String(text || "").replace(/\r/g, "");
    const lower = String(fileName || "").toLowerCase();
    if (lower.endsWith(".ass") || lower.endsWith(".ssa") || /^\s*\[Script Info\]/i.test(clean)) {
      return parseAss(clean);
    }
    if (lower.endsWith(".vtt") || /^\s*WEBVTT/i.test(clean)) return parseVtt(clean);
    return parseSrt(clean);
  }

  function parseSrt(text) {
    const blocks = text.split(/\n{2,}/);
    const cues = [];
    for (const block of blocks) {
      const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
      const timeIndex = lines.findIndex((l) => /-->/i.test(l));
      if (timeIndex < 0) continue;
      const [startRaw, endRaw] = lines[timeIndex].split(/-->/).map((p) => p.trim().split(/\s+/)[0]);
      const start = parseTime(startRaw);
      const end = parseTime(endRaw);
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      const cueText = cleanupSubtitleText(lines.slice(timeIndex + 1).join("\n"));
      if (cueText) cues.push({ start, end, text: cueText });
    }
    return sortCues(cues);
  }

  function parseVtt(text) {
    return parseSrt(text.replace(/^\s*WEBVTT[^\n]*\n+/i, ""));
  }

  function parseAss(text) {
    const lines = text.split("\n");
    let inEvents = false;
    let fields = [];
    const cues = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (/^\[Events\]/i.test(trimmed)) { inEvents = true; continue; }
      if (!inEvents) continue;
      if (/^\[/.test(trimmed)) break;
      if (/^Format:/i.test(trimmed)) {
        fields = trimmed.replace(/^Format:\s*/i, "").split(",").map((f) => f.trim().toLowerCase());
        continue;
      }
      if (!/^Dialogue:/i.test(trimmed) || !fields.length) continue;
      const parts = splitAssDialogue(trimmed.replace(/^Dialogue:\s*/i, ""), fields.length);
      const start = parseTime(parts[fields.indexOf("start")]);
      const end = parseTime(parts[fields.indexOf("end")]);
      const textIndex = fields.indexOf("text");
      const body = textIndex >= 0 ? parts.slice(textIndex).join(",") : parts[parts.length - 1];
      const cueText = cleanupSubtitleText(body
        .replace(/\{[^}]*\}/g, "")
        .replace(/\\[Nn]/g, "\n")
        .replace(/\\h/g, " "));
      if (Number.isFinite(start) && Number.isFinite(end) && cueText) {
        cues.push({ start, end, text: cueText });
      }
    }
    return sortCues(cues);
  }

  function splitAssDialogue(raw, fieldCount) {
    const parts = [];
    let rest = raw;
    for (let i = 0; i < fieldCount - 1; i += 1) {
      const index = rest.indexOf(",");
      if (index < 0) { parts.push(rest); rest = ""; }
      else { parts.push(rest.slice(0, index)); rest = rest.slice(index + 1); }
    }
    parts.push(rest);
    return parts;
  }

  function parseTime(value) {
    const match = String(value || "").trim().match(/(?:(\d+):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})/);
    if (!match) return NaN;
    const hours = Number(match[1] || 0);
    const minutes = Number(match[2] || 0);
    const seconds = Number(match[3] || 0);
    const millis = Number(match[4].padEnd(3, "0").slice(0, 3));
    return ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis;
  }

  function cleanupSubtitleText(value) {
    const textarea = document.createElement("textarea");
    textarea.innerHTML = String(value || "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/?[^>]+>/g, "")
      .replace(/\\N/g, "\n");
    return normalizeWhitespace(textarea.value, true);
  }

  function sortCues(cues) {
    return cues.filter((c) => c.end > c.start).sort((a, b) => a.start - b.start);
  }

  // ---------------------------------------------------------------------------
  // Offsets, cache, status
  // ---------------------------------------------------------------------------
  function setOffset(ms, persist = true) {
    state.offsetMs = Math.round(ms);
    state.activeIndex = -1;
    if (state.el.offVal) state.el.offVal.textContent = formatOffset(state.offsetMs);
    setStatus("idle", `字幕偏移 ${formatOffset(state.offsetMs)}`);
    if (persist && state.selectedSub) {
      saveCache({ sub: state.selectedSub, offsetMs: state.offsetMs, savedAt: Date.now() });
    }
  }

  function formatOffset(ms) {
    const sign = ms > 0 ? "+" : "";
    return `${sign}${(ms / 1000).toFixed(1)}s`;
  }

  async function getCache() {
    const data = await chrome.storage.local.get(CACHE_KEY);
    return data[CACHE_KEY] || {};
  }

  async function saveCache(entry) {
    const key = episodeKey();
    if (!key) return;
    const cache = await getCache();
    cache[key] = entry;
    const keys = Object.keys(cache);
    if (keys.length > 80) {
      keys.sort((a, b) => (cache[a].savedAt || 0) - (cache[b].savedAt || 0))
        .slice(0, keys.length - 80)
        .forEach((k) => delete cache[k]);
    }
    await chrome.storage.local.set({ [CACHE_KEY]: cache });
  }

  function episodeKey() {
    const url = state.remoteMeta?.watchUrl || (isLocalWatchPage() ? location.href : "");
    if (!url) return "";
    try {
      const parsed = new URL(url);
      return `${parsed.origin}${parsed.pathname}`;
    } catch {
      return url;
    }
  }

  function setStatus(kind, message) {
    const text = String(message || "");
    if (state.el.statusLine) state.el.statusLine.textContent = text;
    if (state.el.dot) {
      const color = { ok: "#34d399", loading: "#fbbf24", warn: "#f87171", idle: "#94a3b8" }[kind] || "#94a3b8";
      state.el.dot.style.background = color;
      state.el.handle.title = text || "CR 外挂字幕";
    }
  }

  // ---------------------------------------------------------------------------
  // Messaging & small utilities
  // ---------------------------------------------------------------------------
  function send(type, payload) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type, payload }, (response) => {
        const lastError = chrome.runtime.lastError;
        if (lastError) { reject(new Error(lastError.message)); return; }
        if (!response?.ok) { reject(new Error(response?.error || "Extension request failed")); return; }
        resolve(response.result);
      });
    });
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("文件读取失败"));
      reader.readAsDataURL(file);
    });
  }

  function debounce(fn, wait) {
    let timer = 0;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), wait);
    };
  }

  function tokenOverlapScore(a, b) {
    const aTokens = new Set(tokens(a));
    const bTokens = tokens(b);
    if (!aTokens.size || !bTokens.length) return 0;
    let hit = 0;
    for (const token of bTokens) if (aTokens.has(token)) hit += 1;
    return hit / Math.max(bTokens.length, 1);
  }

  function tokens(value) {
    return normalizeText(value).split(/\s+/).filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
  }

  function normalizeText(value) {
    return String(value || "")
      .toLowerCase()
      .normalize("NFKC")
      .replace(/['’]/g, "")
      .replace(/[^a-z0-9぀-ヿ㐀-鿿]+/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function normalizeWhitespace(value, keepNewlines = false) {
    const text = String(value || "").replace(/ /g, " ");
    if (keepNewlines) {
      return text.split("\n").map((l) => l.replace(/[ \t]+/g, " ").trim()).filter(Boolean).join("\n");
    }
    return text.replace(/\s+/g, " ").trim();
  }

  function cleanupSearchQuery(value) {
    return normalizeWhitespace(String(value || "")
      .replace(/[‘’]/g, "'")
      .replace(/\b(sub|dub|english|japanese|german|spanish|french|portuguese|dubbed|subbed)\b/gi, "")
      .replace(/\bS\s*\d+\s*E\s*\d+\b/gi, " ")
      .replace(/[()[\]{}"|]/g, " "));
  }

  function cleanText(value) {
    return normalizeWhitespace(value);
  }

  function textOf(node) {
    return node?.textContent?.trim() || "";
  }

  function firstText(selectors) {
    for (const selector of selectors) {
      const el = document.querySelector(selector);
      const text = el?.textContent?.trim();
      if (text) return text;
    }
    return "";
  }

  function sameText(a, b) {
    return !!a && !!b && normalizeText(a) === normalizeText(b);
  }

  function titleCase(value) {
    return String(value || "").replace(/\b\w/g, (c) => c.toUpperCase());
  }

  function unique(values) {
    return Array.from(new Set(values.map((v) => String(v || "").trim()).filter(Boolean)));
  }

  function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  // ---------------------------------------------------------------------------
  // Styles
  // ---------------------------------------------------------------------------
  const STYLE_CSS = `
    :host {
      color-scheme: dark;
      --sub-size: 30px;
      --sub-stroke: 2px;
      --sub-color: #ffffff;
      --sub-stroke-color: #000000;
      --sub-bg: rgba(0,0,0,0);
      --sub-bottom: 9%;
      --sub-weight: 700;
      --sub-line: 1.3;
      --sub-shadow: 0 2px 6px rgba(0,0,0,.85);
      --sub-font: "Microsoft YaHei", "PingFang SC", Arial, sans-serif;
      font-family: Arial, "Microsoft YaHei", sans-serif;
    }
    .subtitle-layer {
      position: fixed; left: 0; top: 0; width: 0; height: 0;
      pointer-events: none; z-index: 2147483646;
      display: flex; align-items: flex-end; justify-content: center;
      padding: 0 4% var(--sub-bottom); box-sizing: border-box;
    }
    .subtitle-text {
      max-width: 94%; text-align: center;
      font-family: var(--sub-font);
      font-size: var(--sub-size);
      font-weight: var(--sub-weight);
      line-height: var(--sub-line);
      color: var(--sub-color);
      -webkit-text-stroke: var(--sub-stroke) var(--sub-stroke-color);
      paint-order: stroke fill;
      text-shadow: var(--sub-shadow);
      white-space: pre-line; word-break: break-word;
    }
    .subtitle-text:empty { display: none; }
    .subtitle-text .line {
      background: var(--sub-bg);
      padding: 0 .25em; border-radius: 4px;
      box-decoration-break: clone; -webkit-box-decoration-break: clone;
    }

    .dock { position: fixed; top: 12px; right: 12px; pointer-events: auto; z-index: 2147483647; font-size: 12px; user-select: none; }
    .handle {
      width: 34px; height: 34px; border-radius: 10px; position: relative;
      border: 1px solid rgba(255,255,255,.14);
      background: rgba(17,19,24,.78); color: #e8ecf3;
      font-size: 14px; font-weight: 700; cursor: grab; opacity: .82;
      box-shadow: 0 6px 18px rgba(0,0,0,.32); backdrop-filter: blur(8px);
      transition: opacity .15s ease, transform .15s ease;
      touch-action: none;
    }
    .handle:active { cursor: grabbing; }
    .handle:hover { opacity: 1; transform: translateY(-1px); }
    .handle .dot {
      position: absolute; right: -3px; top: -3px; width: 9px; height: 9px;
      border-radius: 50%; background: #94a3b8; border: 2px solid rgba(17,19,24,.9);
    }
    .dock[data-open="true"] .handle { display: none; }
    .dock[data-open="false"] .bar { display: none; }

    .bar {
      display: flex; align-items: center; gap: 5px; flex-wrap: nowrap;
      max-width: min(94vw, 720px); padding: 5px 6px;
      background: rgba(15,17,21,.92); color: #eef1f6;
      border: 1px solid rgba(255,255,255,.12); border-radius: 11px;
      box-shadow: 0 10px 30px rgba(0,0,0,.4); backdrop-filter: blur(12px);
    }
    .brand { font-size: 11px; font-weight: 700; opacity: .7; padding: 0 3px; white-space: nowrap; letter-spacing: .04em; }
    .search {
      width: 178px; height: 28px; min-width: 84px;
      border-radius: 7px; border: 1px solid rgba(255,255,255,.16);
      background: rgba(255,255,255,.07); color: #fff; padding: 0 9px; font-size: 12.5px; outline: none;
    }
    .search::placeholder { color: rgba(226,232,240,.5); }
    .search:focus { border-color: rgba(125,211,252,.7); background: rgba(255,255,255,.1); }
    .btn {
      height: 28px; border-radius: 7px; border: 1px solid rgba(255,255,255,.12);
      color: #eef1f6; background: rgba(255,255,255,.07); padding: 0 9px;
      font-size: 12px; cursor: pointer; white-space: nowrap; transition: background .12s ease;
    }
    .btn:hover { background: rgba(255,255,255,.16); }
    .btn.primary { background: #3b82f6; border-color: #60a5fa; color: #fff; }
    .btn.primary:hover { background: #2563eb; }
    .btn.icon { width: 28px; padding: 0; font-weight: 700; }
    .offset { display: inline-flex; align-items: center; gap: 3px; padding: 0 2px; }
    .off-val { font-size: 12px; min-width: 40px; text-align: center; opacity: .85; font-variant-numeric: tabular-nums; }

    .pop {
      position: fixed; top: 62px; right: 14px; width: min(360px, calc(100vw - 28px));
      max-height: min(70vh, 560px); overflow: auto; pointer-events: auto; z-index: 2147483647;
      background: rgba(17,19,24,.96); color: #f5f7fb;
      border: 1px solid rgba(255,255,255,.16); border-radius: 12px;
      box-shadow: 0 16px 48px rgba(0,0,0,.5); backdrop-filter: blur(12px); padding: 12px;
    }
    .pop-head { display: flex; align-items: center; justify-content: space-between; font-size: 13px; font-weight: 700; margin-bottom: 10px; }
    .status-line { font-size: 12px; color: #cbd5e1; margin-bottom: 8px; min-height: 16px; word-break: break-word; }
    .results { display: flex; flex-direction: column; gap: 8px; }
    .result {
      display: grid; grid-template-columns: 1fr auto; gap: 8px; align-items: center;
      padding: 9px; border: 1px solid rgba(255,255,255,.13); border-radius: 8px; background: rgba(255,255,255,.05);
    }
    .result.active { border-color: #34d399; background: rgba(52,211,153,.12); }
    .result-main { min-width: 0; }
    .result-title { font-size: 13px; font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .result-meta { margin-top: 3px; color: #cbd5e1; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .empty { color: #cbd5e1; font-size: 13px; padding: 10px; border: 1px dashed rgba(255,255,255,.18); border-radius: 8px; }

    .style-grid { display: grid; grid-template-columns: 96px 1fr; gap: 9px 10px; align-items: center; }
    .style-grid label { font-size: 12px; color: #e2e8f0; display: flex; gap: 6px; align-items: center; }
    .style-grid label output { color: #93c5fd; font-variant-numeric: tabular-nums; }
    .style-grid input[type="range"] { width: 100%; }
    .style-grid input[type="color"] { width: 46px; height: 28px; padding: 0; border: 1px solid rgba(255,255,255,.2); border-radius: 6px; background: none; cursor: pointer; }
    .font-select { width: 100%; height: 30px; border-radius: 7px; border: 1px solid rgba(255,255,255,.2); background: rgba(255,255,255,.08); color: #fff; padding: 0 8px; font-size: 13px; }
    .font-import { display: flex; }
    .font-list { margin-top: 10px; display: flex; flex-direction: column; gap: 6px; }
    .font-row { display: flex; align-items: center; justify-content: space-between; font-size: 12px; background: rgba(255,255,255,.06); border: 1px solid rgba(255,255,255,.12); border-radius: 7px; padding: 5px 9px; }
    .style-actions { margin-top: 12px; display: flex; justify-content: flex-end; }

    @media (max-width: 560px) {
      .search { width: 120px; }
      .pop { right: 8px; }
    }
  `;
})();
