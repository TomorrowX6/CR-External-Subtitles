# CR External Subtitles

本目录是一个可直接加载的 Chrome Manifest V3 扩展，用于在 Crunchyroll 播放页显示外挂字幕。

## 功能

- 仅在 `/watch/` 播放页激活，自动检测页面主视频。
- 自动禁用原生 `textTracks`，并隐藏常见内置字幕覆盖层（含 libass canvas）。
- 接入 OpenSubtitles 与 ASSRT（射手网）API 搜索和下载字幕；默认 OpenSubtitles 优先，无法高置信匹配时再查 ASSRT。
- 支持 SRT / ASS / SSA / VTT，ZIP 会尝试解压，RAR 不在浏览器内处理。
- **稳健的剧集识别**：优先读取 `/series/` 链接、剧集主标题 `h1`、canonical slug 与水合后的 `document.title`，
  并主动剔除站点通用标题（`Crunchyroll: Watch Popular Anime…`、`discover` 等），解决“抓到的都是首页标题”的问题。
  只有识别出真实剧名后才会触发自动搜索。
- 匹配不到字幕时支持手动搜索与 AI 匹配（OpenAI 兼容接口）。
- 自动按播放页缓存上次选择的字幕与时间偏移。

## 字幕匹配流程（关键）

OpenSubtitles 优先按 Crunchyroll 的英文/罗马音名搜索；如果没有高置信候选，再按设置里的优先级继续查
ASSRT。ASSRT（射手网）常按**日文原名 / 中文译名**收录，而 Crunchyroll 只给英文/罗马音名，
直接用英文名搜经常搜不到（会落到关键词堆砌的“合集”上）。所以匹配分两步：

1. 先用英文剧名 / slug 搜一次；若**命中且标题真正重合**（`_titleHit`）就直接用。
2. 否则调用 AI 把英文剧名解析成**日文原名 + 简/繁中文名**，再用这些去搜（实测
   `Takopi's Original Sin → タコピーの原罪` 能直接命中真实字幕），结果按所有名称变体打分排序。
   解析结果按剧名缓存，同一部剧只解析一次。

只有**标题真正重合**的候选才会自动加载，避免把无关“合集”当成匹配。命中的字幕若是整季合集，
下载时会按**集数**从 filelist 里挑对应那一集的文件（`第N集 / E01 / - 01 -` 等）。

字幕文件实际下载地址在 `http://file0.assrt.net/...`，已加入 `host_permissions`
（`*://*.assrt.net/*`）——否则后台 fetch 会报 “Failed to fetch”。如果权限已更新但仍失败，
通常是本机代理/分流规则没有正确放行 `file*.assrt.net`（API 能搜到，但文件服务器拉不下来）。

## 界面（展开行）

右上角是一个不挡画面的小圆角按钮（句柄），可拖动并记住位置；点开后展开为**一行工具条**：搜索框、搜索、AI、
时间微调、候选、样式、关内置、收起。候选列表与样式面板都是从工具条下拉的浮层，不再是常驻的大窗口。

## 字幕样式与字体（微调 + 导入字体）

工具条上的“样式”面板可实时调整并自动保存（全局生效）：

- 字号（按视频高度自适应，窗口/全屏一致）
- 字体颜色、描边宽度与颜色、阴影
- 背景底色不透明度、底部位置
- 字重
- 内置字体族切换
- **导入自定义字体**：选择 TTF / OTF / WOFF / WOFF2 文件，保存在本机扩展存储并以 `@font-face` 注入，可在字体下拉中选用，也可删除。

## 使用

1. 打开 `chrome://extensions`，开启“开发者模式”。
2. 点击“加载已解压的扩展程序”，选择本目录。
3. 打开任意 Crunchyroll 播放页（`/watch/...`），右上角会出现字幕按钮。

## 设置

扩展已预置 OpenSubtitles、ASSRT 与 AI 接口参数。可在扩展详情页进入“扩展程序选项”修改：

- OpenSubtitles API Key、接口地址、语言、下载格式、可选 JWT
- ASSRT Token、主接口与备用接口
- 字幕源优先级（OpenSubtitles 优先 / ASSRT 优先 / 只用单一来源）
- AI 接口地址、API Key、模型名
- 启用 AI 匹配 / 自动关闭内置字幕 / 高置信度自动加载

密钥与字体只保存在本机 Chrome 扩展存储中，不做云同步，也不会发给 Crunchyroll 页面脚本。

## 剧名 / 集数识别（重要）

Crunchyroll 播放页是**完全前端渲染**的，且**网页标题是“每集名称”**，不含整部剧名。实测某真实页面
（`/watch/GEVUWQ81M/to-you-in-2016`）：

- `<title>` = `Season 1 To You in 2016 - Watch on Crunchyroll`
- `og:title` = `Season 1 | E1 - To You in 2016`
- 剧名只在 `/series/` 链接里：`Takopi's Original Sin`

所以扩展**只从 `a[href*="/series/"]` 链接取剧名**，绝不把标题/og:title 当成剧名；集数/季从
`og:title`、`h1`（`E1 - …` 前缀）、URL slug 解析。只有取到真实剧名后才会自动搜索。

## 关于播放器框架

内容脚本以 `all_frames` 注入所有 `*.crunchyroll.com` 框架：**顶层框架**提取剧名/集数并经后台做
「按标签页的元数据中继」，**持有 `<video>` 的框架**渲染字幕层与工具条并读取中继的元数据与播放页
URL（用作缓存键）。这样无论 `<video>` 在顶层文档（实测保存页即如此）还是某些情况下的播放器
iframe，都能正常显示。

> 实测说明：OpenSubtitles、ASSRT 与 AI 接口已用真实请求验证可用；剧名/集数识别已对真实保存页 DOM 验证（取到
> `Takopi's Original Sin` 而非每集名）。本机自动化浏览器会被 Crunchyroll 的 Cloudflare 校验拦住，
> 故端到端以 `test/player.html`（按真实标题格式构造）真机验证：工具条按钮可点击、剧名识别正确、
> 字幕加载渲染均通过。

## 本地自测

`test/player.html` 是一个不依赖网络的内容脚本夹具（mock 了 `chrome.runtime` / `chrome.storage`），
用浏览器打开即可验证字幕层、工具条展开、样式面板和搜索链路。
