# Crunchyroll 中文字幕

Chrome MV3 扩展：Crunchyroll 播放器叠加中文字幕，自动匹配剧集，可切换无字幕(clean)流关闭内置硬字幕。

字幕源：**assrt（射手网伪）主源** → OpenSubtitles 兜底。

## 安装

1. `chrome://extensions/` → 开发者模式 → 加载已解压的扩展程序 → 选本目录
2. 扩展设置页填 assrt token（[用户面板获取](https://assrt.net/usercp.php)）；OpenSubtitles API Key 和账号可选（仅兜底下载需要）

## 使用

- 打开播放页自动匹配；右上角「中」按钮开面板（全屏时隐藏）
- 面板：结果列表点击切换、手动搜索（中文名命中率高）、时间轴 ±0.1/±0.5s（按系列记忆）、字号/位置微调、内置字幕开关
- 设置页：主源选择（assrt / OpenSubtitles，未命中自动回退）、简繁偏好

## 实现要点

- CR 字幕为硬字幕（每语言一条视频流），关闭 = 经播放器内部 `tracksOrchestrator` 切到 `/clean/` 流
- 剧集识别：MAIN world 拦截 `/content/v2/cms/objects/` 响应
- 匹配：AniList 映射中文名/罗马字 → assrt 搜索 → 包内按集数+简繁挑文件 → 失败回退 OpenSubtitles
- assrt 限 5 次/分钟：滑动窗口节流 + 搜索/详情/字幕多级缓存
- `api.assrt.net` 部分网络遭 SNI 拦截：自动降级 `http://api.makedie.me`，下载走 `https://file0.assrt.net`
- 解析 SRT/VTT/ASS，编码自动识别 UTF-8/GB18030/Big5

## 已知限制

- 播放器内部结构为 CR 私有实现，改版后 clean 流切换需更新 `src/page-bridge.js`
- assrt 上无文件列表的 rar 整包无法解压，自动跳过
