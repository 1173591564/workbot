import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractRefs, extractSessionRefs, parseInlineRefs } from '../public/references.js';

test('annotations 编号 = url 首次出现顺序，重复合并', () => {
  const node = {
    role: 'assistant',
    content: 'abcdefgh',
    annotations: [
      { type: 'url_citation', url_citation: { url: 'https://a.com/1', title: 'A', start_index: 0, end_index: 2 } },
      { type: 'url_citation', url_citation: { url: 'https://b.com/2', title: 'B', start_index: 2, end_index: 4 } },
      { type: 'url_citation', url_citation: { url: 'https://a.com/1', title: 'A', start_index: 4, end_index: 6 } },
    ],
  };
  const refs = extractRefs(node);
  assert.equal(refs.length, 2);
  assert.equal(refs[0].num, 1);
  assert.equal(refs[0].url, 'https://a.com/1');
  assert.equal(refs[1].num, 2);
  assert.equal(refs[0].context, 'ab', '位置化上下文是被引用片段本身');
});

test('annotations 与工具快照按 url 回填 snippet', () => {
  const node = {
    role: 'assistant',
    content: 'x',
    annotations: [
      { type: 'url_citation', url_citation: { url: 'https://a.com/1', title: '', start_index: 0, end_index: 1 } },
    ],
    tools: [{ tool: 'search_web', items: [{ url: 'https://a.com/1', title: '搜索标题', snippet: '快照摘要' }] }],
  };
  const refs = extractRefs(node);
  assert.equal(refs[0].snippet, '快照摘要');
  assert.equal(refs[0].title, '搜索标题', 'annotation 没标题时回填搜索标题');
});

test('深度正文内联链接：markdown 链接带文本标题，裸 URL 收尾标点剥离', () => {
  const content = '据报道[科技日报](https://stdaily.com/a)证实了这一点。\n来源：诺贝尔奖官网 https://www.nobelprize.org/x。\n重复 https://stdaily.com/a 不再出现';
  const refs = parseInlineRefs(content);
  assert.equal(refs.length, 2);
  assert.equal(refs[0].url, 'https://stdaily.com/a');
  assert.equal(refs[0].title, '科技日报');
  assert.equal(refs[1].url, 'https://www.nobelprize.org/x', '中文句号不能黏在 url 尾巴上');
  assert.equal(refs[1].title, '');
  assert.ok(refs[1].context.includes('来源：诺贝尔奖官网') || refs[1].context.includes('来源'), `上下文要有所在行: ${refs[1].context}`);
});

test('深度节点无 annotations 时退到内联解析；user 消息不提取', () => {
  const deepNode = { role: 'assistant', content: '看 https://a.com/x 这里' };
  assert.equal(extractRefs(deepNode).length, 1);
  assert.equal(extractRefs({ role: 'user', content: 'https://a.com/x' }).length, 0);
});

test('会话级分组按消息顺序，无引用的消息不占位', () => {
  const messages = [
    { id: 'u1', role: 'user', content: 'q' },
    { id: 'a1', role: 'assistant', content: '无引用回答' },
    { id: 'a2', role: 'assistant', content: '参考 https://a.com/1 与 https://b.com/2' },
  ];
  const groups = extractSessionRefs(messages);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].nodeId, 'a2');
  assert.equal(groups[0].refs.length, 2);
});

test('markdown 图片语法不被当成引用链接', () => {
  const refs = parseInlineRefs('![截图](https://a.com/img.png) 正文 [真引用](https://b.com/x)');
  assert.equal(refs.length, 1);
  assert.equal(refs[0].url, 'https://b.com/x');
});
