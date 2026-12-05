# 项目协作规则

## 自主验证（用户明确要求）

- 用户授权工具/子代理就是为了不动手——**验证工作一律自查，不要请用户"看一眼/确认一下"**
- 视觉验证：自己截屏（PowerShell `Shell.Application.MinimizeAll` + `CopyFromScreen`，拍完 `UndoMinimizeAll` 恢复）、自己读图
- WebView/页面验证：CDP（`shots/cdp-eval.js`）、Playwright、DOM 断言、像素级统计
- 只有客观上够不着的才问用户：真机手感、审美偏好
- 子代理探索/并行验证直接用，不必征求同意；子代理可 `resume` 多轮续问

## 工具链备忘

- adb: `C:\Users\11735\AppData\Local\Android\Sdk\platform-tools\adb.exe`（不在 PATH）
- gradle: `C:\Users\11735\.gradle\wrapper\dists\gradle-8.13-bin\5xuhj0ry160q40clulazy9h7d\gradle-8.13\bin\gradle.bat`，`android-app/` 下 `gradle assembleDebug`
- APK → `android-app/app/build/outputs/apk/debug/app-debug.apk`，拷到 `public/` 即更新下载链接
- 模拟器: `emulator.exe -avd Pixel_5`，设备 `emulator-5554`；CDP: `adb forward tcp:9222`
- bash 转义坑：`$`、`\uXXXX`、`\d` 会被 bash→node/powershell 层吃掉——脚本**写文件执行**，不要内联；`String.fromCharCode` 代替字面转义；`/tmp` 在 Windows node 下 = `AppData\Local\Temp`

## hermes 桥接架构（深度模式,2026-11-30 落地）

- `lib/hermes.js`: hermes 客户端。`chatDeep()` 走 `POST /v1/chat/completions` + `X-Hermes-Session-Id` 头；会话映射确定性 `cb-<chatbot会话id>`；工具进度在 SSE chunk 顶层（非 delta）
- server.js 深度管道关键设计：
  - **执行与客户端连接解耦**：`req close` 时深度模式不 abort——锁屏后 server 继续吃 hermes 流并落库（命门）
  - `deepRuns` 注册表镜像部分进度（content/reasoning/tools），详情接口暴露 `deepRunning` 供重开轮询
  - 提问落库后立即 `setLeaf`——否则 mid-run 重开看到空对话（深度模式逼出的潜伏 bug）
  - 深度首轮把快速历史压缩成背景带上（hermes 线程只看得到深度消息）
- 前端：deepLocked（绑定 hermesId 的会话永久线性） vs deepMode（用户开关）；停止=停止观看非停止任务；完成后轮询自动重载
- 本地开发连真 hermes：`ssh -L 8642:127.0.0.1:8642 -N server-47` + .env 配 HERMES_API_KEY（值在 server-47 `/opt/hermes-data/.env`）
- 已知 v1 限制：chatbot server 重启 mid-run = 任务孤儿（hermes 侧可能还在跑但无人落库）；hermes API 绑定 127.0.0.1 容器直接不可达——部署需 docker 网络拓扑方案
- bash 转义坑实锤：heredoc 连单引号包裹都会吃一层反斜杠——补丁脚本一律写文件执行（write 工具），不要内联

## DeepSeek 联网插件（2026-11-30 部署,hermes 的 web 后端）

- 插件位置: server-47 `/opt/hermes-data/plugins/deepseek-web/`（单文件 __init__.py + plugin.yaml）,源码副本在 `shots/deepseek-web-plugin/`
- config.yaml: `plugins.enabled: [deepseek-web]` + `web.search_backend/extract_backend: deepseek`
- 机制: web_search → DeepSeek 服务端 deepseek_web_search（内部多轮循环）,从 server_tool_calls 的 search 调用挖 sources（带 snippet）,综述答案塞 data.answer 扩展字段;extract → deepseek_read_url + prompt 让模型原文输出
- 修改插件后只需 `docker restart hermes`
- 解剖要点: sources 在 calls[action.type=search].sources;read_link 的 page 对象无正文（模型内部消费）;annotations 是 url_citation 列表
- 验证日志: `docker exec hermes grep "DeepSeek search" /opt/data/logs/agent.log`

