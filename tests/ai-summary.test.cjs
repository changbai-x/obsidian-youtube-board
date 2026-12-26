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
    source.indexOf('\nconst YT_SUMMARY_START', start + 1)
  ].filter((i) => i > start);
  return source.slice(start, endCandidates.length ? Math.min(...endCandidates) : source.length);
};

const helperSource = [extractFn('formatDuration'), extractFn('buildSubtitleDigestText'), extractFn('chunkDigestText'), extractFn('buildYtSummaryBlock'), extractFn('mergeYtSummaryBlock')].join('\n');
const helpers = new Function(
  `${helperSource}\nconst YT_SUMMARY_START = '<!-- yt-summary:start -->';\nconst YT_SUMMARY_END = '<!-- yt-summary:end -->';\nreturn { buildSubtitleDigestText, chunkDigestText, buildYtSummaryBlock, mergeYtSummaryBlock };`
)();

const SAMPLE_NOTE = [
  '---',
  'videoId: "vidAAA11111"',
  '---',
  '',
  '# 视频笔记',
  '',
  '- 频道：某频道',
  '',
  '## 观看想法与要点',
  '',
  '- 我的手写想法不能丢',
  '',
  '## Transcript',
  '',
  '**0:00** · 内容'
].join('\n');

test('buildSubtitleDigestText compresses and samples long subtitle lists', () => {
  const digest = helpers.buildSubtitleDigestText([
    { from: 0, content: '第一句' },
    { from: 30, content: '第二句' },
    { from: 65, content: '第三句' }
  ]);
  assert.match(digest, /\[0:00\] 第一句/);
  assert.match(digest, /\[1:05\] 第三句/);
  const big = Array.from({ length: 10 }, (_, i) => ({ from: i * 10, content: '字'.repeat(5000) + `#${i}` }));
  const sampled = helpers.buildSubtitleDigestText(big, 12000);
  assert.ok(sampled.length <= 12500, `sampled length ${sampled.length}`);
  assert.match(sampled, /#0/);
  assert.match(sampled, /#9/);
  assert.equal(helpers.buildSubtitleDigestText([]), '');
});

test('chunkDigestText splits by row boundary without exceeding chunk size', () => {
  const rows = Array.from({ length: 30 }, (_, i) => `[0:${String(i).padStart(2, '0')}] ${'字'.repeat(600)}`);
  const chunks = helpers.chunkDigestText(rows.join('\n'), 4000);
  assert.ok(chunks.length >= 5, `chunks ${chunks.length}`);
  for (const c of chunks) {
    assert.ok(c.length <= 4700, `chunk too long: ${c.length}`);
  }
  assert.equal(helpers.chunkDigestText('', 100).length, 0);
});

test('mergeYtSummaryBlock inserts once, replaces on re-run and preserves handwriting', () => {
  const block = helpers.buildYtSummaryBlock('### 核心摘要\n\n这是摘要。');
  const v1 = helpers.mergeYtSummaryBlock(SAMPLE_NOTE, block);
  assert.match(v1, /我的手写想法不能丢/);
  assert.match(v1, /这是摘要。/);
  assert.match(v1, /## Transcript/);

  const block2 = helpers.buildYtSummaryBlock('### 核心摘要\n\n第二版总结。');
  const v2 = helpers.mergeYtSummaryBlock(v1, block2);
  assert.doesNotMatch(v2, /这是摘要。/);
  assert.match(v2, /第二版总结。/);
  assert.equal((v2.match(/yt-summary:start/g) || []).length, 1);
  assert.match(v2, /我的手写想法不能丢/);
});

test('mergeYtSummaryBlock refuses notes missing the thoughts section', () => {
  const badNote = SAMPLE_NOTE.replace('## 观看想法与要点', '## 我的想法区');
  assert.throws(() => helpers.mergeYtSummaryBlock(badNote, helpers.buildYtSummaryBlock('x')), /观看想法与要点/);
});
