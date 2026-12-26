const {
  ItemView,
  MarkdownRenderer,
  Modal,
  Notice,
  Platform,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  TFolder,
  addIcon,
  normalizePath,
  requestUrl
} = require('obsidian');

const VIEW_TYPE_YT_BOARD = 'youtube-board-view';
const VIEW_TYPE_YT_PLAYER = 'youtube-player-view';
const ICON_YT_BOARD = 'youtube-board-icon';
const SVG_YT_BOARD = '<rect x="8" y="20" width="84" height="60" rx="16" ry="16" fill="none" stroke="currentColor" stroke-width="7"/><polygon points="41,35 67,50 41,65" fill="currentColor"/>';

const DEFAULT_SETTINGS = {
  ytDlpPath: 'yt-dlp',
  proxy: 'http://127.0.0.1:7897',
  browser: 'auto', // auto | chrome | chromium | edge | firefox | file
  cookiesFilePath: '',
  saveFolder: '20 认知线/04 摄取源/08 YouTube视频',
  groupByChannel: true,
  defaultTab: 'daily',
  pageSize: 24,
  dailyTopics: 'AI agent engineering, startup founder interview, 英语演讲 深度, 认知科学 深度学习, economics explained, documentary technology',
  dailyBlockedIds: [],
  dailyBlockedChannels: [],
  dailyAiRerank: true,
  watchProgressById: {},
  playbackRate: 1,
  transcribeMode: 'cloud',
  cloudAsrBaseUrl: 'http://127.0.0.1:3425/v1',
  cloudAsrApiKey: 'magpie-local',
  cloudAsrModel: 'minimax-code/MiniMax-Transcribe',
  translateModel: 'auto/glm-5.3-flash',
  whisperBinPath: '/home/changbai/.local/share/whisper-cpp/whisper-cli',
  whisperModelPath: '/home/changbai/.local/share/whisper-cpp/ggml-base-q5_1.bin',
  whisperLanguage: 'auto'
};

