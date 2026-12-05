import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startChatbot, startFakeHermes } from './helpers.mjs';

/* 树完整性回归：回退的后代闭包删除。
   构造：U1→A1 主干上,A1 下挂两条用户分叉 U2(旧分支) 与 U2x(当前分支)。
   当前路径 U1→A1→U2x→A2x。对 U1 回退时,旧分支 U2/A2 的 parentId 链
   经过被删的 A1——不闭包删除就会成为永久孤儿。 */
const TREE = {
  sessions: [{
    id: 'tree-test',
    title: '分叉树',
    model: 'deepseek-flash',
    createdAt: 1,
    updatedAt: 2,
    leafId: 'a2x',
    hermesId: 'cb-tree-test',   // 转深度后的会话——rewind 端点要求
    nodes: [
      { id: 'u1', parentId: null, role: 'user', content: '第一句', createdAt: 1 },
      { id: 'a1', parentId: 'u1', role: 'assistant', content: '第一答', createdAt: 2 },
      { id: 'u2', parentId: 'a1', role: 'user', content: '旧分支提问', createdAt: 3 },
      { id: 'a2', parentId: 'u2', role: 'assistant', content: '旧分支回答', createdAt: 4 },
      { id: 'u2x', parentId: 'a1', role: 'user', content: '新分支提问', createdAt: 5 },
      { id: 'a2x', parentId: 'u2x', role: 'assistant', content: '新分支回答', createdAt: 6 },
    ],
  }],
};

test('回退删除后代闭包：旧分支节点不得成为孤儿', { timeout: 20_000 }, async (t) => {
  const hermes = await startFakeHermes(t, () => {});
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  await bot.importAll(TREE);

  const rewound = await bot.rewind('tree-test', 'u1');
  assert.equal(rewound.status, 200);

  const detail = await bot.session('tree-test');
  const ids = (detail.messages || []).map((m) => m.id);
  assert.deepEqual(ids, [], '回退根节点后当前路径必须为空');

  // 真正的断言在树层面：导出全量,不得有任何节点幸存（整棵树都在闭包里）
  const dump = await bot.exportAll();
  const session = dump.sessions.find((s) => s.id === 'tree-test');
  const remaining = (session?.nodes || []).map((n) => n.id);
  assert.deepEqual(remaining.sort(), [], 'u2/a2 旧分支必须随闭包删除,不得孤儿化');
});

test('回退中间节点：存活分支不受影响且无孤儿', { timeout: 20_000 }, async (t) => {
  const hermes = await startFakeHermes(t, () => {});
  const bot = await startChatbot(t, { hermesUrl: hermes.url });
  await bot.importAll(TREE);

  const rewound = await bot.rewind('tree-test', 'u2x');
  assert.equal(rewound.status, 200);

  const dump = await bot.exportAll();
  const session = dump.sessions.find((s) => s.id === 'tree-test');
  const nodes = session?.nodes || [];
  const ids = nodes.map((n) => n.id).sort();
  assert.deepEqual(ids, ['a1', 'a2', 'u1', 'u2'], '只有 u2x/a2x 被删');

  // 无孤儿：每个非根节点的 parentId 都必须存在
  const idSet = new Set(ids);
  for (const n of nodes) {
    if (n.parentId) assert.ok(idSet.has(n.parentId), `${n.id} 的 parentId ${n.parentId} 悬空`);
  }
});
