/** Markdown 渲染回归：强调类正则不得咬进自己刚造出来的标签属性。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderMarkdown } from '../public/markdown.js';

test('markdown: 链接/图片属性里的强调标记不会被渲染成标签', () => {
  const link = renderMarkdown('看 [文档](https://example.com/_draft_/~~v2~~) 就懂');
  assert.match(link, /<a href="https:\/\/example\.com\/_draft_\/~~v2~~"/, link);
  assert.doesNotMatch(link, /<em>|<del>/);

  const img = renderMarkdown('![_alt_ 图](https://example.com/a_b_c.png)');
  assert.match(img, /alt="_alt_ 图"/, img);
  assert.match(img, /src="https:\/\/example\.com\/a_b_c\.png"/, img);
  assert.doesNotMatch(img, /<em>/);
});

test('markdown: 公式占位符不会被标签占位符吞掉（同一行里同时出现链接与公式）', () => {
  const html = renderMarkdown('见 [文档](https://example.com/a_b) 与 $x^2$ 两者');
  assert.match(html, /<a href="https:\/\/example\.com\/a_b"/, html);
  assert.match(html, /class="math/, html);
  assert.doesNotMatch(html, /\u0001|\u0002/, JSON.stringify(html));
});

test('markdown: 正文里的强调照常生效', () => {
  const html = renderMarkdown('这是 **粗** 和 _斜_ 还有 ~~删除~~');
  assert.match(html, /<strong>粗<\/strong>/);
  assert.match(html, /<em>斜<\/em>/);
  assert.match(html, /<del>删除<\/del>/);
});