function sanitizeFileName(name) {
  return String(name || 'untitled-video')
    .replace(/[\\/:*?"<>|#^\[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64) || 'untitled-video';
}

function formatDuration(seconds) {
  const s = Number(seconds || 0);
  if (!Number.isFinite(s) || s <= 0) return '';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

function formatDateYMD(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function formatSrtTimestamp(seconds) {
  const safe = Math.max(0, Number(seconds || 0));
  const totalMs = Math.round(safe * 1000);
  const h = Math.floor(totalMs / 3600000);
  const m = Math.floor((totalMs % 3600000) / 60000);
  const s = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
}

function buildSrtFromLines(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return '';
  return lines
    .map((line, idx) => {
      const from = Number(line?.from || 0);
      const nextFrom = idx + 1 < lines.length ? Number(lines[idx + 1]?.from || 0) : 0;
      let to = Number(line?.to || 0);
      if (!Number.isFinite(to) || to <= from) {
        to = nextFrom > from ? nextFrom : from + 2.5;
      }
      return `${idx + 1}\n${formatSrtTimestamp(from)} --> ${formatSrtTimestamp(to)}\n${String(line?.content || '').trim()}`;
    })
    .join('\n\n') + '\n';
}

function parseSavedThoughts(mdText) {
  const map = new Map();
  if (!mdText) return map;
  const regex = /\*\*(\d+:\d{2}(?::\d{2})?)\*\*\s*·[^\n]*\n\n>\s*💭\s*我的想法：([^\n]*(?:\n>\s*[^\n]*)*)/g;
  let match;
  while ((match = regex.exec(mdText)) !== null) {
    const t = match[2].replace(/\n>\s?/g, '\n').trim();
    if (t) map.set(match[1], t);
  }
  return map;
}

const YT_SUMMARY_START = '<!-- yt-summary:start -->';
const YT_SUMMARY_END = '<!-- yt-summary:end -->';

// 把字幕行压缩为「[时间] 文本」清单；超长时逐步增大抽样步长并保留首尾行
function buildSubtitleDigestText(lines, maxChars = 12000) {
  if (!Array.isArray(lines) || lines.length === 0) return '';
  const render = (rows) => rows
    .map((l) => `[${formatDuration(l.from) || '0:00'}] ${String(l.content || '').trim()}`)
    .filter((s) => s.length > 4)
    .join('\n');
  const full = render(lines);
  if (full.length <= maxChars) return full;
  let out = full;
  for (let step = 2; step < lines.length; step++) {
    const sampled = lines.filter((_, i) => i % step === 0 || i === lines.length - 1);
    out = render(sampled);
    if (out.length <= maxChars) break;
  }
  return out;
}

// 按字幕行边界切块，单块不超过 chunkSize 字符，避免超出模型上下文
function chunkDigestText(text, chunkSize = 9000) {
  const rows = String(text || '').split('\n').filter(Boolean);
  if (rows.length === 0) return [];
  const chunks = [];
  let cur = [];
  let len = 0;
  for (const row of rows) {
    if (cur.length > 0 && len + row.length + 1 > chunkSize) {
      chunks.push(cur.join('\n'));
      cur = [];
      len = 0;
    }
    cur.push(row);
    len += row.length + 1;
  }
  if (cur.length > 0) chunks.push(cur.join('\n'));
  return chunks;
}

function buildYtSummaryBlock(summaryMd) {
  return `${YT_SUMMARY_START}\n### 🤖 AI 总结\n\n${String(summaryMd || '').trim()}\n${YT_SUMMARY_END}`;
}

// 只在「观看想法与要点」区内替换/追加 AI 摘要标记块，手写想法与正文完全不碰
function mergeYtSummaryBlock(note, summaryBlock) {
  const headingMatch = note.match(/^## 观看想法与要点[ \t]*\r?\n/m);
  if (!headingMatch) {
    throw new Error('笔记中缺少「观看想法与要点」区块，已停止写入。');
  }
  const afterStart = headingMatch.index + headingMatch[0].length;
  const rest = note.slice(afterStart);
  const nextH2 = rest.match(/^## [^\r\n]+/m);
  const sectionEnd = nextH2 ? afterStart + nextH2.index : note.length;
  const section = note.slice(afterStart, sectionEnd);
  const startIdx = section.indexOf(YT_SUMMARY_START);
  const endIdx = section.indexOf(YT_SUMMARY_END);
  let newSection;
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    newSection = section.slice(0, startIdx) + summaryBlock + section.slice(endIdx + YT_SUMMARY_END.length);
  } else {
    newSection = section.replace(/\s*$/, '') + '\n\n' + summaryBlock + '\n';
  }
  return note.slice(0, afterStart) + newSection + note.slice(sectionEnd);
}

function ytBlockFingerprint(text) {
  let value = 2166136261;
  for (let i = 0; i < text.length; i++) {
    value = Math.imul(value ^ text.charCodeAt(i), 16777619);
  }
  return (value >>> 0).toString(16).padStart(8, '0');
}

function checkYtNoteIdentity(note, detail) {
  const fmMatch = String(note || '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const fm = fmMatch ? fmMatch[1] : '';
  let existingId = '';
  const idMatch = fm.match(/^videoId:\s*"?([^"\r\n]+)"?/m);
  if (idMatch) existingId = idMatch[1].trim();
  if (!existingId) {
    const srcMatch = fm.match(/^source:\s*([^\r\n]+)/m);
    const vMatch = srcMatch ? srcMatch[1].match(/[?&]v=([A-Za-z0-9_-]{11})/) : null;
    if (vMatch) existingId = vMatch[1];
  }
  if (!existingId) {
    throw new Error('同名笔记缺少 videoId 身份标记，已停止覆盖以保护现有内容。');
  }
  if (detail?.videoId && existingId !== detail.videoId) {
    throw new Error(`同名笔记属于另一视频（${existingId}），已停止写入。`);
  }
}

function buildYtNoteBlock(subtitleRes, thoughtsByTime) {
  const lines = Array.isArray(subtitleRes?.lines) ? subtitleRes.lines : [];
  const usedTimes = new Set();
  const body = lines.length
    ? lines.map((l) => {
        const t = formatDuration(l.from) || '0:00';
        usedTimes.add(t);
        const thought = thoughtsByTime?.get(t);
        return thought
          ? `**${t}** · ${l.content}\n\n> 💭 我的想法：${thought.replace(/\r?\n/g, '\n> ')}`
          : `**${t}** · ${l.content}`;
      }).join('\n\n')
    : '> 暂无字幕。';
  const orphans = [];
  if (thoughtsByTime && typeof thoughtsByTime.entries === 'function') {
    for (const [t, val] of thoughtsByTime.entries()) {
      if (!usedTimes.has(t) && String(val || '').trim()) {
        orphans.push(`- **${t}**：${String(val).trim().replace(/\r?\n/g, ' ')}`);
      }
    }
  }
  const fullBody = orphans.length
    ? `${body}\n\n### 原时间点未匹配的想法\n\n${orphans.join('\n')}`
    : body;
  return `<!-- yt-board:start v1 ${ytBlockFingerprint(fullBody)} -->\n${fullBody}\n<!-- yt-board:end -->`;
}

function mergeYtNoteBlock(note, block) {
  const markers = [...note.matchAll(/^<!-- yt-board:(?:start\b[^\r\n]*|end -->)[ \t]*\r?$/gm)];
  if (markers.length > 0) {
    if (markers.length !== 2) throw new Error('看板字幕区标记不完整，已停止写入以保护笔记。');
    const [start, end] = markers;
    const header = start[0].trim().match(/^<!-- yt-board:start v1 ([a-f0-9]{8}) -->$/);
    if (!header || end[0].trim() !== '<!-- yt-board:end -->') {
      throw new Error('看板字幕区标记格式异常，已停止写入以保护笔记。');
    }
    const existingBody = note.slice(start.index + start[0].length, end.index).replace(/\r\n/g, '\n').slice(1, -1);
    if (ytBlockFingerprint(existingBody) !== header[1]) {
      throw new Error('检测到你手改了字幕托管区，已停止自动覆盖。');
    }
    return note.slice(0, start.index) + block + note.slice(end.index + end[0].trimEnd().length);
  }
  const trMatch = note.match(/^## Transcript[ \t]*\r?\n/m);
  if (!trMatch) {
    return `${note.replace(/\s*$/, '')}\n\n## Transcript\n\n${block}\n`;
  }
  const afterStart = trMatch.index + trMatch[0].length;
  const rest = note.slice(afterStart);
  const nextH2 = rest.match(/^## [^\r\n]+/m);
  const endIdx = nextH2 ? afterStart + nextH2.index : note.length;
  return `${note.slice(0, afterStart)}\n${block}\n\n${note.slice(endIdx).replace(/^\r?\n+/, '')}`;
}

function parseSavedTranscript(mdText) {
  if (!mdText) return { lang: '', lines: [] };
  const langMatch = mdText.match(/^subtitle_lang:\s*"?([^"\n]+)"?/m);
  const lang = langMatch ? langMatch[1].trim() : '';
  const idx = mdText.indexOf('## Transcript');
  if (idx === -1) return { lang, lines: [] };
  const body = mdText.slice(idx);
  const lines = [];
  const lineRegex = /^\*\*(\d+:\d{2}(?::\d{2})?)\*\*\s*·\s*(.+)$/gm;
  let m;
  while ((m = lineRegex.exec(body)) !== null) {
    const parts = m[1].split(':').map(Number);
    const sec = parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
    lines.push({ from: sec, to: sec + 3, content: m[2].trim() });
  }
  return { lang, lines };
}

class YouTubeClient {
  constructor(plugin) {
    this.plugin = plugin;
    this.detectedBrowser = '';
  }

  getNodeMods() {
    const req = window.require;
    return {
      execFile: req('child_process').execFile,
      spawn: req('child_process').spawn,
      fs: req('fs'),
      os: req('os'),
      path: req('path')
    };
  }

  openLoginBrowser(preferredBrowser = '') {
    const loginUrl = 'https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F';
    try {
      const { spawn } = this.getNodeMods();
      const map = {
        chrome: ['google-chrome', 'google-chrome-stable'],
        chromium: ['chromium', 'chromium-browser'],
        edge: ['microsoft-edge', 'microsoft-edge-stable'],
        firefox: ['firefox']
      };
      const candidates = [];
      const key = preferredBrowser || (this.plugin.settings.browser !== 'auto' && this.plugin.settings.browser !== 'file' ? this.plugin.settings.browser : '');
      if (key && map[key]) candidates.push(...map[key]);
      candidates.push('google-chrome', 'chromium', 'microsoft-edge', 'firefox', 'xdg-open');

      for (const bin of candidates) {
        try {
          const child = spawn(bin, [loginUrl], { detached: true, stdio: 'ignore' });
          child.on('error', () => undefined);
          child.unref();
          return { ok: true, launchedBy: bin, url: loginUrl };
        } catch (_) {
          continue;
        }
      }
    } catch (_) {
      // 回退到 window.open
    }
    window.open(loginUrl, '_blank');
    return { ok: true, launchedBy: 'window.open', url: loginUrl };
  }

  getCookieArgs(browserOverride = '') {
    const s = this.plugin.settings;
    const browser = browserOverride || (s.browser === 'auto' ? this.detectedBrowser : s.browser);
    if (browser === 'file' && s.cookiesFilePath?.trim()) {
      return ['--cookies', s.cookiesFilePath.trim()];
    }
    if (browser && browser !== 'auto' && browser !== 'file') {
      return ['--cookies-from-browser', browser];
    }
    return [];
  }

  getBaseArgs(browserOverride = '') {
    const s = this.plugin.settings;
    const args = ['--no-warnings', '--ignore-errors'];
    if (s.proxy && s.proxy.trim()) {
      args.push('--proxy', s.proxy.trim());
    }
    args.push(...this.getCookieArgs(browserOverride));
    return args;
  }

  resolveYtDlpBin() {
    const custom = (this.plugin.settings.ytDlpPath || '').trim();
    if (custom && custom !== 'yt-dlp') return custom;
    try {
      const { fs, os, path } = this.getNodeMods();
      const localBin = path.join(os.homedir(), '.local', 'bin', 'yt-dlp');
      if (fs.existsSync(localBin)) return localBin;
    } catch (_) {}
    return custom || 'yt-dlp';
  }

  execYtDlp(args, timeoutMs = 45000) {
    const { execFile } = this.getNodeMods();
    const bin = this.resolveYtDlpBin();
    return new Promise((resolve, reject) => {
      execFile(bin, args, { timeout: timeoutMs, maxBuffer: 30 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err && !stdout) {
          const detail = (stderr || err.message || '').trim().slice(-400);
          reject(new Error(detail || 'yt-dlp 执行失败'));
          return;
        }
        resolve({ stdout: stdout || '', stderr: stderr || '' });
      });
    });
  }

  async detectLoggedInBrowser() {
    const { fs, os, path } = this.getNodeMods();
    const candidates = [
      { id: 'chrome', dir: path.join(os.homedir(), '.config/google-chrome') },
      { id: 'chromium', dir: path.join(os.homedir(), '.config/chromium') },
      { id: 'edge', dir: path.join(os.homedir(), '.config/microsoft-edge') },
      { id: 'firefox', dir: path.join(os.homedir(), '.mozilla/firefox') }
    ].filter((c) => fs.existsSync(c.dir));

    const results = [];
    let missingDeps = false;
    for (const c of candidates) {
      try {
        const res = await this.execYtDlp(
          [
            ...this.getBaseArgs(c.id),
            '--flat-playlist',
            '--playlist-end', '1',
            '--dump-single-json',
            'https://www.youtube.com/playlist?list=WL'
          ],
          20000
        );
        const stderr = String(res.stderr || '');
        if (/secretstorage|no module named|could not find.*cookie|failed to decrypt/i.test(stderr)) {
          missingDeps = true;
          const hint = /secretstorage/i.test(stderr)
            ? '缺少 secretstorage 模块（无法解密 Chrome Cookie）'
            : stderr.trim().slice(0, 100);
          results.push(`${c.id}: ${hint}`);
          continue;
        }
        const text = res.stdout.trim();
        if (text && text.startsWith('{')) {
          const json = JSON.parse(text);
          if (Array.isArray(json.entries) || json.id === 'WL') {
            this.detectedBrowser = c.id;
            return { ok: true, browser: c.id, missingDeps: false, message: `已自动识别 ${c.id} 登录态` };
          }
        }
        results.push(`${c.id}: 未登录`);
      } catch (e) {
        const msg = String(e.message || e);
        if (/secretstorage|no module named|failed to decrypt/i.test(msg)) {
          missingDeps = true;
          results.push(`${c.id}: 缺少 secretstorage 模块（无法解密 Chrome Cookie）`);
        } else {
          results.push(`${c.id}: ${msg.slice(0, 80)}`);
        }
      }
    }
    this.detectedBrowser = '';
    return {
      ok: false,
      browser: '',
      missingDeps,
      message: results.length
        ? (missingDeps
          ? `浏览器 Cookie 解密失败（${results.join('；')}）`
          : `未检测到已登录 YouTube 的浏览器（${results.join('；')}）`)
        : '未找到可用浏览器配置目录'
    };
  }

  async fetchPlaylist(tabId, limit = 24) {
    const map = {
      watchlater: 'https://www.youtube.com/playlist?list=WL',
      history: 'https://www.youtube.com/feed/history',
      liked: 'https://www.youtube.com/playlist?list=LL',
      subscriptions: 'https://www.youtube.com/feed/subscriptions'
    };
    const url = map[tabId] || tabId;
    if (this.plugin.settings.browser === 'auto' && !this.detectedBrowser) {
      await this.detectLoggedInBrowser();
    }
    const res = await this.execYtDlp(
      [
        ...this.getBaseArgs(),
        '--flat-playlist',
        '--playlist-end', String(limit),
        '--dump-single-json',
        url
      ],
      45000
    );
    const raw = res.stdout.trim();
    if (!raw) return [];
    const data = JSON.parse(raw);
    const entries = Array.isArray(data.entries) ? data.entries : [];
    return entries
      .filter((e) => e && e.id && e.title && !String(e.title).startsWith('['))
      .map((e) => ({
        videoId: String(e.id),
        title: String(e.title),
        channel: String(e.channel || e.uploader || 'YouTube 频道'),
        duration: Number(e.duration || 0),
        cover:
          (Array.isArray(e.thumbnails) && e.thumbnails[e.thumbnails.length - 1]?.url) ||
          `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg`,
        url: `https://www.youtube.com/watch?v=${e.id}`
      }));
  }

  mapEntry(e, badge = '') {
    return {
      videoId: String(e.id),
      title: String(e.title),
      channel: String(e.channel || e.uploader || 'YouTube 频道'),
      duration: Number(e.duration || 0),
      cover:
        (Array.isArray(e.thumbnails) && e.thumbnails[e.thumbnails.length - 1]?.url) ||
        `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg`,
      url: `https://www.youtube.com/watch?v=${e.id}`,
      badge
    };
  }

  async fetchDailyRecommendations(limit = 16, batchSeed = 0, options = {}) {
    if (this.plugin.settings.browser === 'auto' && !this.detectedBrowser) {
      await this.detectLoggedInBrowser();
    }
    const blockedIds = new Set(Array.isArray(options.blockedIds) ? options.blockedIds : []);
    const blockedChannels = new Set(Array.isArray(options.blockedChannels) ? options.blockedChannels : []);
    const preferredChannels = new Set(Array.isArray(options.preferredChannels) ? options.preferredChannels : []);

    const rawTopics = String(this.plugin.settings.dailyTopics || DEFAULT_SETTINGS.dailyTopics)
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const topics = rawTopics.length ? rawTopics : DEFAULT_SETTINGS.dailyTopics.split(',').map((s) => s.trim());

    // 基于日期 + batchSeed 挑选 2 个兴趣主题
    const dayNum = Math.floor(Date.now() / 86400000) + Number(batchSeed || 0) * 2;
    const picked = [];
    for (let i = 0; i < Math.min(2, topics.length); i++) {
      picked.push(topics[(dayNum + i) % topics.length]);
    }

    const base = this.getBaseArgs();
    const runFlat = async (target, end, badge) => {
      try {
        const res = await this.execYtDlp(
          [...base, '--flat-playlist', '--playlist-end', String(end), '--dump-single-json', target],
          35000
        );
        const lines = String(res.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('{'));
        if (!lines.length) return [];
        const data = JSON.parse(lines[lines.length - 1]);
        const entries = Array.isArray(data?.entries) ? data.entries : [];
        return entries
          .filter((e) => e && e.id && e.title && !String(e.title).startsWith('['))
          .map((e) => this.mapEntry(e, badge));
      } catch (_) {
        return [];
      }
    };

    const tasks = [
      ...picked.map((t) => runFlat(`ytsearch10:${t}`, 10, t)),
      runFlat('https://www.youtube.com/', 16, '个性化')
    ];
    const groups = await Promise.all(tasks);

    const seen = new Set();
    const curated = [];
    const filterQuality = (item) => {
      if (!item || !item.videoId || seen.has(item.videoId) || blockedIds.has(item.videoId)) return false;
      if (blockedChannels.has(item.channel)) return false;
      const minDur = item.badge === '个性化' ? 300 : 180;
      if (item.duration > 0 && item.duration < minDur) return false;
      if (/抖音|陪玩|擦边|Shorts|#shorts|MV|Lyrics|動態歌詞/i.test(item.title)) return false;
      return true;
    };

    // 交错合并，确保主题与个性化混排均衡，并给偏好频道打正反馈分
    const maxLen = Math.max(...groups.map((g) => g.length), 0);
    for (let i = 0; i < maxLen && curated.length < Math.max(limit, 32); i++) {
      for (const g of groups) {
        const item = g[i];
        if (filterQuality(item)) {
          seen.add(item.videoId);
          const isFavChannel = preferredChannels.has(item.channel);
          curated.push({
            ...item,
            recommendReason: isFavChannel ? '你常看的频道' : '',
            priorityScore: isFavChannel ? 10 : 0
          });
        }
      }
    }
    curated.sort((a, b) => (b.priorityScore || 0) - (a.priorityScore || 0));
    return curated;
  }

  async fetchVideoDetailAndStream(videoId, fallbackItem = null) {
    if (this.plugin.settings.browser === 'auto' && !this.detectedBrowser) {
      await this.detectLoggedInBrowser();
    }
    const url = `https://www.youtube.com/watch?v=${videoId}`;
    const base = this.getBaseArgs();
    const parseJsonLine = (raw) => {
      const lines = String(raw || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('{'));
      if (!lines.length) return null;
      const obj = JSON.parse(lines[lines.length - 1]);
      return obj && typeof obj === 'object' ? obj : null;
    };

    let data = null;
    try {
      const res = await this.execYtDlp(
        [
          ...base,
          '--js-runtimes', 'node',
          '-f', 'best[ext=mp4][height<=720]/best[ext=mp4]/best',
          '--dump-single-json',
          url
        ],
        45000
      );
      data = parseJsonLine(res.stdout);
    } catch (_) {
      data = null;
    }

    if (!data) {
      try {
        const resMeta = await this.execYtDlp(
          [
            ...base,
            '--js-runtimes', 'node',
            '--ignore-no-formats-error',
            '--skip-download',
            '--dump-single-json',
            url
          ],
          45000
        );
        data = parseJsonLine(resMeta.stdout);
      } catch (_) {
        data = null;
      }
    }

    if (!data) {
      if (fallbackItem) {
        return {
          videoId,
          title: String(fallbackItem.title || videoId),
          channel: String(fallbackItem.channel || 'YouTube 频道'),
          desc: '',
          duration: Number(fallbackItem.duration || 0),
          cover: String(fallbackItem.cover || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`),
          streamUrl: '',
          url,
          subtitles: { lang: '', langDoc: '', lines: [] }
        };
      }
      throw new Error('未能获取视频详情，请确认 yt-dlp 版本与网络代理状态');
    }

    const { tracks, picked } = await this.extractSubtitlesFromInfo(data);
    return {
      videoId,
      title: String(data.title || fallbackItem?.title || videoId),
      channel: String(data.channel || data.uploader || fallbackItem?.channel || 'YouTube 频道'),
      desc: String(data.description || ''),
      duration: Number(data.duration || fallbackItem?.duration || 0),
      cover: String(data.thumbnail || fallbackItem?.cover || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`),
      streamUrl: String(data.url || ''),
      url,
      subtitles: picked,
      subtitleTracks: tracks
    };
  }

  async fetchSubtitleTrack(cand) {
    if (!cand?.url) return { ok: false, status: 0, lines: [] };
    const resp = await requestUrl({ url: cand.url, method: 'GET', headers: {}, throw: false });
    if (resp.status < 200 || resp.status >= 300) {
      return { ok: false, status: resp.status, lines: [] };
    }
    const events = Array.isArray(resp.json?.events) ? resp.json.events : [];
    const lines = [];
    for (const ev of events) {
      if (!Array.isArray(ev?.segs)) continue;
      const text = ev.segs.map((s) => s.utf8 || '').join('').replace(/\n+/g, ' ').trim();
      if (!text) continue;
      const from = Number(ev.tStartMs || 0) / 1000;
      const dur = Number(ev.dDurationMs || 3000) / 1000;
      lines.push({ from, to: from + dur, content: text });
    }
    return { ok: lines.length > 0, status: resp.status, lines };
  }

  async extractSubtitlesFromInfo(info) {
    const empty = { tracks: [], picked: { lang: '', langDoc: '', lines: [] } };
    if (!info || typeof info !== 'object') return empty;
    const manual = info.subtitles || {};
    const auto = info.automatic_captions || {};
    const prefer = ['zh-Hans', 'zh-CN', 'zh-Hant', 'zh-TW', 'zh-HK', 'zh', 'en', 'en-US', 'en-GB'];
    const tracks = [];
    const seenUrls = new Set();
    const pushCandidate = (pool, code, label, kind) => {
      const list = pool[code];
      if (!Array.isArray(list)) return;
      const json3 = list.find((f) => f && f.ext === 'json3' && f.url);
      if (json3 && !seenUrls.has(json3.url)) {
        seenUrls.add(json3.url);
        tracks.push({ url: json3.url, lang: code, langDoc: label, kind });
      }
    };

    // 1. 优先人工字幕
    for (const code of prefer) pushCandidate(manual, code, `${code} (人工)`, 'manual');
    for (const code of Object.keys(manual)) pushCandidate(manual, code, `${code} (人工)`, 'manual');

    // 2. 自动字幕优先原生 *-orig 轨（避免机器翻译轨触发 HTTP 429）
    for (const code of Object.keys(auto)) {
      if (code.endsWith('-orig')) pushCandidate(auto, code, `${code} (自动原声)`, 'auto-orig');
    }
    for (const code of prefer) pushCandidate(auto, code, `${code} (自动翻译)`, 'auto-trans');

    for (const cand of tracks.slice(0, 6)) {
      try {
        const res = await this.fetchSubtitleTrack(cand);
        if (res.ok) {
          return { tracks, picked: { lang: cand.lang, langDoc: cand.langDoc, lines: res.lines } };
        }
      } catch (_) {
        continue;
      }
    }
    return { tracks, picked: { lang: '', langDoc: '', lines: [] } };
  }
}

class YouTubeTranscribeChoiceModal extends Modal {
  constructor(app, plugin, onPick) {
    super(app);
    this.plugin = plugin;
    this.onPick = onPick;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('h3', { text: '选择字幕重新生成方式' });
    let lang = this.plugin.settings.whisperLanguage || 'auto';

    new Setting(contentEl)
      .setName('识别语言')
      .addDropdown((dd) =>
        dd
          .addOption('auto', '自动检测 (auto)')
          .addOption('zh', '中文 (zh)')
          .addOption('en', '英语 (en)')
          .setValue(lang)
          .onChange((val) => { lang = val; })
      );

    const s = this.plugin.settings;
    new Setting(contentEl)
      .setName('☁️ 云端 AI 转写 API（推荐 · 默认本机 Magpie）')
      .setDesc(`模型：${s.cloudAsrModel || 'minimax-code/MiniMax-Transcribe'}（3 分钟切片 2 路并行）`)
      .addButton((btn) =>
        btn.setButtonText('使用 AI 生成').setCta().onClick(() => {
          this.close();
          this.onPick('cloud', lang);
        })
      );

    new Setting(contentEl)
      .setName('💻 本地 whisper.cpp')
      .setDesc('纯离线运行（约 59 MB）')
      .addButton((btn) =>
        btn.setButtonText('使用本地生成').onClick(() => {
          this.close();
          this.onPick('local', lang);
        })
      );
  }

  onClose() {
    this.contentEl.empty();
  }
}

class YouTubeBoardView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.activeTab = plugin.settings.defaultTab || 'watchlater';
    this.searchQuery = '';
    this.statusFilter = 'all';
    this.itemsByTab = new Map();
    this.localNotes = [];
    this.localById = new Map();
    this.loading = false;
    this.statusText = '就绪';
    this.browserStatus = '未检测';
    this.dailyBatchSeed = 0;
    this.loginWaiting = false;
    this.loginPollTimer = null;
    this.loginPollDeadline = 0;
    this.lastAutoOpenAt = 0;
    this.lastMissingDeps = false;
  }

  getViewType() { return VIEW_TYPE_YT_BOARD; }
  getDisplayText() { return 'YouTube Board'; }
  getIcon() { return ICON_YT_BOARD; }

  async onOpen() {
    this.contentEl.empty();
    this.contentEl.addClass('yt-board-container');
    this.scanLocalNotes();
    this.render();
    await this.detectAndLoad(this.activeTab);
  }

  async onClose() {
    this.stopLoginPoll();
    if (this._keyHandler) {
      this.contentEl?.removeEventListener?.('keydown', this._keyHandler);
      this._keyHandler = null;
    }
  }

  stopLoginPoll() {
    if (this.loginPollTimer && typeof clearInterval === 'function') {
      clearInterval(this.loginPollTimer);
    }
    this.loginPollTimer = null;
    this.loginWaiting = false;
  }

  startLoginPoll() {
    if (typeof setInterval !== 'function') return;
    this.stopLoginPoll();
    this.loginWaiting = true;
    this.loginPollDeadline = Date.now() + 3 * 60 * 1000;
    this.loginPollTimer = setInterval(async () => {
      if (Date.now() > this.loginPollDeadline) {
        this.stopLoginPoll();
        this.statusText = '自动等待登录超时，可点击「打开浏览器登录」或「自动检测浏览器登录」重试';
        this.render();
        return;
      }
      if (this.loading) return;
      const det = await this.plugin.yt.detectLoggedInBrowser();
      if (det.ok) {
        this.stopLoginPoll();
        this.lastMissingDeps = false;
        this.browserStatus = `已连接 ${det.browser}`;
        this.statusText = det.message;
        new Notice(`✅ ${det.message}，正在刷新视频列表...`);
        await this.loadTab(this.activeTab, true);
      }
    }, 6000);
  }

  scanLocalNotes() {
    const prefix = normalizePath(this.plugin.settings.saveFolder || DEFAULT_SETTINGS.saveFolder);
    const files = this.app.vault.getMarkdownFiles().filter((f) => f.path.startsWith(prefix + '/'));
    const byId = new Map();
    const list = [];
    for (const file of files) {
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter || {};
      let vid = typeof fm.videoId === 'string' ? fm.videoId.trim() : '';
      if (!vid && typeof fm.source === 'string') {
        const m = fm.source.match(/[?&]v=([A-Za-z0-9_-]{11})/);
        if (m) vid = m[1];
      }
      list.push({ path: file.path, name: file.basename, channel: fm.channel || file.parent?.name || '', videoId: vid, mtime: file.stat?.mtime || 0 });
      if (vid) byId.set(vid, file.path);
    }
    list.sort((a, b) => b.mtime - a.mtime);
    this.localNotes = list;
    this.localById = byId;
  }

  async detectAndLoad(tab, options = {}) {
    const { autoOpenBrowser = true } = options;
    if (this.loading) return;
    this.loading = true;
    this.statusText = '正在自动识别浏览器 YouTube 登录态...';
    this.render();
    try {
      if (this.plugin.settings.browser === 'auto' && !this.plugin.yt.detectedBrowser) {
        const det = await this.plugin.yt.detectLoggedInBrowser();
        this.lastMissingDeps = Boolean(det.missingDeps);
        this.browserStatus = det.ok ? `已连接 ${det.browser}` : (det.missingDeps ? '缺少解密依赖' : '未检测到登录浏览器');
        if (!det.ok) {
          if (!det.missingDeps && autoOpenBrowser && Date.now() - this.lastAutoOpenAt > 15000) {
            this.lastAutoOpenAt = Date.now();
            this.plugin.yt.openLoginBrowser();
            this.startLoginPoll();
            this.statusText = '未检测到登录态，已自动打开浏览器登录页，完成后将自动识别（每 6 秒检测一次）';
            new Notice('未检测到 YouTube 登录态，已为你打开浏览器登录页，登录后将自动识别', 6000);
          } else {
            this.statusText = det.message;
          }
          this.loading = false;
          this.render();
          return;
        }
        this.stopLoginPoll();
      } else if (this.plugin.settings.browser !== 'auto') {
        this.browserStatus = `使用 ${this.plugin.settings.browser}`;
        this.lastMissingDeps = false;
        this.stopLoginPoll();
      } else {
        this.browserStatus = `已连接 ${this.plugin.yt.detectedBrowser}`;
        this.lastMissingDeps = false;
        this.stopLoginPoll();
      }
      await this.loadTab(tab, false, true);
    } finally {
      this.loading = false;
      this.render();
    }
  }

  async loadTab(tab, force = false, internal = false) {
    if (tab === 'stats') {
      this.scanLocalNotes();
      this.statusText = `本地 YouTube 笔记 ${this.localNotes.length} 篇`;
      this.render();
      return;
    }
    if (!force && this.itemsByTab.has(tab)) {
      this.statusText = `已加载 ${this.itemsByTab.get(tab).length} 条视频`;
      this.render();
      return;
    }
    if (!internal) {
      this.loading = true;
      this.statusText = '正在通过 yt-dlp 拉取视频列表...';
      this.render();
    }
    try {
      const limit = this.plugin.settings.pageSize || 16;
      let items;
      if (tab === 'daily') {
        const preferredChannels = [
          ...this.localNotes.map((n) => n.channel).filter(Boolean),
          ...(this.itemsByTab.get('liked') || []).map((x) => x.channel).filter(Boolean),
          ...(this.itemsByTab.get('watchlater') || []).map((x) => x.channel).filter(Boolean)
        ];
        const candidates = await this.plugin.yt.fetchDailyRecommendations(limit, this.dailyBatchSeed, {
          blockedIds: this.plugin.settings.dailyBlockedIds || [],
          blockedChannels: this.plugin.settings.dailyBlockedChannels || [],
          preferredChannels
        });
        if (this.plugin.settings.dailyAiRerank && candidates.length > 0) {
          this.statusText = '正在用本机 Magpie AI 精排推荐并生成理由...';
          this.render();
          items = await this.plugin.rerankDailyWithAi(candidates, this, limit);
        } else {
          items = candidates.slice(0, limit);
        }
      } else {
        items = await this.plugin.yt.fetchPlaylist(tab, this.plugin.settings.pageSize || 24);
      }
      this.itemsByTab.set(tab, items);
      const aiCount = tab === 'daily' ? items.filter((x) => x.recommendReason && x.recommendReason !== '你常看的频道').length : 0;
      this.statusText = tab === 'daily'
        ? (aiCount > 0 ? `每日推荐 · AI 精排 ${items.length} 条优质长视频` : `每日推荐 · 已精选 ${items.length} 条优质长视频`)
        : `已加载 ${items.length} 条视频`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.statusText = `拉取失败：${msg}`;
      new Notice(`YouTube 看板拉取失败：${msg}`, 6000);
    } finally {
      if (!internal) {
        this.loading = false;
        this.render();
      }
    }
  }

  render() {
    const root = this.contentEl;
    const prevSearch = root.querySelector?.('.yt-search-input');
    const hadSearchFocus = Boolean(prevSearch && root.ownerDocument?.activeElement === prevSearch);
    root.empty();

    const header = root.createDiv({ cls: 'yt-board-header' });
    const titleGroup = header.createDiv({ cls: 'yt-board-title-group' });
    titleGroup.createEl('h3', { cls: 'yt-board-title', text: 'YouTube Board' });
    const badge = titleGroup.createSpan({ cls: 'yt-badge', text: this.browserStatus });
    if (this.browserStatus.startsWith('已连接') || this.browserStatus.startsWith('使用')) {
      badge.addClass('is-ok');
    }

    const headerActions = header.createDiv({ cls: 'yt-toolbar' });
    const detectBtn = headerActions.createEl('button', { text: '自动检测浏览器登录' });
    detectBtn.addEventListener('click', () => {
      this.plugin.yt.detectedBrowser = '';
      this.lastAutoOpenAt = 0;
      void this.detectAndLoad(this.activeTab, { autoOpenBrowser: true });
    });
    const refreshBtn = headerActions.createEl('button', { text: this.loading ? '刷新中...' : '刷新' });
    refreshBtn.disabled = this.loading;
    refreshBtn.addEventListener('click', () => void this.loadTab(this.activeTab, true));
    const settingsBtn = headerActions.createEl('button', { text: '设置' });
    settingsBtn.addEventListener('click', () => {
      this.app.setting?.open();
      this.app.setting?.openTabById?.(this.plugin.manifest.id);
    });

    const tabs = root.createDiv({ cls: 'yt-board-tabs' });
    const tabDefs = [
      ['daily', '每日推荐'],
      ['watchlater', '稍后再看'],
      ['history', '历史记录'],
      ['liked', '已赞视频'],
      ['subscriptions', '订阅动态'],
      ['stats', `统计与本地 (${this.localNotes.length})`]
    ];
    for (const [id, label] of tabDefs) {
      const btn = tabs.createEl('button', { cls: 'yt-tab-btn', text: label });
      if (this.activeTab === id) btn.addClass('is-active');
      btn.addEventListener('click', () => {
        if (this.activeTab === id) return;
        this.activeTab = id;
        this.searchQuery = '';
        void this.loadTab(id, false);
      });
    }

    let scrollEl;
    if (this.activeTab !== 'stats') {
      const toolbar = root.createDiv({ cls: 'yt-toolbar' });
      const searchWrap = toolbar.createDiv({ cls: 'yt-search-wrap' });
      const search = searchWrap.createEl('input', {
        cls: 'yt-search-input',
        type: 'search',
        attr: { placeholder: '搜索标题或频道（按 / 聚焦）...' }
      });
      search.value = this.searchQuery;
      if (hadSearchFocus) search.focus?.({ preventScroll: true });
      const clearBtn = searchWrap.createEl('button', {
        cls: 'yt-search-clear',
        text: '×',
        attr: { type: 'button', title: '清空搜索 (Esc)', 'aria-label': '清空搜索' }
      });
      const syncClear = () => {
        if (clearBtn.style) clearBtn.style.display = this.searchQuery ? '' : 'none';
      };
      syncClear();
      clearBtn.addEventListener('click', () => {
        this.searchQuery = '';
        search.value = '';
        syncClear();
        this.renderScrollBody(scrollEl);
        search.focus?.({ preventScroll: true });
      });
      search.addEventListener('input', () => {
        this.searchQuery = search.value;
        syncClear();
        this.renderScrollBody(scrollEl);
      });
      search.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && this.searchQuery) {
          e.preventDefault();
          e.stopPropagation();
          this.searchQuery = '';
          search.value = '';
          syncClear();
          this.renderScrollBody(scrollEl);
        }
      });
      if (this._keyHandler) root.removeEventListener?.('keydown', this._keyHandler);
      this._keyHandler = (e) => {
        if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
        const tag = String(e.target?.tagName || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea' || e.target?.isContentEditable) return;
        e.preventDefault();
        search.focus?.({ preventScroll: true });
      };
      root.addEventListener?.('keydown', this._keyHandler);
      if (this.activeTab === 'daily') {
        const manageBlockedBtn = toolbar.createEl('button', { text: '屏蔽管理' });
        manageBlockedBtn.addEventListener('click', () => {
          new YouTubeBlockedModal(this.app, this.plugin, () => {
            this.itemsByTab.delete('daily');
            void this.loadTab('daily', true);
          }).open();
        });
        const nextBatchBtn = toolbar.createEl('button', { text: this.loading ? '推荐中...' : '换一批' });
        nextBatchBtn.disabled = this.loading;
        nextBatchBtn.addEventListener('click', () => {
          this.dailyBatchSeed += 1;
          void this.loadTab('daily', true);
        });
      }
    }

    scrollEl = root.createDiv({ cls: 'yt-scroll' });
    this.renderScrollBody(scrollEl);
    root.createDiv({ cls: 'yt-status-bar', text: this.statusText });
  }

  renderScrollBody(scrollEl) {
    scrollEl.empty();
    if (this.activeTab === 'stats') {
      const progressMap = this.plugin.settings.watchProgressById && typeof this.plugin.settings.watchProgressById === 'object'
        ? this.plugin.settings.watchProgressById
        : {};
      let doneCount = 0;
      let doingCount = 0;
      const doingRecords = [];
      for (const [videoId, rec] of Object.entries(progressMap)) {
        if (!rec || typeof rec !== 'object') continue;
        const dur = Number(rec.duration || 0);
        const prog = Number(rec.progress || 0);
        const isDone = Boolean(rec.completed === true || (rec.completed !== false && dur > 0 && prog / dur >= 0.9));
        if (isDone) doneCount++;
        else if (prog > 0) {
          doingCount++;
          doingRecords.push({ videoId, progress: prog, duration: dur, updatedAt: Number(rec.updatedAt || 0) });
        }
      }
      const totalTracked = doneCount + doingCount;
      const doneRate = totalTracked > 0 ? `${Math.round((doneCount / totalTracked) * 100)}%` : '0%';
      const summary = scrollEl.createDiv({ cls: 'yt-stats-summary' });
      for (const [label, value] of [
        ['本地视频笔记', this.localNotes.length],
        ['已看完视频', doneCount],
        ['学习中视频', doingCount],
        ['学习完成率', doneRate],
        ['稍后再看', (this.itemsByTab.get('watchlater') || []).length],
        ['订阅动态', (this.itemsByTab.get('subscriptions') || []).length]
      ]) {
        const c = summary.createDiv({ cls: 'yt-stat-card' });
        c.createDiv({ cls: 'yt-stat-value', text: String(value) });
        c.createDiv({ cls: 'yt-stat-label', text: label });
      }
      if (doingRecords.length > 0) {
        doingRecords.sort((a, b) => b.updatedAt - a.updatedAt);
        const known = new Map();
        for (const list of this.itemsByTab.values()) {
          for (const it of list || []) if (it?.videoId && !known.has(it.videoId)) known.set(it.videoId, it);
        }
        const rSec = scrollEl.createDiv({ cls: 'yt-stats-section' });
        rSec.createEl('h4', { text: `最近学习中（一键续播 · Top ${Math.min(5, doingRecords.length)}）` });
        const rList = rSec.createDiv({ cls: 'yt-local-list' });
        for (const rec of doingRecords.slice(0, 5)) {
          const hit = known.get(rec.videoId);
          const row = rList.createDiv({ cls: 'yt-local-item' });
          const link = row.createSpan({ cls: 'yt-local-link', text: hit?.title || rec.videoId });
          link.addEventListener('click', () => {
            void this.plugin.openPlayer(hit || { videoId: rec.videoId, title: rec.videoId, channel: '', duration: rec.duration, url: `https://www.youtube.com/watch?v=${rec.videoId}` });
          });
          const pct = rec.duration > 0 ? `${Math.round((rec.progress / rec.duration) * 100)}%` : '';
          row.createSpan({ text: [`看到 ${formatDuration(rec.progress) || '0:00'}`, pct].filter(Boolean).join(' · '), attr: { style: 'color:var(--text-muted);font-size:0.8em;' } });
        }
      }
      const chCounter = new Map();
      const bump = (name) => { if (name) chCounter.set(name, (chCounter.get(name) || 0) + 1); };
      for (const n of this.localNotes) bump(n.channel);
      for (const list of this.itemsByTab.values()) for (const it of list || []) bump(it.channel);
      const topChannels = Array.from(chCounter.entries()).sort((a, b) => b[1] - a[1]).slice(0, 8);
      if (topChannels.length > 0) {
        const chSec = scrollEl.createDiv({ cls: 'yt-stats-section' });
        chSec.createEl('h4', { text: '常看 / 已收录频道分布（Top 8）' });
        const maxVal = topChannels[0][1];
        for (const [ch, count] of topChannels) {
          const row = chSec.createDiv({ cls: 'yt-bar-row' });
          row.createSpan({ cls: 'yt-bar-name', text: ch });
          const track = row.createDiv({ cls: 'yt-bar-track' });
          track.createDiv({ cls: 'yt-bar-fill' }).style.width = `${Math.max(6, Math.round((count / maxVal) * 100))}%`;
          row.createSpan({ cls: 'yt-bar-count', text: String(count) });
        }
      }
      const bChCount = (this.plugin.settings.dailyBlockedChannels || []).length;
      const bIdCount = (this.plugin.settings.dailyBlockedIds || []).length;
      if (bChCount > 0 || bIdCount > 0) {
        const bSec = scrollEl.createDiv({ cls: 'yt-stats-section' });
        const row = bSec.createDiv({ cls: 'yt-blocked-row' });
        row.createSpan({ text: `每日推荐已屏蔽：${bChCount} 个频道、${bIdCount} 个视频` });
        const btn = row.createEl('button', { text: '管理屏蔽清单' });
        btn.addEventListener('click', () => new YouTubeBlockedModal(this.app, this.plugin, () => { this.itemsByTab.delete('daily'); this.render(); }).open());
      }
      const sec = scrollEl.createDiv({ cls: 'yt-stats-section' });
      sec.createEl('h4', { text: `本地视频笔记（${this.plugin.settings.saveFolder} · ${this.localNotes.length} 篇）` });
      if (this.localNotes.length === 0) {
        sec.createDiv({ cls: 'yt-empty', text: '暂无本地 YouTube 笔记，点击视频卡片上的「存为笔记」即可生成。' });
      } else {
        const list = sec.createDiv({ cls: 'yt-local-list' });
        for (const n of this.localNotes.slice(0, 40)) {
          const row = list.createDiv({ cls: 'yt-local-item' });
          const link = row.createSpan({ cls: 'yt-local-link', text: n.name });
          link.addEventListener('click', () => void this.app.workspace.openLinkText(n.path, '', true));
          row.createSpan({ text: [n.channel, n.videoId].filter(Boolean).join(' · '), attr: { style: 'color:var(--text-muted);font-size:0.8em;' } });
        }
      }
      return;
    }

    const raw = this.itemsByTab.get(this.activeTab) || [];
    const matchesStatus = (item, filter) => {
      if (!filter || filter === 'all') return true;
      if (filter === 'saved') return Boolean(this.localById.get(item.videoId));
      const w = this.plugin.getWatchState(item.videoId, item.duration);
      if (filter === 'done') return Boolean(w.completed);
      if (filter === 'doing') return !w.completed && w.progress > 0;
      if (filter === 'todo') return !w.completed && w.progress <= 0;
      return true;
    };
    if (raw.length > 0) {
      const pills = scrollEl.createDiv({ cls: 'yt-filter-pills' });
      for (const [id, label] of [
        ['all', '全部'],
        ['todo', '未开始看'],
        ['doing', '学习中'],
        ['done', '已看完'],
        ['saved', '已入库']
      ]) {
        const cnt = id === 'all' ? raw.length : raw.filter((x) => matchesStatus(x, id)).length;
        const pBtn = pills.createEl('button', {
          cls: `yt-filter-pill${(this.statusFilter || 'all') === id ? ' is-active' : ''}`,
          text: `${label} (${cnt})`,
          attr: { type: 'button', 'aria-pressed': String((this.statusFilter || 'all') === id) }
        });
        pBtn.addEventListener('click', () => {
          this.statusFilter = id;
          this.renderScrollBody(scrollEl);
        });
      }
    }
    const q = this.searchQuery.trim().toLowerCase();
    const statusFilter = this.statusFilter || 'all';
    const items = raw.filter((i) => {
      if (q && !i.title.toLowerCase().includes(q) && !i.channel.toLowerCase().includes(q)) return false;
      return matchesStatus(i, statusFilter);
    });

    if (items.length === 0) {
      const empty = scrollEl.createDiv({ cls: 'yt-empty' });
      if (this.loading) {
        empty.createEl('p', { text: '正在拉取 YouTube 视频...' });
      } else if (raw.length > 0 && (q || statusFilter !== 'all')) {
        empty.createEl('p', { text: `当前已加载 ${raw.length} 条视频，没有符合当前筛选条件的结果。` });
        const resetBtn = empty.createEl('button', { text: '重置筛选条件' });
        resetBtn.addEventListener('click', () => {
          this.searchQuery = '';
          this.statusFilter = 'all';
          this.render();
        });
      } else if (this.lastMissingDeps) {
        empty.createEl('p', { text: this.statusText || '缺少浏览器 Cookie 解密依赖（python3-secretstorage）。' });
      } else {
        empty.createEl('p', {
          text: this.loginWaiting
            ? '已在浏览器中打开 YouTube 登录页。完成登录后会自动检测并刷新，也可点击下方按钮立即重试。'
            : '暂无数据。点击下方按钮打开浏览器登录 YouTube，完成后将自动识别。'
        });
        const btnRow = empty.createDiv({ cls: 'yt-toolbar' });
        btnRow.style.justifyContent = 'center';
        const loginBtn = btnRow.createEl('button', { cls: 'mod-cta', text: '打开浏览器登录' });
        loginBtn.addEventListener('click', () => {
          this.lastAutoOpenAt = Date.now();
          this.plugin.yt.openLoginBrowser();
          this.startLoginPoll();
          this.statusText = '已打开浏览器登录页，完成后将自动识别（每 6 秒检测一次）';
          this.render();
        });
        const recheckBtn = btnRow.createEl('button', { text: '我已登录，重新检测' });
        recheckBtn.addEventListener('click', () => {
          this.plugin.yt.detectedBrowser = '';
          void this.detectAndLoad(this.activeTab, { autoOpenBrowser: false });
        });
      }
      return;
    }

    const grid = scrollEl.createDiv({ cls: 'yt-grid' });
    for (const item of items) {
      const card = grid.createDiv({ cls: 'yt-card' });
      const coverWrap = card.createEl('button', {
        cls: 'yt-cover-wrap yt-cover-btn',
        attr: { type: 'button', title: `播放：${item.title}`, 'aria-label': `播放：${item.title}` }
      });
      coverWrap.addEventListener('click', () => void this.plugin.openPlayer(item));
      coverWrap.createSpan({ cls: 'yt-cover-play', text: '▶' });
      const img = coverWrap.createEl('img', {
        cls: 'yt-cover-img',
        attr: { src: item.cover, alt: item.title, loading: 'lazy', referrerpolicy: 'no-referrer' }
      });
      img.addEventListener('error', () => { img.style.display = 'none'; });

      const savedPath = this.localById.get(item.videoId);
      if (savedPath) coverWrap.createSpan({ cls: 'yt-badge-saved', text: '已入库' });
      const watch = this.plugin.getWatchState(item.videoId, item.duration);
      const watchCls = watch.completed ? 'is-done' : (watch.progress > 0 ? 'is-doing' : 'is-todo');
      const watchLabel = watch.completed
        ? '已看完'
        : (watch.progress > 0 ? (watch.percent > 0 ? `学习中 ${watch.percent}%` : '学习中') : '未开始看');
      coverWrap.createSpan({ cls: `yt-badge-watch ${watchCls}`, text: watchLabel });
      const dur = formatDuration(item.duration);
      if (dur) coverWrap.createSpan({ cls: 'yt-badge-duration', text: dur });
      if (watch.percent > 0) {
        const track = coverWrap.createSpan({ cls: 'yt-progress-track' });
        track.createSpan({ cls: 'yt-progress-fill' }).style.width = `${watch.percent}%`;
      }

      const body = card.createDiv({ cls: 'yt-card-body' });
      body.createDiv({ cls: 'yt-card-title', text: item.title, attr: { title: item.title } });
      const meta = body.createDiv({ cls: 'yt-card-meta' });
      meta.createSpan({ cls: 'yt-card-channel', text: item.channel });
      if (item.badge) meta.createSpan({ cls: 'yt-badge', text: item.badge });
      if (item.recommendReason) {
        body.createDiv({ cls: 'yt-card-reason', text: `✦ ${item.recommendReason}` });
      }

      const actions = body.createDiv({ cls: 'yt-card-actions' });
      const openBtn = actions.createEl('button', { text: '打开视频' });
      openBtn.addEventListener('click', () => void this.plugin.openPlayer(item));
      const noteBtn = actions.createEl('button', { cls: savedPath ? '' : 'mod-cta', text: savedPath ? '打开笔记' : '存为笔记' });
      noteBtn.addEventListener('click', async () => {
        if (savedPath) await this.app.workspace.openLinkText(savedPath, '', true);
        else {
          if (noteBtn.disabled) return;
          noteBtn.disabled = true;
          noteBtn.textContent = '保存中...';
          try {
            await this.plugin.createNoteFromVideo(item);
            this.scanLocalNotes();
            this.render();
          } finally {
            noteBtn.disabled = false;
            if (!this.localById.get(item.videoId)) noteBtn.textContent = '存为笔记';
          }
        }
      });
      const toggleDoneBtn = actions.createEl('button', {
        cls: 'yt-btn-subtle',
        text: watch.completed ? '标未看' : '标已看完'
      });
      toggleDoneBtn.addEventListener('click', async () => {
        const next = !watch.completed;
        await this.plugin.updateWatchProgress(item.videoId, next ? item.duration : 0, item.duration, next);
        this.render();
      });
      if (this.activeTab === 'daily') {
        const dislikeBtn = actions.createEl('button', { cls: 'yt-btn-subtle', text: '不感兴趣' });
        dislikeBtn.addEventListener('click', async () => {
          const list = Array.isArray(this.plugin.settings.dailyBlockedIds) ? [...this.plugin.settings.dailyBlockedIds] : [];
          if (!list.includes(item.videoId)) list.push(item.videoId);
          this.plugin.settings.dailyBlockedIds = list.slice(-300);
          await this.plugin.saveSettings();
          this.itemsByTab.set('daily', (this.itemsByTab.get('daily') || []).filter((x) => x.videoId !== item.videoId));
          this.render();
        });
        const blockBtn = actions.createEl('button', { cls: 'yt-btn-subtle', text: '屏蔽频道' });
        blockBtn.addEventListener('click', async () => {
          const list = Array.isArray(this.plugin.settings.dailyBlockedChannels) ? [...this.plugin.settings.dailyBlockedChannels] : [];
          if (item.channel && !list.includes(item.channel)) list.push(item.channel);
          this.plugin.settings.dailyBlockedChannels = list.slice(-150);
          await this.plugin.saveSettings();
          this.itemsByTab.set('daily', (this.itemsByTab.get('daily') || []).filter((x) => x.channel !== item.channel));
          new Notice(`已屏蔽频道：${item.channel}`);
          this.render();
        });
      }
    }
  }
}

class YouTubePlayerView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.videoItem = null;
    this.detail = null;
    this.subtitleRes = { lang: '', langDoc: '', lines: [] };
    this.thoughtsByTime = new Map();
    this.activeSubIdx = -1;
    this.autoFollow = true;
    this.userScrollPauseUntil = 0;
    this.editingIdx = -1;
    this.pausedByEditor = false;
    this.loadToken = 0;
    this.videoEl = null;
    this.subListEl = null;
    this.subRowEls = [];
    this.transcribePanelEl = null;
    this.transcribeState = null;
    this.transcribeTimer = null;
    this.isTranscribing = false;
    this.overlayCleanups = [];
    this.subSearchQuery = '';
    this.subSearchMatchIdx = 0;
    this.subMatchIndices = [];
    this.isSummarizing = false;
  }

  registerOverlayCleanup(fn) {
    if (typeof fn === 'function') this.overlayCleanups.push(fn);
  }

  flushOverlayCleanups() {
    while (this.overlayCleanups.length > 0) {
      const fn = this.overlayCleanups.pop();
      try { fn(); } catch (_) {}
    }
  }

  getViewType() { return VIEW_TYPE_YT_PLAYER; }
  getDisplayText() { return this.detail?.title || this.videoItem?.title || 'YouTube Player'; }
  getIcon() { return 'play-circle'; }
  getState() { return { videoItem: this.videoItem }; }

  async setState(state, result) {
    if (state?.videoItem) this.videoItem = state.videoItem;
    await super.setState(state, result);
    await this.loadAndRender();
  }

  async onOpen() {
    this.contentEl.empty();
    this.contentEl.addClass('yt-player-container');
    if (this.videoItem?.videoId) await this.loadAndRender();
  }

  async onClose() {
    this.loadToken++;
    this.stopTranscribeTimer();
    this.flushOverlayCleanups();
    if (this.videoEl) {
      this.videoEl.pause();
      this.videoEl.removeAttribute('src');
      this.videoEl.load();
    }
  }

  async loadAndRender() {
    const token = ++this.loadToken;
    const root = this.contentEl;
    root.empty();
    if (!this.videoItem?.videoId) {
      root.createDiv({ cls: 'yt-empty', text: '请从 YouTube Board 打开视频。' });
      return;
    }
    const tip = root.createDiv({ cls: 'yt-empty', text: '正在加载视频流与字幕...' });
    tip.style.margin = '20px';

    try {
      const detail = await this.plugin.yt.fetchVideoDetailAndStream(this.videoItem.videoId, this.videoItem);
      if (token !== this.loadToken) return;
      this.detail = detail;
      const localState = await this.plugin.loadExistingNoteState(detail);
      if (token !== this.loadToken) return;

      const useLocal =
        localState.transcript.lines.length > 0 &&
        (localState.transcript.lang === 'cloud-whisper' || localState.transcript.lang === 'local-whisper');
      this.subtitleRes = useLocal
        ? { lang: localState.transcript.lang, langDoc: '本地已存 · AI 重生成', lines: localState.transcript.lines }
        : detail.subtitles;
      this.thoughtsByTime = localState.thoughts;
      this.renderVertical();
    } catch (err) {
      if (token !== this.loadToken) return;
      root.empty();
      const box = root.createDiv({ cls: 'yt-empty' });
      box.style.margin = '20px';
      box.createEl('p', { text: `加载失败：${err.message}` });
      const openExt = box.createEl('button', { text: '在浏览器打开' });
      openExt.addEventListener('click', () => window.open(`https://www.youtube.com/watch?v=${this.videoItem.videoId}`, '_blank'));
    }
  }

  renderVertical() {
    this.flushOverlayCleanups();
    const root = this.contentEl;
    root.empty();

    const toolbar = root.createDiv({ cls: 'yt-player-toolbar' });
    this.registerPlayerShortcuts(root);
    toolbar.createDiv({ cls: 'yt-player-title', text: this.detail.title });
    const actions = toolbar.createDiv({ cls: 'yt-player-actions' });
    const focusBtn = actions.createEl('button', {
      text: '专注阅读',
      attr: { type: 'button', 'aria-pressed': String(Boolean(this.readingFocus)) }
    });
    const curWatch = this.plugin.getWatchState(this.detail.videoId, this.detail.duration);
    const doneBtn = actions.createEl('button', {
      text: curWatch.completed ? '✓ 已看完' : '标已看完',
      attr: { type: 'button', 'aria-pressed': String(curWatch.completed) }
    });
    doneBtn.addEventListener('click', async () => {
      const dur = Number(this.videoEl?.duration || this.detail.duration || 0);
      const next = !this.plugin.getWatchState(this.detail.videoId, dur).completed;
      await this.plugin.updateWatchProgress(this.detail.videoId, next ? dur : 0, dur, next);
      doneBtn.textContent = next ? '✓ 已看完' : '标已看完';
      doneBtn.setAttr('aria-pressed', String(next));
      new Notice(next ? '已标记为「已看完」' : '已重置为「未开始看」');
    });
    const saveBtn = actions.createEl('button', { cls: 'mod-cta', text: '保存笔记' });
    saveBtn.addEventListener('click', () => void this.plugin.saveVideoNote(this.detail, this.subtitleRes, this.thoughtsByTime, true));
    const summaryBtn = actions.createEl('button', {
      text: 'AI 总结',
      attr: { type: 'button', title: '用本机 Magpie AI 生成摘要、要点与章节时间轴并写入笔记' }
    });
    summaryBtn.addEventListener('click', () => void this.summarizeToNote());
    const regenBtn = actions.createEl('button', { text: '重生成字幕' });
    regenBtn.addEventListener('click', () => this.openTranscribeChoice());
    const srtBtn = actions.createEl('button', { text: '导出 SRT' });
    srtBtn.addEventListener('click', () => this.exportCurrentSrt());
    const extBtn = actions.createEl('button', { text: '外部打开' });
    extBtn.addEventListener('click', () => window.open(this.detail.url, '_blank'));
    const backBtn = actions.createEl('button', { text: '返回看板' });
    backBtn.addEventListener('click', () => void this.plugin.activateBoardView());

    const vertical = root.createDiv({ cls: 'yt-player-vertical' });
    const applyFocus = () => {
      vertical.toggleClass('is-reading-focus', Boolean(this.readingFocus));
      focusBtn.setAttr('aria-pressed', String(Boolean(this.readingFocus)));
      focusBtn.title = this.readingFocus ? '恢复常规画面高度' : '缩小画面，为双语字幕腾出空间';
    };
    focusBtn.addEventListener('click', () => {
      this.readingFocus = !this.readingFocus;
      applyFocus();
    });
    applyFocus();
    const stage = vertical.createDiv({ cls: 'yt-video-stage' });
    if (this.detail.streamUrl) {
      const video = stage.createEl('video', {
        cls: 'yt-native-video',
        attr: { controls: '', playsinline: '', preload: 'metadata' }
      });
      video.src = this.detail.streamUrl;
      const savedRate = Number(this.plugin.settings.playbackRate || 1);
      video.playbackRate = savedRate;
      video.addEventListener('loadedmetadata', () => {
        video.playbackRate = Number(this.plugin.settings.playbackRate || 1);
        const saved = this.plugin.getWatchState(this.detail.videoId, video.duration || this.detail.duration);
        if (!saved.completed && saved.progress > 5 && saved.progress < video.duration - 5) {
          video.currentTime = saved.progress;
        }
      });
      let lastSaveAt = 0;
      const persistWatch = (completedOverride = null) => {
        const dur = Number(video.duration || this.detail.duration || 0);
        if (!Number.isFinite(dur) || dur <= 0) return;
        void this.plugin.updateWatchProgress(this.detail.videoId, Number(video.currentTime || 0), dur, completedOverride);
      };
      video.addEventListener('timeupdate', () => {
        this.syncSubtitleHighlight(video.currentTime);
        if (Date.now() - lastSaveAt > 5000 && !video.paused) {
          lastSaveAt = Date.now();
          persistWatch(null);
        }
      });
      video.addEventListener('pause', () => persistWatch(null));
      video.addEventListener('ended', () => {
        persistWatch(true);
        doneBtn.textContent = '✓ 已看完';
        doneBtn.setAttr('aria-pressed', 'true');
        new Notice('🎉 已自动标记为「已看完」');
      });
      this.videoEl = video;
    } else {
      const iframe = stage.createEl('iframe', {
        attr: {
          src: `https://www.youtube-nocookie.com/embed/${this.detail.videoId}?rel=0`,
          allowfullscreen: 'true',
          style: 'width:100%;height:100%;border:none;'
        }
      });
      void iframe;
      this.videoEl = null;
    }

    const details = vertical.createEl('details', { cls: 'yt-desc-details' });
    details.createEl('summary', { text: `${this.detail.channel} · 视频简介（点击展开）` });
    details.createDiv({ cls: 'yt-desc-body', text: (this.detail.desc || '暂无简介').trim() });

    const subHeader = vertical.createDiv({ cls: 'yt-sub-header' });
    subHeader.createSpan({
      text: this.subtitleRes.lines.length > 0
        ? `字幕（${this.subtitleRes.lines.length} 条 · ${this.subtitleRes.langDoc || this.subtitleRes.lang}）`
        : '字幕：暂无可用字幕'
    });

    const subActions = subHeader.createDiv({ cls: 'yt-sub-actions' });
    const tracks = Array.isArray(this.detail.subtitleTracks) ? this.detail.subtitleTracks : [];
    if (tracks.length > 0) {
      const dd = subActions.createDiv({ cls: 'yt-dropdown' });
      const trigger = dd.createEl('button', {
        cls: 'yt-dropdown-trigger',
        text: `语言：${this.subtitleRes.langDoc || this.subtitleRes.lang || '选择字幕'} ▾`
      });
      const menu = dd.createDiv({ cls: 'yt-dropdown-menu' });
      trigger.addEventListener('click', (e) => {
        e.stopPropagation();
        dd.toggleClass('is-open', !dd.hasClass('is-open'));
      });
      const closeMenu = () => dd.removeClass('is-open');
      const onDocClick = (e) => {
        if (!dd.contains(e.target)) closeMenu();
      };
      const onEscKey = (e) => {
        if (e.key === 'Escape') closeMenu();
      };
      this.contentEl.addEventListener('click', onDocClick);
      document.addEventListener('keydown', onEscKey, true);
      this.registerOverlayCleanup(() => {
        this.contentEl.removeEventListener('click', onDocClick);
        document.removeEventListener('keydown', onEscKey, true);
      });
      for (const tr of tracks) {
        const item = menu.createEl('button', { cls: 'yt-dropdown-item', text: tr.langDoc || tr.lang });
        if (tr.lang === this.subtitleRes.lang && !this.subtitleRes.isBilingual) item.addClass('is-active');
        item.addEventListener('click', async (e) => {
          e.stopPropagation();
          closeMenu();
          const notice = new Notice(`正在切换字幕：${tr.langDoc}...`, 0);
          try {
            const res = await this.plugin.yt.fetchSubtitleTrack(tr);
            notice.hide();
            if (!res.ok) {
              new Notice(
                res.status === 429
                  ? `YouTube 对 ${tr.lang} 自动翻译字幕限流 (HTTP 429)，可点击「译为中文」走 AI 免费翻译`
                  : `加载字幕失败 (HTTP ${res.status})`,
                6000
              );
              return;
            }
            this.subtitleRes = { lang: tr.lang, langDoc: tr.langDoc, lines: res.lines };
            this.activeSubIdx = -1;
            this.renderVertical();
            new Notice(`✅ 已切换为 ${tr.langDoc}（${res.lines.length} 条）`);
          } catch (err) {
            notice.hide();
            new Notice(`切换字幕失败：${err.message}`, 5000);
          }
        });
      }
    }
    const speedGroup = subActions.createDiv({ cls: 'yt-speed-group' });
    const currentRate = Number(this.plugin.settings.playbackRate || 1);
    const speedBtns = [];
    for (const rate of [0.75, 1, 1.25, 1.5, 2]) {
      const b = speedGroup.createEl('button', { cls: 'yt-speed-btn', text: `${rate}x` });
      if (Math.abs(currentRate - rate) < 0.01) b.addClass('is-active');
      b.addEventListener('click', () => {
        this.plugin.settings.playbackRate = rate;
        void this.plugin.saveSettings();
        if (this.videoEl) this.videoEl.playbackRate = rate;
        for (const [btn, r] of speedBtns) btn.toggleClass('is-active', r === rate);
      });
      speedBtns.push([b, rate]);
    }
    this._applySpeedUi = (nextRate) => {
      for (const [btn, r] of speedBtns) btn.toggleClass('is-active', Math.abs(r - nextRate) < 0.01);
    };
    const followLabel = subActions.createEl('label', { cls: 'yt-follow-label' });
    const cb = followLabel.createEl('input', { type: 'checkbox' });
    cb.checked = this.autoFollow;
    followLabel.appendText('字幕跟随');
    cb.addEventListener('change', () => {
      this.autoFollow = cb.checked;
      if (this.autoFollow) { this.userScrollPauseUntil = 0; this.scrollToActiveSubtitle(true); }
    });
    const isChinese = /^zh/i.test(String(this.subtitleRes.lang || ''));
    if (this.subtitleRes.lines.length > 0 && !isChinese && !this.subtitleRes.isBilingual) {
      const trBtn = subActions.createEl('button', { text: '译为中文' });
      trBtn.addEventListener('click', () => void this.runTranslateToZh());
    }
    const jumpBtn = subActions.createEl('button', { text: '回到当前句' });
    jumpBtn.addEventListener('click', () => { this.userScrollPauseUntil = 0; this.scrollToActiveSubtitle(true); });

    this.transcribePanelEl = vertical.createDiv({ cls: 'yt-transcribe-panel' });
    this.transcribePanelEl.style.display = 'none';
    if (this.transcribeState) this.renderTranscribePanel();

    if (this.subtitleRes.lines.length > 0) {
      const searchBar = vertical.createDiv({ cls: 'yt-sub-search-bar' });
      const searchInput = searchBar.createEl('input', {
        cls: 'yt-sub-search-input',
        type: 'search',
        attr: { placeholder: '搜索双语字幕关键词（Enter 下一条）...', 'aria-label': '搜索字幕关键词' }
      });
      searchInput.value = this.subSearchQuery || '';
      const countEl = searchBar.createSpan({ cls: 'yt-sub-search-count', text: '' });
      const prevBtn = searchBar.createEl('button', { text: '↑', attr: { type: 'button', title: '上一条匹配' } });
      const nextBtn = searchBar.createEl('button', { text: '↓', attr: { type: 'button', title: '下一条匹配' } });
      const clearBtn = searchBar.createEl('button', { text: '清空', attr: { type: 'button' } });

      const syncUi = () => {
        const total = this.subMatchIndices.length;
        const hasQ = Boolean((this.subSearchQuery || '').trim());
        countEl.textContent = hasQ ? (total > 0 ? `${this.subSearchMatchIdx + 1}/${total}` : '0 匹配') : '';
        prevBtn.disabled = total === 0;
        nextBtn.disabled = total === 0;
        clearBtn.style.display = hasQ ? '' : 'none';
      };
      const jumpMatch = (delta) => {
        const total = this.subMatchIndices.length;
        if (!total) return;
        this.subSearchMatchIdx = (this.subSearchMatchIdx + delta + total) % total;
        const targetIdx = this.subMatchIndices[this.subSearchMatchIdx];
        const targetEl = this.subRowEls[targetIdx];
        this.userScrollPauseUntil = Date.now() + 6000;
        this.subRowEls.forEach((el, i) => el.toggleClass('is-search-current', i === targetIdx));
        if (targetEl && this.subListEl) {
          const top = targetEl.offsetTop - this.subListEl.offsetTop;
          this.subListEl.scrollTo({ top: Math.max(0, top - (this.subListEl.clientHeight - targetEl.offsetHeight) / 2), behavior: 'smooth' });
        }
        syncUi();
      };
      searchInput.addEventListener('input', () => {
        this.subSearchQuery = searchInput.value;
        this.subSearchMatchIdx = 0;
        this.renderSubtitleRows();
        syncUi();
      });
      searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          jumpMatch(e.shiftKey ? -1 : 1);
        } else if (e.key === 'Escape' && this.subSearchQuery) {
          e.preventDefault();
          this.subSearchQuery = '';
          searchInput.value = '';
          this.subSearchMatchIdx = 0;
          this.renderSubtitleRows();
          syncUi();
        }
      });
      prevBtn.addEventListener('click', () => jumpMatch(-1));
      nextBtn.addEventListener('click', () => jumpMatch(1));
      clearBtn.addEventListener('click', () => {
        this.subSearchQuery = '';
        searchInput.value = '';
        this.subSearchMatchIdx = 0;
        this.renderSubtitleRows();
        syncUi();
      });
      this._syncSubSearchUi = syncUi;
    }

    this.subListEl = vertical.createDiv({ cls: 'yt-sub-list' });
    const pauseScroll = () => { this.userScrollPauseUntil = Date.now() + 6000; };
    this.subListEl.addEventListener('wheel', pauseScroll, { passive: true });
    this.subListEl.addEventListener('touchmove', pauseScroll, { passive: true });
    this.subListEl.addEventListener('mousedown', pauseScroll, { passive: true });
    this.renderSubtitleRows();
    this._syncSubSearchUi?.();
  }

  renderSubtitleRows() {
    if (!this.subListEl) return;
    this.subListEl.empty();
    this.subRowEls = [];
    const lines = this.subtitleRes.lines || [];
    if (lines.length === 0) {
      const box = this.subListEl.createDiv({ cls: 'yt-empty' });
      box.createEl('p', { text: '该视频没有可用字幕，可直接点击下方按钮用 AI 或本地 whisper.cpp 生成。' });
      const b = box.createEl('button', { cls: 'mod-cta', text: '重生成字幕' });
      b.addEventListener('click', () => this.openTranscribeChoice());
      return;
    }

    const q = String(this.subSearchQuery || '').trim().toLowerCase();
    this.subMatchIndices = [];

    lines.forEach((line, idx) => {
      const textStr = String(line.content || '');
      const isMatch = q ? textStr.toLowerCase().includes(q) : false;
      if (isMatch) this.subMatchIndices.push(idx);
      const row = this.subListEl.createDiv({ cls: 'yt-sub-row' });
      if (idx === this.activeSubIdx) row.addClass('is-active');
      if (isMatch) row.addClass('is-search-match');
      if (isMatch && this.subMatchIndices.length - 1 === this.subSearchMatchIdx) {
        row.addClass('is-search-current');
      }
      this.subRowEls.push(row);

      const timeLabel = formatDuration(line.from) || '0:00';
      const topLine = row.createDiv({ cls: 'yt-sub-line' });
      const seek = () => {
        if (this.videoEl) {
          this.videoEl.currentTime = Math.max(0, line.from);
          void this.videoEl.play().catch(() => undefined);
        }
      };
      topLine.createSpan({ cls: 'yt-sub-time', text: timeLabel }).addEventListener('click', seek);
      const textEl = topLine.createSpan({ cls: 'yt-sub-text' });
      if (isMatch) {
        const lower = textStr.toLowerCase();
        let pos = 0;
        while (pos < textStr.length) {
          const hit = lower.indexOf(q, pos);
          if (hit === -1) {
            textEl.appendText(textStr.slice(pos));
            break;
          }
          if (hit > pos) textEl.appendText(textStr.slice(pos, hit));
          textEl.createEl('mark', { cls: 'yt-sub-mark', text: textStr.slice(hit, hit + q.length) });
          pos = hit + q.length;
        }
      } else {
        textEl.setText(textStr);
      }
      textEl.addEventListener('click', seek);

      const savedThought = this.thoughtsByTime.get(timeLabel) || '';
      const btn = topLine.createEl('button', { text: savedThought ? '改想法' : '写想法' });
      btn.addEventListener('click', () => {
        if (this.editingIdx === idx) {
          this.editingIdx = -1;
          this.resumeAfterEdit();
        } else {
          this.editingIdx = idx;
          this.pauseForEdit();
        }
        this.renderSubtitleRows();
      });

      if (this.editingIdx === idx) {
        const editor = row.createDiv({ cls: 'yt-sub-editor' });
        const area = editor.createEl('textarea', { attr: { placeholder: `针对「${timeLabel}」写下你的想法（Ctrl+Enter 保存）...` } });
        area.value = savedThought;
        setTimeout(() => area.focus(), 20);
        const acts = editor.createDiv({ cls: 'yt-sub-editor-actions' });
        const cancelBtn = acts.createEl('button', { text: '取消' });
        cancelBtn.addEventListener('click', () => {
          this.editingIdx = -1;
          this.resumeAfterEdit();
          this.renderSubtitleRows();
        });
        let saving = false;
        const saveBtn = acts.createEl('button', { cls: 'mod-cta', text: '保存想法' });
        const save = async () => {
          if (saving) return;
          saving = true;
          const token = this.loadToken;
          const val = area.value.trim();
          const nextThoughts = new Map(this.thoughtsByTime);
          if (val) nextThoughts.set(timeLabel, val);
          else nextThoughts.delete(timeLabel);
          area.disabled = true;
          saveBtn.disabled = true;
          cancelBtn.disabled = true;
          try {
            await this.plugin.saveVideoNote(this.detail, this.subtitleRes, nextThoughts, false);
          } catch (err) {
            if (token === this.loadToken) {
              saving = false;
              area.disabled = false;
              saveBtn.disabled = false;
              cancelBtn.disabled = false;
              area.focus();
            }
            new Notice(`保存想法失败（已保留草稿）：${err instanceof Error ? err.message : String(err)}`, 6000);
            return;
          }
          if (token !== this.loadToken) return;
          this.thoughtsByTime = nextThoughts;
          this.editingIdx = -1;
          this.resumeAfterEdit();
          this.renderSubtitleRows();
        };
        saveBtn.addEventListener('click', () => void save());
        area.addEventListener('keydown', (e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); void save(); }
        });
      } else if (savedThought) {
        row.createDiv({ cls: 'yt-sub-thought', text: `💭 ${savedThought}` });
      }
    });
  }

  registerPlayerShortcuts(root) {
    if (!root || typeof root.addEventListener !== 'function') return;
    if (typeof root.tabIndex === 'number' && root.tabIndex < 0) root.tabIndex = -1;
    const speedRates = [0.75, 1, 1.25, 1.5, 2];
    const onKeyDown = (e) => {
      const tag = String(e.target?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === ' ' && this.videoEl) {
        e.preventDefault();
        if (this.videoEl.paused) void this.videoEl.play().catch(() => undefined);
        else this.videoEl.pause();
      } else if (e.key === 'ArrowLeft' && this.videoEl) {
        e.preventDefault();
        this.videoEl.currentTime = Math.max(0, Number(this.videoEl.currentTime || 0) - 5);
      } else if (e.key === 'ArrowRight' && this.videoEl) {
        e.preventDefault();
        const maxDur = Number(this.videoEl.duration || this.detail?.duration || 0);
        const target = Number(this.videoEl.currentTime || 0) + 5;
        this.videoEl.currentTime = maxDur > 0 ? Math.min(maxDur, target) : target;
      } else if ((e.key === '[' || e.key === ']') && this.videoEl) {
        e.preventDefault();
        const cur = Number(this.plugin.settings.playbackRate || 1);
        let idx = speedRates.findIndex((r) => Math.abs(r - cur) < 0.01);
        if (idx === -1) idx = 1;
        const nextRate = speedRates[e.key === ']' ? Math.min(speedRates.length - 1, idx + 1) : Math.max(0, idx - 1)];
        this.plugin.settings.playbackRate = nextRate;
        void this.plugin.saveSettings();
        this.videoEl.playbackRate = nextRate;
        this._applySpeedUi?.(nextRate);
        new Notice(`播放倍速：${nextRate}x`, 1200);
      } else if (e.shiftKey && String(e.key).toLowerCase() === 'n') {
        const lines = this.subtitleRes.lines || [];
        if (lines.length === 0) return;
        e.preventDefault();
        this.editingIdx = this.activeSubIdx >= 0 ? this.activeSubIdx : 0;
        this.pauseForEdit();
        this.renderSubtitleRows();
      }
    };
    root.addEventListener('keydown', onKeyDown);
    this.registerOverlayCleanup(() => root.removeEventListener('keydown', onKeyDown));
  }

  async summarizeToNote() {
    if (this.isSummarizing) return;
    const lines = this.subtitleRes?.lines || [];
    if (!this.detail || lines.length === 0) {
      new Notice('当前视频没有可用字幕，请先生成字幕再做 AI 总结');
      return;
    }
    this.isSummarizing = true;
    const loading = new Notice('正在用本机 Magpie AI 生成学习总结...', 0);
    try {
      const notePath = this.plugin.getNotePath(this.detail).filePath;
      const existed = this.app.vault.getAbstractFileByPath(notePath);
      if (!(existed instanceof TFile)) {
        await this.plugin.saveVideoNote(this.detail, this.subtitleRes, this.thoughtsByTime, false);
      }
      const summaryMd = await this.plugin.summarizeSubtitleWithAi(
        lines,
        { title: this.detail.title, channel: this.detail.channel },
        (msg) => {
          if (loading.setMessage) loading.setMessage(msg);
        }
      );
      loading.hide();
      new YouTubeSummaryPreviewModal(this.app, summaryMd, async () => {
        try {
          const path = await this.plugin.writeAiSummaryToNote(this.detail, summaryMd);
          new Notice(`✅ AI 总结已写入「观看想法与要点」区：${path}`);
        } catch (err) {
          new Notice(`写入失败：${err instanceof Error ? err.message : String(err)}`, 6000);
        }
      }).open();
    } catch (err) {
      loading.hide();
      new Notice(`AI 总结失败：${err instanceof Error ? err.message : String(err)}`, 6000);
    } finally {
      this.isSummarizing = false;
    }
  }

  pauseForEdit() {
    if (this.videoEl && !this.videoEl.paused) {
      this.videoEl.pause();
      this.pausedByEditor = true;
    }
  }

  resumeAfterEdit() {
    if (this.pausedByEditor && this.videoEl) {
      this.pausedByEditor = false;
      void this.videoEl.play().catch(() => undefined);
    }
  }

  scrollToActiveSubtitle(force = false) {
    if (!this.subListEl) return;
    if (!force && (!this.autoFollow || this.editingIdx !== -1 || Date.now() < this.userScrollPauseUntil)) return;
    const el = this.subRowEls[this.activeSubIdx];
    if (!el) return;
    const top = el.offsetTop - this.subListEl.offsetTop;
    const h = el.offsetHeight;
    const listTop = this.subListEl.scrollTop;
    const listH = this.subListEl.clientHeight;
    if (force || top < listTop + 20 || top + h > listTop + listH - 20) {
      this.subListEl.scrollTo({ top: Math.max(0, top - (listH - h) / 2), behavior: 'smooth' });
    }
  }

  syncSubtitleHighlight(currentTime) {
    const lines = this.subtitleRes.lines || [];
    let hit = -1;
    for (let i = 0; i < lines.length; i++) {
      if (currentTime >= lines[i].from) hit = i;
      else break;
    }
    if (hit === this.activeSubIdx) return;
    if (this.activeSubIdx >= 0 && this.subRowEls[this.activeSubIdx]) {
      this.subRowEls[this.activeSubIdx].removeClass('is-active');
    }
    this.activeSubIdx = hit;
    if (this.subRowEls[hit]) {
      this.subRowEls[hit].addClass('is-active');
      this.scrollToActiveSubtitle(false);
    }
  }

  exportCurrentSrt() {
    const lines = this.subtitleRes?.lines || [];
    if (!lines.length) {
      new Notice('当前视频暂无可导出的字幕');
      return;
    }
    const srt = buildSrtFromLines(lines);
    const name = `${sanitizeFileName(this.detail?.title || this.videoItem?.videoId || 'youtube-subtitles')}.srt`;
    try {
      const blob = new Blob([srt], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = this.contentEl.ownerDocument.createElement('a');
      a.href = url;
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      new Notice(`✅ 已导出字幕文件：${name}`);
    } catch (err) {
      new Notice(`导出 SRT 失败：${err instanceof Error ? err.message : String(err)}`, 5000);
    }
  }

  openTranscribeChoice() {
    if (this.isTranscribing || !this.detail) return;
    new YouTubeTranscribeChoiceModal(this.app, this.plugin, (mode, lang) => {
      void this.runTranscribe(mode, lang);
    }).open();
  }

  stopTranscribeTimer() {
    if (this.transcribeTimer && typeof clearInterval === 'function') {
      clearInterval(this.transcribeTimer);
    }
    this.transcribeTimer = null;
  }

  renderTranscribePanel() {
    const el = this.transcribePanelEl;
    if (!el) return;
    const st = this.transcribeState;
    if (!st) { el.empty(); el.style.display = 'none'; return; }
    el.style.display = 'flex';
    el.empty();
    el.toggleClass('is-error', Boolean(st.error));
    const elapsed = Math.max(0, Math.floor((Date.now() - st.startedAt) / 1000));
    const top = el.createDiv({ cls: 'yt-transcribe-top' });
    top.createSpan({ text: st.error ? `转写失败：${st.error}` : `${st.modeLabel} · ${st.stageText}` });
    if (st.error) {
      top.createEl('button', { text: '关闭' }).addEventListener('click', () => { this.transcribeState = null; this.renderTranscribePanel(); });
      return;
    }
    top.createSpan({ text: `${Math.round(st.percent)}% · 已耗时 ${formatDuration(elapsed) || '0:00'}` });
    const track = el.createDiv({ cls: 'yt-transcribe-track' });
    track.createDiv({ cls: 'yt-transcribe-fill' }).style.width = `${Math.max(4, Math.min(100, st.percent))}%`;
  }

  async runTranscribe(mode, lang) {
    if (this.isTranscribing || !this.detail) return;
    this.isTranscribing = true;
    const modeLabel = mode === 'cloud' ? '云端 AI 转写' : '本地 whisper.cpp';
    this.transcribeState = { modeLabel, stageText: '[1/2] 正在下载纯音频...', percent: 10, startedAt: Date.now(), error: '' };
    this.renderTranscribePanel();
    this.transcribeTimer = setInterval(() => { this.renderTranscribePanel(); }, 1000);

    try {
      const res = await this.plugin.transcribeYouTubeVideo(this.detail.url, mode, lang, (upd) => {
        if (this.transcribeState) {
          this.transcribeState.stageText = upd.text;
          this.transcribeState.percent = upd.percent;
          this.renderTranscribePanel();
        }
      });
      this.stopTranscribeTimer();
      this.transcribeState = null;
      this.renderTranscribePanel();
      this.subtitleRes = res;
      this.activeSubIdx = -1;
      await this.plugin.saveVideoNote(this.detail, this.subtitleRes, this.thoughtsByTime, false);
      this.renderVertical();
      new Notice(`✅ 已生成 ${res.lines.length} 条字幕并保存笔记`);
    } catch (err) {
      this.stopTranscribeTimer();
      if (this.transcribeState) {
        this.transcribeState.error = err.message;
        this.renderTranscribePanel();
      }
    } finally {
      this.isTranscribing = false;
    }
  }

  async runTranslateToZh() {
    if (this.isTranscribing || !this.detail || !this.subtitleRes.lines.length) return;
    this.isTranscribing = true;
    const origLines = this.subtitleRes.lines.map((l) => ({ ...l }));
    this.transcribeState = {
      modeLabel: 'AI 字幕翻译',
      stageText: '准备调用本机 Magpie 翻译...',
      percent: 5,
      startedAt: Date.now(),
      error: ''
    };
    this.renderTranscribePanel();
    if (typeof setInterval === 'function') {
      this.transcribeTimer = setInterval(() => { this.renderTranscribePanel(); }, 1000);
    }

    try {
      const zhLines = await this.plugin.translateSubtitleLines(origLines, (upd) => {
        if (this.transcribeState) {
          this.transcribeState.stageText = upd.text;
          this.transcribeState.percent = upd.percent;
          this.renderTranscribePanel();
        }
      });
      this.stopTranscribeTimer();
      this.transcribeState = null;
      this.renderTranscribePanel();
      this.subtitleRes = {
        lang: `${this.subtitleRes.lang || 'orig'}+zh`,
        langDoc: `${this.subtitleRes.lang || '原声'} + 中文 (AI双语)`,
        isBilingual: true,
        lines: origLines.map((l, i) => ({
          ...l,
          content: zhLines[i] ? `${l.content}｜${zhLines[i]}` : l.content
        }))
      };
      this.activeSubIdx = -1;
      await this.plugin.saveVideoNote(this.detail, this.subtitleRes, this.thoughtsByTime, false);
      this.renderVertical();
      new Notice(`✅ 已完成 ${origLines.length} 条字幕中英双语翻译`);
    } catch (err) {
      this.stopTranscribeTimer();
      if (this.transcribeState) {
        this.transcribeState.error = err.message;
        this.renderTranscribePanel();
      }
    } finally {
      this.isTranscribing = false;
    }
  }
}

