const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

const extractFn = (name) => {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing function ${name}`);
  const endCandidates = [
    source.indexOf('\nfunction ', start + 1),
    source.indexOf('\nclass ', start + 1),
    source.indexOf('\nconst ', start + 1)
  ].filter((i) => i > start);
  return source.slice(start, endCandidates.length ? Math.min(...endCandidates) : source.length);
};

const helpers = new Function(
  [
    extractFn('sanitizeFileName'),
    extractFn('formatDuration'),
    extractFn('formatDateYMD'),
    extractFn('formatSrtTimestamp'),
    extractFn('buildSrtFromLines'),
    extractFn('parseSavedThoughts'),
    extractFn('ytBlockFingerprint'),
    extractFn('checkYtNoteIdentity'),
    extractFn('buildYtNoteBlock'),
    extractFn('mergeYtNoteBlock'),
    extractFn('parseSavedTranscript'),
    'return { sanitizeFileName, formatDuration, formatDateYMD, formatSrtTimestamp, buildSrtFromLines, parseSavedThoughts, ytBlockFingerprint, checkYtNoteIdentity, buildYtNoteBlock, mergeYtNoteBlock, parseSavedTranscript };'
  ].join('\n')
)();

const pluginSlice = source.slice(source.indexOf('class YouTubeBoardPlugin '), source.indexOf('class YouTubeBoardSettingTab '));
const YouTubePlugin = new Function(
  'Plugin', 'TFile', 'TFolder', 'Notice', 'addIcon', 'normalizePath', 'requestUrl',
  'VIEW_TYPE_YT_BOARD', 'VIEW_TYPE_YT_PLAYER', 'ICON_YT_BOARD', 'SVG_YT_BOARD', 'DEFAULT_SETTINGS',
  'YouTubeClient', 'YouTubeBoardView', 'YouTubePlayerView', 'formatDateYMD', 'formatDuration',
  'sanitizeFileName', 'parseSavedThoughts', 'parseSavedTranscript',
  pluginSlice + '; return YouTubeBoardPlugin;'
)(
  class {}, class {}, class {}, class {}, () => {}, (p) => String(p).replace(/\\/g, '/'), async () => ({}),
  'youtube-board-view', 'youtube-player-view', 'youtube-board-icon', '',
  { saveFolder: '20 认知线/04 摄取源/08 YouTube视频', groupByChannel: true },
  class {}, class {}, class {},
  helpers.formatDateYMD, helpers.formatDuration, helpers.sanitizeFileName,
  helpers.parseSavedThoughts, helpers.parseSavedTranscript
);

test('sanitizeFileName strips forbidden path characters', () => {
  assert.equal(helpers.sanitizeFileName('a/b:c*d?e"f<g>h|i#j^k[l]m'), 'abcdefghijklm');
  assert.equal(helpers.sanitizeFileName('   '), 'untitled-video');
});

test('formatDuration formats seconds and hours correctly', () => {
  assert.equal(helpers.formatDuration(65), '1:05');
  assert.equal(helpers.formatDuration(3661), '1:01:01');
  assert.equal(helpers.formatDuration(-5), '');
});

test('parseSavedThoughts and parseSavedTranscript extract saved anchors', () => {
  const md = [
    '---',
    'subtitle_lang: "en+zh"',
    '---',
    '## Transcript',
    '',
    '**0:00** · Hello world｜你好世界',
    '',
    '> 💭 我的想法：开场很清晰',
    '> 第二行补充',
    '',
    '**1:05** · Next line'
  ].join('\n');
  const thoughts = helpers.parseSavedThoughts(md);
  assert.equal(thoughts.get('0:00'), '开场很清晰\n第二行补充');
  const transcript = helpers.parseSavedTranscript(md);
  assert.equal(transcript.lang, 'en+zh');
  assert.equal(transcript.lines.length, 2);
  assert.equal(transcript.lines[1].from, 65);
});

test('watch progress tracks todo, doing and completed states', async () => {
  const p = new YouTubePlugin();
  p.settings = { watchProgressById: {} };
  p.saveSettings = async () => {};
  assert.equal(p.getWatchState('abc12345678', 600).completed, false);
  await p.updateWatchProgress('abc12345678', 180, 600, null);
  assert.equal(p.getWatchState('abc12345678', 600).percent, 30);
  await p.updateWatchProgress('abc12345678', 550, 600, null);
  assert.equal(p.getWatchState('abc12345678', 600).completed, true);
  assert.equal(p.getWatchState('abc12345678', 600).percent, 100);
});

test('managed note block preserves handwritten body, orphan thoughts and rejects mismatched videoId', () => {
  const b1 = helpers.buildYtNoteBlock(
    { lines: [{ from: 0, content: 'Intro' }, { from: 60, content: 'Main' }] },
    new Map([['0:00', '开场思考'], ['9:99', '旧时间点想法']])
  );
  assert.match(b1, /\*\*0:00\*\* · Intro/);
  assert.match(b1, /开场思考/);
  assert.match(b1, /原时间点未匹配的想法/);
  assert.match(b1, /9:99/);

  const original = `---\nvideoId: "vidAAA11111"\n---\n\n# My Note\n\n手写要点不可丢\n\n## Transcript\n\n${b1}\n\n## 我的总结\n\n保留总结\n`;
  helpers.checkYtNoteIdentity(original, { videoId: 'vidAAA11111' });
  assert.throws(() => helpers.checkYtNoteIdentity(original, { videoId: 'vidBBB22222' }), /另一视频/);

  const b2 = helpers.buildYtNoteBlock({ lines: [{ from: 0, content: 'Updated Intro' }] }, new Map());
  const merged = helpers.mergeYtNoteBlock(original, b2);
  assert.match(merged, /手写要点不可丢/);
  assert.match(merged, /保留总结/);
  assert.match(merged, /Updated Intro/);

  const handEdited = original.replace('Intro', 'HandEditedIntro');
  assert.throws(() => helpers.mergeYtNoteBlock(handEdited, b2), /手改/);
});

test('formatSrtTimestamp and buildSrtFromLines export valid bilingual SRT', () => {
  assert.equal(helpers.formatSrtTimestamp(0), '00:00:00,000');
  assert.equal(helpers.formatSrtTimestamp(125.678), '00:02:05,678');
  const srt = helpers.buildSrtFromLines([
    { from: 0, to: 2.2, content: 'Hello｜你好' },
    { from: 2.5, to: 2.5, content: 'World｜世界' }
  ]);
  assert.match(srt, /1\n00:00:00,000 --> 00:00:02,200\nHello｜你好/);
  assert.match(srt, /2\n00:00:02,500 --> 00:00:05,000\nWorld｜世界/);
});
