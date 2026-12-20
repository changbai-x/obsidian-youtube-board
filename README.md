# obsidian-youtube-board

Obsidian 的 YouTube 学习看板插件（英文插件名：`YouTube Board`）。

## 核心特性

1. **自动识别浏览器登录 Cookie**
   - 直接在 Chrome / Chromium / Edge / Firefox 登录 YouTube 后，点击「自动检测登录」即可通过本机 `yt-dlp --cookies-from-browser` 自动识别并复用登录态（无需手动抠 Cookie；亦支持备用 `cookies.txt` 文件路径）。
2. **多 Tab 看板**
   - `稍后再看 (WL)`、`历史记录 (History)`、`已赞视频 (LL)`、`订阅动态`、`自定义播放列表`、`统计与本地笔记`。
   - 支持关键词搜索、视频时长、已入库绿标提示、自定义紧凑下拉切换（兼容 Linux Electron）。
3. **纯净垂直播放器**
   - 零评论区、零推荐流干扰；支持 `youtube-nocookie.com` 纯净播放或 `yt-dlp` 直链播放。
   - 支持倍速记忆（`0.75x / 1x / 1.25x / 1.5x / 2x`）、可折叠视频简介。
4. **防抢鼠标的滚动字幕 + 原地写想法**
   - 通过 `yt-dlp` 自动拉取中/英字幕（JSON3 格式）；手动滚动自动让位 6 秒，点击任意句跳转播放位置。
   - 点击「写想法」自动暂停视频，保存或取消后恢复播放，自动回写对应 Markdown 笔记。
5. **字幕重生成（双选）**
   - 弹窗可选 **云端 AI 转写 API**（默认支持本机 Magpie `http://127.0.0.1:3425/v1` `minimax-code/MiniMax-Transcribe` 3 分钟切片 2 路并行）或 **本地 `whisper.cpp`**，带原地实时进度条。

## 依赖

- 本机需安装 `yt-dlp`、`ffmpeg`（可选本地 `whisper.cpp`）。
- 国内网络环境请在设置页配置 HTTP/HTTPS 代理（如 `http://127.0.0.1:7897`）。
