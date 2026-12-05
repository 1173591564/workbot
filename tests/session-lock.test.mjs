/**
 * 会话级互斥（快速通道并发保护）。
 *
 * 问题：同一个会话同时收到两次发送时，两条提问都按「当前 leafId」挂节点，
 * 造出 user → user 链；`siblingsOf` 的角色检查看不出来（两条都是提问），
 * 之后的分支导航与上下文顺序就都错了。深度通道本来有 deepRuns 拦着，
 * 快速通道完全没有——双击发送、两台设备同时按都能触发。
 *
 * 验收：
 *   - 同一会话第二轮进来 → 409 + 一句人话；第一轮答完 → 再发就通；
 *   - 不同会话互不影响（锁是**按会话**的，不是全局串行）；
 *   - 客户端断开也要放锁，不然那个会话会一直"忙"；
 *   - 断开/答完之后，会话里的消息链仍然是 user → assistant 交替，没有 user → user。
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import { gate, sseEvents, startChatbot, startFakeHermes, streamText, waitFor } from './helpers.mjs';

/** 可控放行的迷你版官方上游：gate 没放行前一直挂着 */
async function gatedUpstream(t) {
  const gates = [];
  const server = http.createServer(async (req, res) => {
    for await (const chunk of req) chunk;
    const current = gate();
    gates.push(current);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    await current.opened;
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '好，收到。' } }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return { url: `http://127.0.0.1:${server.address().port}`, gates };
}

test('同一会话同时只跑一轮：409、答完即通、别的会话不受影响', { timeout: 60_000 }, async (t) => {
  const upstream = await gatedUpstream(t);
  const hermes = await startFakeHermes(t, async (entry, i, res) => streamText(res, '好的。'));
  const bot = await startChatbot(t, { hermesUrl: hermes.url, env: { DEEPSEEK_BASE_URL: upstream.url } });

  // 第一轮：请求发出去但上游还没放行，这一轮就占着会话
  const first = await bot.chat({ message: '第一句' });
  assert.equal(first.status, 200);
  const firstBody = sseEvents(first);
  const { sessions } = await fetch(`${bot.base}/api/sessions`, { headers: bot.headers }).then((r) => r.json());
  const sessionId = sessions[0].id;
  await waitFor(() => upstream.gates.length === 1, { what: '上游收到第一轮' });

  // 第二轮：撞锁
  const second = await bot.chat({ sessionId, message: '同时按的第二句' });
  assert.equal(second.status, 409);
  const { error } = await second.json();
  assert.match(error, /正在处理上一条消息/, `要给人话，实际：${error}`);

  // 别的会话不被这把锁牵连
  const other = await bot.chat({ message: '另开一条' });
  assert.equal(other.status, 200, '锁是按会话的，不是全局串行');
  const otherDone = sseEvents(other);

  // 放行第一轮 → 它正常答完
  upstream.gates[0].release();
  await waitFor(() => upstream.gates.length >= 2, { what: '另一条会话也到了上游' });
  upstream.gates[upstream.gates.length - 1].release();
  const events = await firstBody;
  const otherEvents = await otherDone;
  assert.equal(events.some((e) => e.type === 'end'), true);
  assert.equal(otherEvents.some((e) => e.type === 'end'), true);

  // 答完之后同一个会话再发就通
  const third = await bot.chat({ sessionId, message: '第三句' });
  assert.equal(third.status, 200, '上一轮答完了，锁必须已经放掉');
  await waitFor(() => upstream.gates.length >= 3, { what: '第三轮到上游' });
  upstream.gates[upstream.gates.length - 1].release();
  await sseEvents(third);

  // 消息链必须交替：没有 user → user
  const { session } = await bot.session(sessionId);
  const roles = (session.messages || []).map((m) => m.role);
  assert.deepEqual(roles, ['user', 'assistant', 'user', 'assistant'], `链子要交替，实际：${roles.join(' → ')}`);
});

test('客户端断开也会放锁：不会把会话永久锁死', { timeout: 60_000 }, async (t) => {
  const upstream = await gatedUpstream(t);
  const hermes = await startFakeHermes(t, async (entry, i, res) => streamText(res, '好的。'));
  const bot = await startChatbot(t, { hermesUrl: hermes.url, env: { DEEPSEEK_BASE_URL: upstream.url } });

  const first = await bot.chat({ message: '这句会中途断掉' });
  assert.equal(first.status, 200);
  const { sessions } = await fetch(`${bot.base}/api/sessions`, { headers: bot.headers }).then((r) => r.json());
  const sessionId = sessions[0].id;
  await waitFor(() => upstream.gates.length === 1, { what: '上游收到第一轮' });

  // 关掉这条连接（模拟手机切后台/隧道断），上游那轮还挂着
  await first.body.cancel();

  // 之后所有闸门自动放行：这里验的是「锁有没有放掉」，不是上游什么时候回
  const releaser = setInterval(() => upstream.gates.forEach((g) => g.release()), 50);
  t.after(() => clearInterval(releaser));

  // 锁一放掉，同一个会话就能再发
  const probe = await waitFor(async () => {
    const res = await bot.chat({ sessionId, message: '断开之后还能继续' });
    if (res.status === 409) { await res.body?.cancel(); return false; }
    return res;
  }, { timeout: 20_000, what: '断开后锁被放掉' });
  const events = await sseEvents(probe);
  assert.equal(events.some((e) => e.type === 'end'), true, '续上的这一轮要能正常答完');
});