class YouTubeSummaryPreviewModal extends Modal {
  constructor(app, summaryMd, onConfirm) {
    super(app);
    this.summaryMd = summaryMd;
    this.onConfirm = onConfirm;
  }

  async onOpen() {
    const el = this.contentEl;
    el.empty();
    el.addClass('yt-summary-modal');
    el.createEl('h3', { text: '🤖 AI 学习总结预览' });
    el.createEl('p', {
      text: '确认后写入笔记的「观看想法与要点」区块；手写想法与正文完全保留，重复生成只替换 AI 区块。'
    });
    const box = el.createDiv({ cls: 'yt-summary-preview' });
    try {
      await MarkdownRenderer.render(this.app, this.summaryMd, box, '', this);
    } catch (_) {
      box.createEl('div', { text: this.summaryMd });
    }
    const actions = el.createDiv({ cls: 'yt-toolbar' });
    actions.createEl('button', { text: '取消' }).addEventListener('click', () => this.close());
    actions.createEl('button', { cls: 'mod-cta', text: '写入笔记' }).addEventListener('click', () => {
      this.close();
      this.onConfirm?.();
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}

class YouTubeBlockedModal extends Modal {
  constructor(app, plugin, onChanged) {
    super(app);
    this.plugin = plugin;
    this.onChanged = onChanged;
  }

  onOpen() { this.render(); }
  onClose() { this.contentEl.empty(); }

  render() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('h3', { text: 'YouTube 每日推荐 · 屏蔽管理' });
    const ids = Array.isArray(this.plugin.settings.dailyBlockedIds) ? [...this.plugin.settings.dailyBlockedIds] : [];
    const channels = Array.isArray(this.plugin.settings.dailyBlockedChannels) ? [...this.plugin.settings.dailyBlockedChannels] : [];

    contentEl.createEl('h4', { text: `已屏蔽频道（${channels.length}）` });
    if (!channels.length) contentEl.createDiv({ cls: 'yt-blocked-empty', text: '暂无已屏蔽频道' });
    else {
      const list = contentEl.createDiv({ cls: 'yt-blocked-list' });
      for (const name of channels) {
        const row = list.createDiv({ cls: 'yt-blocked-row' });
        row.createSpan({ text: name });
        row.createEl('button', { text: '解除屏蔽' }).addEventListener('click', async () => {
          this.plugin.settings.dailyBlockedChannels = channels.filter((x) => x !== name);
          await this.plugin.saveSettings();
          this.render();
          this.onChanged?.();
        });
      }
    }

    contentEl.createEl('h4', { text: `已屏蔽视频 ID（${ids.length}）` });
    if (!ids.length) contentEl.createDiv({ cls: 'yt-blocked-empty', text: '暂无已屏蔽视频' });
    else {
      const list = contentEl.createDiv({ cls: 'yt-blocked-list' });
      for (const vid of ids) {
        const row = list.createDiv({ cls: 'yt-blocked-row' });
        row.createSpan({ text: vid });
        row.createEl('button', { text: '解除屏蔽' }).addEventListener('click', async () => {
          this.plugin.settings.dailyBlockedIds = ids.filter((x) => x !== vid);
          await this.plugin.saveSettings();
          this.render();
          this.onChanged?.();
        });
      }
    }

    const footer = contentEl.createDiv({ cls: 'yt-blocked-footer' });
    const clearBtn = footer.createEl('button', { text: '清空全部屏蔽' });
    clearBtn.disabled = !ids.length && !channels.length;
    clearBtn.addEventListener('click', async () => {
      this.plugin.settings.dailyBlockedIds = [];
      this.plugin.settings.dailyBlockedChannels = [];
      await this.plugin.saveSettings();
      new Notice('已清空全部 YouTube 屏蔽记录');
      this.render();
      this.onChanged?.();
    });
    footer.createEl('button', { cls: 'mod-cta', text: '完成' }).addEventListener('click', () => this.close());
  }
}

class YouTubeBoardPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.yt = new YouTubeClient(this);
    addIcon(ICON_YT_BOARD, SVG_YT_BOARD);

    this.registerView(VIEW_TYPE_YT_BOARD, (leaf) => new YouTubeBoardView(leaf, this));
    this.registerView(VIEW_TYPE_YT_PLAYER, (leaf) => new YouTubePlayerView(leaf, this));

    this.addRibbonIcon(ICON_YT_BOARD, 'Open YouTube Board', () => void this.activateBoardView());
    this.addCommand({
      id: 'open-youtube-board',
      name: 'Open YouTube Board',
      callback: () => void this.activateBoardView()
    });
    this.addSettingTab(new YouTubeBoardSettingTab(this.app, this));
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  getWatchState(videoId, fallbackDuration = 0) {
    const map = this.settings.watchProgressById && typeof this.settings.watchProgressById === 'object'
      ? this.settings.watchProgressById
      : {};
    const rec = videoId ? map[videoId] : null;
    const duration = Number(rec?.duration || fallbackDuration || 0);
    const progress = Number(rec?.progress || 0);
    const ratio = duration > 0 ? Math.min(1, progress / duration) : 0;
    const completed = Boolean(rec?.completed === true || (rec?.completed !== false && duration > 0 && ratio >= 0.9));
    return {
      progress: completed && duration > 0 ? duration : progress,
      duration,
      percent: completed ? 100 : Math.round(ratio * 100),
      completed
    };
  }

  async updateWatchProgress(videoId, progress, duration, completedOverride = null) {
    if (!videoId) return;
    if (!this.settings.watchProgressById || typeof this.settings.watchProgressById !== 'object') {
      this.settings.watchProgressById = {};
    }
    const dur = Math.max(0, Number(duration || 0));
    const prog = Math.max(0, Number(progress || 0));
    const prev = this.settings.watchProgressById[videoId] || {};
    const completed = completedOverride === true
      ? true
      : (completedOverride === false ? false : Boolean(prev.completed || (dur > 0 && prog / dur >= 0.9)));
    this.settings.watchProgressById[videoId] = {
      progress: completed ? (dur || prog) : prog,
      duration: dur || Number(prev.duration || 0),
      completed,
      updatedAt: Date.now()
    };
    await this.saveSettings();
    if (completedOverride !== null) {
      try {
        const leaves = this.app?.workspace?.getLeavesOfType?.(VIEW_TYPE_YT_BOARD) || [];
        for (const leaf of leaves) {
          if (typeof leaf?.view?.render === 'function') {
            leaf.view.scanLocalNotes?.();
            leaf.view.render();
          }
        }
      } catch (_) {}
    }
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  async activateBoardView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_YT_BOARD)[0];
    if (!leaf) {
      leaf = workspace.getLeaf('tab');
      await leaf.setViewState({ type: VIEW_TYPE_YT_BOARD, active: true });
    }
    await workspace.revealLeaf(leaf);
  }

