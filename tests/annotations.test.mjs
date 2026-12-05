import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderMarkdownWithCitations } from '../public/markdown.js';
import { stripMarkdownNoise } from '../public/references.js';

const cite = (url, start_index, end_index, title = '') => ({
  type: 'url_citation',
  url_citation: { url, title, start_index, end_index },
});

test('annotations: 同落点多条引用按首次出现序正序排列 [1][2][3]', () => {
  const raw = '- **Node.js 26.x** 已发布。\n- **Python 3.15** 已发布。';
  const line1End = Array.from('- **Node.js 26.x** 已发布').length; // 「已发布」之后，「。」之前
  const anns = [
    cite('https://one.example.com', 0, line1End, '一'),
    cite('https://two.example.com', 0, line1End, '二'),
    cite('https://three.example.com', 0, line1End, '三'),
  ];
  const { html, sources } = renderMarkdownWithCitations(raw, anns);
  assert.equal(sources.length, 3);
  assert.match(
    html,
    /已发布<sup class="cite" data-cite="1"[^>]*>1<\/sup><sup class="cite" data-cite="2"[^>]*>2<\/sup><sup class="cite" data-cite="3"[^>]*>3<\/sup>。/,
    html,
  );
});

test('annotations: emoji 代理对、长 URL (>400 字符) 与行内数学公式不丢角标不偏移', () => {
  const longUrl = 'https://example.com/' + 'a'.repeat(420);
  const part1 = `🚀 详情见 [官方文档](${longUrl}) 与公式 $E = \\alpha + \\beta$`;
  const part2 = ' 这里是核心结论。';
  const raw = part1 + part2;
  const endFormula = Array.from(part1).length;
  const endTail = Array.from(raw).length - 1; // 「核心结论」后、「。」前
  const { html } = renderMarkdownWithCitations(raw, [
    cite('https://math.example.com', 0, endFormula, '公式来源'),
    cite('https://tail.example.com', endFormula, endTail, '结论来源'),
  ]);
  assert.match(html, /\$E = \\alpha \+ \\beta\$(?:<\/code>)?<sup class="cite" data-cite="1"[^>]*>1<\/sup>/, html);
  assert.match(html, /这里是核心结论<sup class="cite" data-cite="2"[^>]*>2<\/sup>。/, html);
});

test('annotations: 重复短语、Markdown 链接内 URL 与裸 URL 不漂移', () => {
  const raw = '性能提升明显。详情见 [发布日志](https://nodejs.org/en/about/previous-releases) 性能提升明显。\n参考 https://python.org/doc/';
  const firstEnd = Array.from('性能提升明显').length;
  const linkEnd = Array.from('性能提升明显。详情见 [发布日志](https://nodejs.org/en/about/previous-').length;
  const bareEnd = Array.from(raw).length;
  const { html } = renderMarkdownWithCitations(raw, [
    cite('https://a.example.com', 0, firstEnd),
    cite('https://b.example.com', firstEnd, linkEnd),
    cite('https://c.example.com', linkEnd, bareEnd),
  ]);
  // 第一处必须在句号前、第二处落回 </a > 后面、第三处落在裸 URL <a> 之后
  assert.match(html, /^<p>性能提升明显<sup class="cite" data-cite="1"[^>]*>1<\/sup>。详情见 <a href="https:\/\/nodejs\.org\/en\/about\/previous-releases"[^>]*>发布日志<\/a><sup class="cite" data-cite="2"[^>]*>2<\/sup> 性能提升明显。/, html);
  assert.match(html, /<a href="https:\/\/python\.org\/doc\/"[^>]*>https:\/\/python\.org\/doc\/<\/a><sup class="cite" data-cite="3"[^>]*>3<\/sup><\/p>$/, html);
});

test('annotations: 表格竖线与换行符对齐、块级数学公式及代码块边界保护', () => {
  const raw = [
    '| 项 | 值 |',
    '| :--- | :--- |',
    '| 延迟 | 12ms |',
    '',
    '$$\nx^2 + y^2 = z^2\n$$',
    '',
    '```js\nconst code = 1;\n```',
    '',
    '末尾说明\n',
  ].join('\n');
  const rowEnd = Array.from('| 项 | 值 |\n| :--- | :--- |\n| 延迟 | 12ms |').length;
  const mathEnd = Array.from('| 项 | 值 |\n| :--- | :--- |\n| 延迟 | 12ms |\n\n$$\nx^2 + y^2 = z^2\n$$').length;
  const codeMid = Array.from('| 项 | 值 |\n| :--- | :--- |\n| 延迟 | 12ms |\n\n$$\nx^2 + y^2 = z^2\n$$\n\n```js\nconst code').length;
  const tailEnd = Array.from(raw).length; // 包含末尾 \n
  const { html } = renderMarkdownWithCitations(raw, [
    cite('https://table.example.com', 0, rowEnd),
    cite('https://math.example.com', rowEnd, mathEnd),
    cite('https://code.example.com', mathEnd, codeMid),
    cite('https://tail.example.com', codeMid, tailEnd),
  ]);
  assert.match(html, /<td>12ms<sup class="cite" data-cite="1"[^>]*>1<\/sup><\/td>/, html);
  assert.match(html, /class="math[\s\S]*?<sup class="cite" data-cite="2"[^>]*>2<\/sup>/, html);
  const codePre = html.match(/<pre>[\s\S]*?<\/pre>/)?.[0] || '';
  assert.ok(codePre.includes('const'), html);
  assert.doesNotMatch(codePre, /<sup class="cite"/, '代码块内禁止注入角标');
  assert.match(html, /<p>末尾说明<sup class="cite" data-cite="4"[^>]*>4<\/sup><\/p>/, html);
});

test('annotations: 模型正文里的私用区伪造字符无法注入角标标签', () => {
  const forged = '正文\uE000C:0\uE001结尾';
  const { html } = renderMarkdownWithCitations(forged, [
    cite('https://safe.example.com', 0, 2),
  ]);
  const matches = html.match(/<sup class="cite"/g) || [];
  assert.equal(matches.length, 1);
  assert.match(html, /正文<sup class="cite" data-cite="1"[^>]*>1<\/sup>/);
});

test('references: stripMarkdownNoise 清理上一句残留的句号与列表短横', () => {
  assert.equal(stripMarkdownNoise('。\n- **Python 3.15** 发布'), 'Python 3.15 发布');
});