## 深度会话回退(2026-11-30,换线播种设计)

- hermes API **无原生消息截断**: fork=全量复制+终结原会话,无 undo/rewind/truncate 端点(实证)。路由表在 `gateway/platforms/api_server.py` 78-100 行
- 因此回退=**换线播种**: 本地截断(`truncatePathFrom` in lib/sessions.js) + hermesId 换代(`cb-<sid>` → `cb-<sid>-rN`) + `deepSeedPending` 标记,下次深发时 buildDeepPrompt 自动携带截断后逐字稿播种新线程
- 端点: `POST /api/sessions/:id/rewind {nodeId}`;前端深度会话用户消息上有「回退」按钮,确认后原文回填输入框
- 播种是压缩摘要(近 8 条 x 400 字)不是逐字稿——长上下文的细节约束会丢,这是 token 预算的取舍;tool 细节不重放(对前向行为是噪音)
- updateSession 白名单: `forceHermes` 才允许 hermesId 重绑

## 模拟器调试备忘录(2026-11-30 实证)

- 模拟器连生产: 改 APK 内 `assets/www/migrate.html` 的 10.47.0.1→10.0.2.2 + zipalign+apksigner 重签(debug key,pass:android);宿主 `ssh -L 3000:10.47.0.1:3000 server-47`;MainActivity 已白名单 10.0.2.2
- 坑: resources.arsc 必须 ZIP_STORED 不压缩且 zipalign 4 字节对齐,否则 -124 安装失败;/tmp 路径在 MSYS/python/java 间不一致——全部用显式 Windows 路径;Git-bash 会吃 /sdcard 路径——`export MSYS_NO_PATHCONV=1`;apksigner/zipalign 在 build-tools/37.0.0(.bat/.exe)
- CDP: socket 是 webview_devtools_remote_<pid>,pid 变要重 forward;多个 page target 时 cdp-eval.js 拿第一个会拿错
- 模拟器内存压力大会直接杀 app 进程(测不到挂起恢复,真机才行)
- WebView chrome-error 死页已修: MainActivity onReceivedError 退避重试 6 次,onPageFinished 清零——正式 APK 已部署生产下载位

## browser 工具集(2026-12-01 启用,实证通过)

- 技术底座: node 系 `agent-browser` npm CLI + Chromium(镜像内置 `/opt/hermes/tools/chromium-1248`,405MB);backend 默认 browser-use(browser_exec 单工具形态)
- 安装: `docker exec hermes sh -c "cd /opt/data && npm install agent-browser --registry=https://registry.npmmirror.com"` + 手动 `node node_modules/agent-browser/scripts/postinstall.js`(npm allowScripts 会拦 postinstall);**装 /opt/data = 宿主 /opt/hermes-data 持久,容器重建不丢**;发现路径 `$HERMES_HOME/node_modules/.bin`
- 内存画像: 基线 318MB,浏览器任务峰值 607MB(+290 瞬时),并发多深度任务时注意
- 已推送远程: 配置在 config.yaml `disabled_toolsets` 移除 browser

## 域名+HTTPS 接入(2026-12-01,shixizhi.asia)

- 架构: 公网 → nginx(宿主,443 TLS 终结) → chatbot 容器(10.47.0.1:3000);80 端口 301 跳 HTTPS 但保留 acme-challenge 路径
- 证书: acme.sh(/root/.acme.sh)+ Let's Encrypt ECC,webroot 在 /var/www/acme,自动续期已装(cron+ARI),续期后自动 reload nginx
- nginx 配置: /etc/nginx/conf.d/chatbot.conf;SSE 必须 proxy_buffering off(已配);宿主原有 agent-learning.conf 是 default_server 静态站,别动
- chatbot 容器**不需要**改绑 0.0.0.0——nginx 在宿主直接代理 10.47.0.1:3000 即可,WireGuard 通道并存不受影响
- 服务器是阿里云轻量应用服务器(SWAS,实例名 Docker-qrp)不是 ECS,防火墙在轻量控制台管