  async openPlayer(item) {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_YT_PLAYER)[0];
    if (!leaf) leaf = workspace.getLeaf('tab');
    await leaf.setViewState({ type: VIEW_TYPE_YT_PLAYER, active: true, state: { videoItem: item } });
    await workspace.revealLeaf(leaf);
  }

  getNotePath(detail) {
    const base = (this.settings.saveFolder || DEFAULT_SETTINGS.saveFolder).trim();
    const dir = this.settings.groupByChannel ? `${base}/${sanitizeFileName(detail.channel)}` : base;
    return { dir, filePath: normalizePath(`${dir}/${sanitizeFileName(detail.title)}.md`) };
  }

  async ensureFolder(folderPath) {
    const parts = normalizePath(folderPath).split('/').filter(Boolean);
    let cur = '';
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      const ex = this.app.vault.getAbstractFileByPath(cur);
      if (ex instanceof TFolder) continue;
      if (ex) throw new Error(`路径已被文件占用：${cur}`);
      await this.app.vault.createFolder(cur);
    }
  }

  async loadExistingNoteState(detail) {
    const { filePath } = this.getNotePath(detail);
    const ex = this.app.vault.getAbstractFileByPath(filePath);
    if (!(ex instanceof TFile)) return { thoughts: new Map(), transcript: { lang: '', lines: [] } };
    const text = await this.app.vault.read(ex);
    return { thoughts: parseSavedThoughts(text), transcript: parseSavedTranscript(text) };
  }

  async createNoteFromVideo(item) {
    const notice = new Notice('正在拉取 YouTube 视频详情与字幕...', 0);
    try {
      const detail = await this.yt.fetchVideoDetailAndStream(item.videoId, item);
      const local = await this.loadExistingNoteState(detail);
      notice.hide();
      await this.saveVideoNote(detail, detail.subtitles, local.thoughts, true);
    } catch (err) {
      notice.hide();
      new Notice(`保存失败：${err.message}`, 6000);
    }
  }

  async saveVideoNote(detail, subtitleRes, thoughtsByTime, openAfter = false) {
    const { dir, filePath } = this.getNotePath(detail);
    await this.ensureFolder(dir);
    const block = buildYtNoteBlock(subtitleRes, thoughtsByTime);

    const content = [
      '---',
      `date: ${formatDateYMD()}`,
      `source: ${detail.url}`,
      `videoId: "${detail.videoId}"`,
      `channel: "${String(detail.channel || '').replace(/"/g, '\\"')}"`,
      `cover: "${detail.cover || ''}"`,
      subtitleRes?.lang ? `subtitle_lang: "${subtitleRes.lang}"` : null,
      'tags:',
      '  - type/Note',
      '  - status/seed',
      '  - subject/english',
      '---',
      '',
      `# ${detail.title}`,
      '',
      `- 频道：${detail.channel}`,
      `- 链接：[前往 YouTube 观看](${detail.url})`,
      `- 时长：${formatDuration(detail.duration) || '未知'}`,
      '',
      detail.desc ? `## 视频简介\n\n${detail.desc.trim()}\n` : '',
      '## 观看想法与要点',
      '',
      '- ',
      '',
      '## Transcript',
      '',
      block,
      ''
    ].filter((x) => x !== null).join('\n');

    const ex = this.app.vault.getAbstractFileByPath(filePath);
    if (ex instanceof TFile) {
      const oldText = await this.app.vault.read(ex);
      checkYtNoteIdentity(oldText, detail);
      const merged = mergeYtNoteBlock(oldText, block);
      await this.app.vault.modify(ex, merged);
      new Notice(`✅ 已安全更新字幕区（保留手写正文）：${filePath}`);
    } else {
      await this.app.vault.create(filePath, content);
      new Notice(`✅ 已保存笔记：${filePath}`);
    }
    if (openAfter) await this.app.workspace.openLinkText(filePath, '', true);
    return true;
  }

  async callAiChat(messages, timeoutMs = 90 * 1000) {
    const baseUrl = (this.settings.cloudAsrBaseUrl || DEFAULT_SETTINGS.cloudAsrBaseUrl).trim().replace(/\/+$/, '');
    const apiKey = (this.settings.cloudAsrApiKey || DEFAULT_SETTINGS.cloudAsrApiKey).trim();
    const model = (this.settings.translateModel || DEFAULT_SETTINGS.translateModel).trim();
    if (!baseUrl) throw new Error('未配置 AI Base URL（设置页 AI 转写网关同源）');
    const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
    const timeoutPromise = new Promise((_, reject) => {
      const t = setTimeout(() => reject(new Error('AI 总结请求超时（90s）')), timeoutMs);
      if (t.unref) t.unref();
    });
    const resp = await Promise.race([
      requestUrl({
        url: endpoint,
        method: 'POST',
        throw: false,
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, temperature: 0.3, messages })
      }),
      timeoutPromise
    ]);
    if (resp.status < 200 || resp.status >= 300) {
      const detail = String(resp.text || '').slice(0, 120);
      if (resp.status === 404 && /knows no model/i.test(detail)) {
        throw new Error(`AI 模型「${model}」不可用 (404)，请在设置页改为 auto/glm-5.3-flash 或其他可用模型`);
      }
      if (resp.status === 429) {
        throw new Error(`AI 模型「${model}」额度受限 (429)，可在设置页切换为 auto/glm-5.3-flash 或 auto/glm-5.3`);
      }
      throw new Error(`AI 接口报错 (${resp.status})：${detail}`);
    }
    const content = String(resp.json?.choices?.[0]?.message?.content || '').trim();
    if (!content) throw new Error('AI 返回了空总结');
    return content.replace(/^```(?:markdown)?\s*/i, '').replace(/```\s*$/, '').trim();
  }

  async summarizeSubtitleWithAi(lines, meta = {}, onProgress = null) {
    const digest = buildSubtitleDigestText(lines, 12000);
    if (!digest) throw new Error('当前视频没有可用于总结的字幕');
    const titleLine = [
      `视频标题：${meta.title || '未知'}`,
      meta.channel ? `频道：${meta.channel}` : ''
    ].filter(Boolean).join('\n');
    const chunks = chunkDigestText(digest, 9000);
    const buildFinalMessages = (content, extra = '') => [
      {
        role: 'system',
        content: '你是视频学习笔记助手。根据带时间戳的字幕内容，输出简体中文学习总结。严格按以下 Markdown 结构输出，不要解释、不要代码块标记：\n### 核心摘要\n（3~5 句概括视频讲了什么、结论是什么）\n### 关键要点\n- [mm:ss] 要点（5~10 条，每条一句话并带时间戳）\n### 章节时间轴\n- [mm:ss] 章节名（3~8 个，按内容结构划分）'
      },
      { role: 'user', content: `${titleLine}\n\n${extra}\n\n字幕内容（时间戳 + 文本）：\n${content}`.trim() }
    ];
    if (chunks.length <= 1) {
      return await this.callAiChat(buildFinalMessages(digest));
    }
    const partials = [];
    for (let i = 0; i < chunks.length; i++) {
      onProgress?.(`分段提炼要点 ${i + 1} / ${chunks.length}...`);
      partials.push(await this.callAiChat([
        { role: 'system', content: '你是视频学习笔记助手。从下面的分段字幕中提炼 5~10 条带时间戳的关键要点，每条一句话，直接输出列表，不要解释。' },
        { role: 'user', content: `${titleLine}\n\n分段字幕：\n${chunks[i]}` }
      ]));
    }
    onProgress?.('正在合并分段要点为最终总结...');
    return await this.callAiChat(buildFinalMessages(partials.join('\n\n'), '以下是从完整视频各分段提炼出的要点，请合并去重后输出最终总结：'));
  }

  async writeAiSummaryToNote(detail, summaryMd) {
    const { filePath } = this.getNotePath(detail);
    const file = this.app.vault.getAbstractFileByPath(filePath);
    if (!(file instanceof TFile)) {
      throw new Error('笔记尚未创建，请先点击「保存笔记」再做 AI 总结');
    }
    const note = await this.app.vault.read(file);
    checkYtNoteIdentity(note, detail);
    const merged = mergeYtSummaryBlock(note, buildYtSummaryBlock(summaryMd));
    await this.app.vault.modify(file, merged);
    return filePath;
  }

  async transcribeYouTubeVideo(videoUrl, mode, lang, onProgress) {
    const { execFile, fs, os, path } = this.yt.getNodeMods();
    const cacheDir = path.join(os.homedir(), '.cache', 'obsidian-youtube-board');
    fs.mkdirSync(cacheDir, { recursive: true });
    const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const audioOut = path.join(cacheDir, `yt-${stamp}.mp3`);
    const chunkFiles = [];
    const runExec = (bin, args, timeout = 300000) =>
      new Promise((resolve, reject) => {
        execFile(bin, args, { timeout, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
          if (err) reject(new Error((stderr || err.message || '').trim().slice(-300)));
          else resolve(stdout || '');
        });
      });

    try {
      await runExec(this.yt.resolveYtDlpBin(), [
        ...this.yt.getBaseArgs(),
        '--js-runtimes', 'node',
        '-f', 'bestaudio',
        '-x', '--audio-format', 'mp3', '--audio-quality', '9',
        '-o', audioOut,
        videoUrl
      ]);
      if (mode === 'local') {
        const wavOut = path.join(cacheDir, `yt-${stamp}.wav`);
        const jsonBase = path.join(cacheDir, `yt-w-${stamp}`);
        chunkFiles.push(wavOut, `${jsonBase}.json`);
        onProgress({ text: '[2/2] 正在运行本地 whisper.cpp...', percent: 45 });
        await runExec('ffmpeg', ['-y', '-i', audioOut, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavOut]);
        await runExec(this.settings.whisperBinPath, ['-m', this.settings.whisperModelPath, '-f', wavOut, '-l', lang || 'auto', '-oj', '-of', jsonBase], 1800000);
        const raw = JSON.parse(fs.readFileSync(`${jsonBase}.json`, 'utf8'));
        const lines = (raw.transcription || []).map((s) => ({ from: Number(s.offsets.from || 0) / 1000, to: Number(s.offsets.to || 0) / 1000, content: String(s.text || '').trim() })).filter((l) => l.content);
        return { lang: 'local-whisper', langDoc: '本地 whisper.cpp', lines };
      }

      const CHUNK_SEC = 180;
      const pattern = path.join(cacheDir, `chunk-${stamp}-%03d.mp3`);
      await runExec('ffmpeg', ['-y', '-i', audioOut, '-f', 'segment', '-segment_time', String(CHUNK_SEC), '-c', 'copy', pattern]);
      const names = fs.readdirSync(cacheDir).filter((n) => n.startsWith(`chunk-${stamp}-`) && n.endsWith('.mp3')).sort();
      const files = names.map((n) => path.join(cacheDir, n));
      chunkFiles.push(...files);
      const total = files.length;
      const results = new Array(total);
      let done = 0;
      let next = 0;
      onProgress({ text: `[2/2] 音频已切片（共 ${total} 段），开始 AI 转写...`, percent: 25 });
      const worker = async () => {
        while (true) {
          const i = next++;
          if (i >= total) break;
          let res = null;
          let lastErr = null;
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              res = await this.callCloudAsr(fs, path, files[i], lang, i * CHUNK_SEC, CHUNK_SEC);
              break;
            } catch (err) {
              lastErr = err;
              const retryable = /超时|ECONNRESET|ETIMEDOUT|network|500|502|503|504/i.test(String(err?.message || err));
              if (attempt === 0 && retryable) {
                onProgress({ text: `[2/2] 第 ${i + 1} 段网络波动，正在自动重试...`, percent: 25 + Math.round((done / total) * 70) });
                continue;
              }
              throw err;
            }
          }
          if (!res && lastErr) throw lastErr;
          results[i] = res;
          done++;
          onProgress({ text: `[2/2] AI 转写进度：已完成 ${done} / ${total} 段`, percent: 25 + Math.round((done / total) * 70) });
        }
      };
      await Promise.all(Array.from({ length: Math.min(2, total) }, () => worker()));
      const lines = [];
      for (const r of results) if (r?.lines) lines.push(...r.lines);
      return { lang: 'cloud-whisper', langDoc: `云端 AI (${this.settings.cloudAsrModel})`, lines };
    } finally {
      for (const f of [audioOut, ...chunkFiles]) {
        try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (_) {}
      }
    }
  }

  async callCloudAsr(fs, path, filePath, lang, offsetSec, chunkDurSec) {
    const baseUrl = (this.settings.cloudAsrBaseUrl || '').trim().replace(/\/+$/, '');
    const apiKey = (this.settings.cloudAsrApiKey || '').trim();
    const model = (this.settings.cloudAsrModel || '').trim();
    if (!baseUrl) throw new Error('请先在设置页填写 AI 转写 Base URL');
    if (!apiKey) throw new Error('请先在设置页填写 AI 转写 API Key');
    if (!model) throw new Error('请先在设置页填写 AI 转写模型名');
    const endpoint = baseUrl.endsWith('/audio/transcriptions') ? baseUrl : `${baseUrl}/audio/transcriptions`;
    const boundary = `----YtBoardBoundary${Date.now().toString(16)}`;
    const chunks = [];
    const push = (k, v) => chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
    push('model', model);
    push('response_format', 'verbose_json');
    if (lang && lang !== 'auto') push('language', lang);
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${path.basename(filePath)}"\r\nContent-Type: audio/mpeg\r\n\r\n`));
    chunks.push(fs.readFileSync(filePath));
    chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));
    const body = Buffer.concat(chunks);
    const timeoutPromise = new Promise((_, reject) => {
      const t = setTimeout(() => reject(new Error('单段 AI 转写超时（90s）')), 90 * 1000);
      if (t.unref) t.unref();
    });
    const resp = await Promise.race([
      requestUrl({
        url: endpoint,
        method: 'POST',
        throw: false,
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body: body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
      }),
      timeoutPromise
    ]);
    if (resp.status < 200 || resp.status >= 300) throw new Error(`云端转写失败 (${resp.status})`);
    const data = resp.json || {};
    if (Array.isArray(data.segments) && data.segments.length) {
      return { lines: data.segments.map((s) => ({ from: offsetSec + Number(s.start || 0), to: offsetSec + Number(s.end || 0), content: String(s.text || '').trim() })).filter((l) => l.content) };
    }
    const parts = String(data.text || '').split(/(?<=[。！？!?.;;\n])/).map((s) => s.trim()).filter(Boolean);
    const totalChars = parts.reduce((a, s) => a + s.length, 0) || 1;
    let cur = offsetSec;
    return {
      lines: parts.map((text) => {
        const span = Math.max(1.5, (text.length / totalChars) * chunkDurSec);
        const from = cur; cur += span;
        return { from, to: cur, content: text };
      })
    };
  }

  async translateSubtitleLines(lines, onProgress) {
    const baseUrl = (this.settings.cloudAsrBaseUrl || '').trim().replace(/\/+$/, '');
    const apiKey = (this.settings.cloudAsrApiKey || '').trim();
    const model = (this.settings.translateModel || DEFAULT_SETTINGS.translateModel).trim();
    const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
    const BATCH = 40;
    const totalBatches = Math.ceil(lines.length / BATCH);
    const out = new Array(lines.length).fill('');

    for (let b = 0; b < totalBatches; b++) {
      const start = b * BATCH;
      const slice = lines.slice(start, start + BATCH);
      const numbered = slice.map((l, idx) => `${idx + 1}. ${l.content}`).join('\n');
      onProgress({
        text: `正在翻译第 ${b + 1} / ${totalBatches} 批字幕...`,
        percent: Math.round((b / totalBatches) * 90) + 5
      });

      const timeoutPromise = new Promise((_, reject) => {
        const t = setTimeout(() => reject(new Error('字幕翻译超时（90s）')), 90 * 1000);
        if (t.unref) t.unref();
      });
      const resp = await Promise.race([
        requestUrl({
          url: endpoint,
          method: 'POST',
          throw: false,
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model,
            temperature: 0.2,
            messages: [
              {
                role: 'system',
                content: '你是专业字幕翻译员。把用户提供的编号字幕逐条翻译为自然、简洁的简体中文。严格按相同的「编号. 中文译文」格式每行输出一条，不要添加任何解释、前言或多余空行。'
              },
              { role: 'user', content: numbered }
            ]
          })
        }),
        timeoutPromise
      ]);
      if (resp.status < 200 || resp.status >= 300) {
        throw new Error(`翻译接口报错 (${resp.status})：${String(resp.text || '').slice(0, 120)}`);
      }
      const content = String(resp.json?.choices?.[0]?.message?.content || '').trim();
      const rawLines = content.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      for (const line of rawLines) {
        const m = line.match(/^(\d+)[\.\、\)\]]\s*(.+)$/);
        if (m) {
          const idx = Number(m[1]) - 1;
          if (idx >= 0 && idx < slice.length) out[start + idx] = m[2].trim();
        }
      }
    }
    onProgress({ text: '翻译完成', percent: 100 });
    return out;
  }

  async rerankDailyWithAi(candidates, view, limit = 16) {
    const baseUrl = (this.settings.cloudAsrBaseUrl || DEFAULT_SETTINGS.cloudAsrBaseUrl).trim().replace(/\/+$/, '');
    const apiKey = (this.settings.cloudAsrApiKey || DEFAULT_SETTINGS.cloudAsrApiKey).trim();
    const model = (this.settings.translateModel || DEFAULT_SETTINGS.translateModel).trim();
    const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
    const pool = candidates.slice(0, 32);
    const savedChannels = [...new Set((view.localNotes || []).map((n) => n.channel).filter(Boolean))].slice(0, 12);
    const likedTitles = (view.itemsByTab?.get('liked') || []).map((x) => x.title).slice(0, 8);
    const watchLaterTitles = (view.itemsByTab?.get('watchlater') || []).map((x) => x.title).slice(0, 8);
    const blocked = (this.settings.dailyBlockedChannels || []).slice(-20);

    const profileText = [
      `关注主题：${this.settings.dailyTopics || DEFAULT_SETTINGS.dailyTopics}`,
      savedChannels.length ? `已入库笔记频道：${savedChannels.join('、')}` : '',
      likedTitles.length ? `近期点赞：${likedTitles.join('；')}` : '',
      watchLaterTitles.length ? `稍后再看：${watchLaterTitles.join('；')}` : '',
      blocked.length ? `已屏蔽频道：${blocked.join('、')}` : ''
    ].filter(Boolean).join('\n');

    const listText = pool.map((c, idx) =>
      `${idx + 1}. [${c.videoId}] ${c.title} | 频道:${c.channel} | ${formatDuration(c.duration)} | 来源:${c.badge || ''}`
    ).join('\n');

    try {
      const resp = await requestUrl({
        url: endpoint,
        method: 'POST',
        throw: false,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model,
          temperature: 0.2,
          messages: [
            {
              role: 'system',
              content: `你是用户的个人 YouTube 策展编辑。根据用户兴趣画像，从候选列表中精选最多 ${limit} 条最值得看的高干货长视频，按推荐顺序返回。严格只输出 JSON 数组，不要任何 Markdown 代码块或多余解释。每项格式：{"id":"videoId","reason":"15字以内中文推荐理由"}。`
            },
            {
              role: 'user',
              content: `用户画像：\n${profileText}\n\n候选视频：\n${listText}`
            }
          ]
        })
      });
      if (resp.status < 200 || resp.status >= 300) return pool.slice(0, limit);
      let raw = String(resp.json?.choices?.[0]?.message?.content || '').trim();
      raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
      const s = raw.indexOf('[');
      const e = raw.lastIndexOf(']');
      if (s === -1 || e === -1) return pool.slice(0, limit);
      const picked = JSON.parse(raw.slice(s, e + 1));
      if (!Array.isArray(picked) || !picked.length) return pool.slice(0, limit);
      const byId = new Map(pool.map((c) => [c.videoId, c]));
      const out = [];
      const used = new Set();
      for (const p of picked) {
        const id = String(p?.id || '').trim();
        if (!id || used.has(id) || !byId.has(id)) continue;
        used.add(id);
        out.push({
          ...byId.get(id),
          recommendReason: String(p?.reason || '').trim().slice(0, 22)
        });
        if (out.length >= limit) break;
      }
      for (const c of pool) {
        if (out.length >= limit) break;
        if (!used.has(c.videoId)) out.push(c);
      }
      return out;
    } catch (_) {
      return pool.slice(0, limit);
    }
  }
}

class YouTubeBoardSettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'YouTube Board 设置' });

    new Setting(containerEl)
      .setName('浏览器 Cookie 来源')
      .setDesc('选「自动检测」会依次检查本机已登录 YouTube 的 Chrome / Chromium / Edge / Firefox。')
      .addDropdown((dd) =>
        dd
          .addOption('auto', '自动检测（推荐）')
          .addOption('chrome', 'Google Chrome')
          .addOption('chromium', 'Chromium')
          .addOption('edge', 'Microsoft Edge')
          .addOption('firefox', 'Firefox')
          .addOption('file', '手动指定 cookies.txt')
          .setValue(this.plugin.settings.browser)
          .onChange(async (val) => {
            this.plugin.settings.browser = val;
            this.plugin.yt.detectedBrowser = '';
            await this.plugin.saveSettings();
            this.display();
          })
      );

    if (this.plugin.settings.browser === 'file') {
      new Setting(containerEl)
        .setName('cookies.txt 文件路径')
        .addText((t) => t.setValue(this.plugin.settings.cookiesFilePath || '').onChange(async (v) => { this.plugin.settings.cookiesFilePath = v.trim(); await this.plugin.saveSettings(); }));
    }

    new Setting(containerEl)
      .setName('检测浏览器登录状态')
      .addButton((btn) => btn.setButtonText('立即检测').setCta().onClick(async () => {
        const res = await this.plugin.yt.detectLoggedInBrowser();
        new Notice(res.ok ? `✅ ${res.message}` : `⚠️ ${res.message}`, 6000);
      }));

    new Setting(containerEl)
      .setName('HTTP/HTTPS 代理')
      .setDesc('国内访问 YouTube 需要代理，例如 http://127.0.0.1:7897')
      .addText((t) => t.setValue(this.plugin.settings.proxy || '').onChange(async (v) => { this.plugin.settings.proxy = v.trim(); await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('笔记保存目录')
      .addText((t) => t.setValue(this.plugin.settings.saveFolder || '').onChange(async (v) => { this.plugin.settings.saveFolder = v.trim() || DEFAULT_SETTINGS.saveFolder; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('按频道创建子目录')
      .setDesc('开启后保存到「保存目录/<频道名>/<视频标题>.md」')
      .addToggle((tg) => tg.setValue(Boolean(this.plugin.settings.groupByChannel)).onChange(async (v) => { this.plugin.settings.groupByChannel = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('默认打开的 Tab')
      .addDropdown((dd) =>
        dd
          .addOption('daily', '每日推荐')
          .addOption('watchlater', '稍后再看')
          .addOption('history', '历史记录')
          .addOption('liked', '已赞视频')
          .addOption('subscriptions', '订阅动态')
          .addOption('stats', '统计与本地')
          .setValue(this.plugin.settings.defaultTab || 'daily')
          .onChange(async (val) => {
            this.plugin.settings.defaultTab = val;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('每页拉取视频数')
      .addSlider((slider) =>
        slider
          .setLimits(12, 48, 4)
          .setValue(Number(this.plugin.settings.pageSize || 24))
          .setDynamicTooltip()
          .onChange(async (val) => {
            this.plugin.settings.pageSize = val;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('管理每日推荐屏蔽清单')
      .setDesc(`当前已屏蔽 ${(this.plugin.settings.dailyBlockedChannels || []).length} 个频道、${(this.plugin.settings.dailyBlockedIds || []).length} 个视频。`)
      .addButton((btn) =>
        btn.setButtonText('打开管理').onClick(() => {
          new YouTubeBlockedModal(this.app, this.plugin, () => this.display()).open();
        })
      );

    new Setting(containerEl)
      .setName('每日推荐兴趣主题')
      .setDesc('多个主题用英文或中文逗号分隔，会与 YouTube 个性化首页推荐混排')
      .addTextArea((t) => t.setValue(this.plugin.settings.dailyTopics || DEFAULT_SETTINGS.dailyTopics).onChange(async (v) => { this.plugin.settings.dailyTopics = v.trim() || DEFAULT_SETTINGS.dailyTopics; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('每日推荐开启 AI 精排与推荐理由')
      .setDesc('默认复用本机 Magpie 零成本文本组 auto/glm-5.3-flash，失败自动回退')
      .addToggle((tg) => tg.setValue(Boolean(this.plugin.settings.dailyAiRerank)).onChange(async (v) => { this.plugin.settings.dailyAiRerank = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('AI 转写网关 Base URL（默认本机 Magpie）')
      .addText((t) => t.setValue(this.plugin.settings.cloudAsrBaseUrl || '').onChange(async (v) => { this.plugin.settings.cloudAsrBaseUrl = v.trim(); await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('AI 转写模型名')
      .addText((t) => t.setValue(this.plugin.settings.cloudAsrModel || '').onChange(async (v) => { this.plugin.settings.cloudAsrModel = v.trim(); await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName('字幕 AI 翻译模型名')
      .setDesc('默认复用 Magpie 零成本文本组 auto/glm-5.3-flash（兼用于 AI 总结与每日推荐精排）')
      .addText((t) => t.setValue(this.plugin.settings.translateModel || DEFAULT_SETTINGS.translateModel).onChange(async (v) => { this.plugin.settings.translateModel = v.trim() || DEFAULT_SETTINGS.translateModel; await this.plugin.saveSettings(); }));
  }
}

module.exports = YouTubeBoardPlugin;
module.exports.default = YouTubeBoardPlugin;