## 测试门禁(2026-12 补)

- 全量: `PLAYWRIGHT_MODULE=<playwright路径> node --test tests/*.test.mjs`——浏览器测试靠 PLAYWRIGHT_MODULE 解析 playwright,本项目无 package.json/node_modules,本地可用 deepseek-harness 的 pnpm 存储: `C:/Users/11735/Desktop/Projects/deepseek-harness/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright`
- **坑: 不带 PLAYWRIGHT_MODULE 跑,浏览器测试静默 skip——pass 数字照样绿**。判门禁先看 skipped=0,上次"29 pass"实际是 7 个浏览器测试全跳过的假绿灯
- 文件引擎兜底路径: `ORM_ENGINE=file` 环境变量会穿透到子进程 server,整套 surface 测试可在兜底引擎下重跑

## TypeScript 工作流(2026-12-03 全量转换落地)

- **源码是 .ts,`.js` 是 tsc 发射产物**——lib/public/server 全部 TypeScript,零错误门禁。改代码只动 .ts,永远不要手改 .js(会被下次编译覆盖)
- 工作循环: 改 .ts → `npm run build`(或 `npm run dev` 挂 watch)→ 测试跑在发射的 .js 上
- `npm run typecheck` = 纯检查不发射;**门禁要求零错误**
- 发射产物已被 gitignore(`/lib/**/*.js`、`/public/**/*.js`、`/server.js`)——**部署前必须先 `npm run build`**,拷的是产物不是源
- 共享契约在 lib/types.ts(SSE 事件联合/领域形状);发射端 send 闭包已标注 ServerEvent,改动 SSE 载荷形状前后端同时报错——设计目的不是噪音
- 转换期教训: `.ts` 文件里 JSDoc `@type` 强转**不生效**,要用原生 `as`;noop-init 家族(`let f = () => {}` 后赋真值)必须显式标注函数类型
- 运行时零依赖不变: typescript/@types/node 纯 devDep,node 跑的是编译后的 JS
- 严格度现状 strict=false;棘轮方向是逐目录收紧(lib/ 优先,public/ 的 DOM 密集区最后)

## 全量业务审计耐久结论(2026-12,30+ 修复落地后)

- **脚本岛不是数据保密边界**: `navigate-to` CSP 从未被任何浏览器实现(Chromium 已删),客人与宿主同 realm——`document.defaultView.Event.prototype.preventDefault` 原型污染可稳定绕过导航拦截,`wb.onState` 收到的 data+草稿都可能出网。设计含义: 凡送进脚本岛的数据按"可外泄"对待;动作 fireAction 无用户手势要求,零点击可发草稿到 hermes。架构级修复(按路径最小下发/用户激活证明)未做,见审计报告
- **导入信任边界已设防**: sessions 树完整性校验(环/悬空/重复 id)+surface 过 normalizeComponent 全契约,坏数据拒绝入库;id 字符集受路由 `[\w-]+` 约束
- **深度会话线性是服务端契约**: hermesId 绑定会话拒绝非 deep 消息(400);绑定/播种标记延迟到流真正启动才落库——连接级失败重试仍能播种
- **容量淘汰语义**: 受害者按 updatedAt 升序,deepRuns 中会话受保护(evictionProtected),级联走 onSessionDrop 钩子
- **流终止状态机**: 无 finish_reason 且无 [DONE] 的干净 EOF = 截断不是完成(hermes/deepseek/动作 SSE 三处同构);hermes finish_reason=error/cancelled 是显式失败非成功
- **写穿透架构的纪律**: 内存变异必须显式落盘(updateNodeContent 等),flush() 是空函数;嵌套事务毒药语义——内层失败被吞最外层也回滚
