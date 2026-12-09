# Workbot · Android 客户端

一个**很薄的 WebView 壳**：里面装的是 `../public/` 那套前端（部署在 `https://shixizhi.asia`），
壳只负责三件事——承载页面、提供原生能力（状态栏/键盘/文件选择/剪贴板/外链）、把返回键和
生命周期事件交给页面自己处理。

> 历史提醒：这个 App 曾经是「纯客户端，App 直连 api.deepseek.com，各端数据不互通」的形态，
> README 老版本的很多描述（填自己的 API Key、图片/文件直传、会话存 localStorage）**已经不成立了**。
> 现在会话、Key、工作台全在服务器上，多端天然同步；本机只剩一个「旧 localStorage 迁移」的入口。

---

## 一、它由哪几块组成

| 部分 | 位置 | 作用 |
| --- | --- | --- |
| 壳 | `app/src/main/java/.../MainActivity.java` | WebView、insets（状态栏/键盘）、现代 `OnBackPressedDispatcher` 返回手势与防误触退出、外链、启动页、主框架加载失败重试 |
| 原生桥 | `NativeBridge.java` | 暴露 `window.AndroidBridge`：剪贴板、主题、触觉反馈（`haptic`）、打开外链、版本号、原生相机拍照与大文件分块读 |
| 迁移门 | `assets/www/migrate.html` | App 启动的第一个页面（`file://`）。本机有旧数据就引导迁移，没有就直接跳到服务器前端，用户无感 |
| 前端 | **不在本仓库里打包**，是服务器上的 `https://shixizhi.asia` | 聊天、深度任务、工作台（Generative UI）、引用面板…… 与桌面浏览器同一份代码 |

`assets/www/` 下还留着旧版前端的整套文件（`index.html` / `app.js` / `md.js` / `style.css` / `temml.js`），
**现行壳不加载它们**（只有 `migrate.html` 会被 `file://` 打开），保留是为了历史对照与离线排查。

---

## 二、怎么构建

### 环境要求

- JDK 17 或 21
- Android SDK：`platforms;android-34`、`build-tools;34.0.0`
- Gradle 8.13（仓库里没有 wrapper，用系统 Gradle 或 Android Studio 自带 Gradle 即可）

### 步骤

```bash
cd android-app

# 指向你的 SDK（或用环境变量 ANDROID_HOME）
echo "sdk.dir=/path/to/android-sdk" > local.properties
gradle assembleDebug
```

产物在 `app/build/outputs/apk/debug/app-debug.apk`。

想要正式包用 `gradle assembleRelease`——注意 `app/build.gradle.kts` 里 release 目前复用 debug 签名，
**发布前必须换成自己的 keystore**，否则无法上架、也无法覆盖升级。

用 Android Studio：直接 `Open` 这个 `android-app` 目录，等 Gradle Sync 完成即可运行。

---

## 三、第一次使用

1. 打开 App → 若有旧版本存在本机的对话，会先进「发现本地对话记录」页（可跳过）。
2. 随后进入 `https://shixizhi.asia`，填一次**访问令牌**（服务器配置里的 `AUTH_TOKEN`，不是 DeepSeek 的 API Key）。
3. 之后正常聊天。DeepSeek 的 Key 由服务器持有，客户端不再需要。

令牌存在 WebView 的 localStorage 里；换令牌的方法是设置里清掉后重新输。

---

## 四、目录结构

```
android-app/
├── app/src/main/
│   ├── assets/www/
│   │   ├── migrate.html      # 启动门：旧 localStorage → 服务器（唯一还在用的本地页面）
│   │   └── index.html / app.js / md.js / style.css / temml.js   # 旧版前端（已不使用，保留对照）
│   ├── java/com/arena/deepseekchat/
│   │   ├── MainActivity.java   # WebView 容器、insets、返回键、外链、启动页、重试
│   │   ├── NativeBridge.java   # window.AndroidBridge
│   │   └── FileUtils.java      # 文件名/大小/MIME（旧上传链路用）
│   └── res/                    # 图标、主题、FileProvider 路径
├── build.gradle.kts
└── settings.gradle.kts
```

---

## 五、壳 ↔ 前端契约（**改前端必看**）

这几条没有任何类型或 import 保护，全靠「名字对上」。TS 模块化重构时就整段丢过一次
（`setTheme` / `__flushStorage` / 外链全断），症状只在手机上出现，桌面怎么点都是好的。
页面侧的实现集中在 `public/native.ts`，测试在 `tests/android-shell.test.mjs`。

### 壳 → 页面

| 接口 | 调用点 | 语义 / 不实现会怎样 |
| --- | --- | --- |
| `window.__handleBack()` | `MainActivity` `OnBackPressedDispatcher`（含 600ms 看门狗） | 返回 `true` = 已消费（不退 app）；`false`/不存在 = 触发「再按一次返回退出」（2 秒内二次返回才 `finish()`）。页面严格逐层关闭：轻确认弹窗 > 用量弹窗 > 设置弹层 > 面板 `+` 菜单 > 工作台/引用/记忆面板 > 斜杠快捷指令 > 附件菜单 > 手机端抽屉 > 编辑态 |
| `window.__flushStorage()` | `onPause()` | 退后台（随后可能被系统杀掉）前落盘。现在是工作台草稿的内存副本回写 localStorage |
| CSS 变量 `--safe-top/right/bottom/left` + `safearea` 事件 | `applyInsets()` / `injectSafeArea()` | 静态系统栏由原生 padding 吃掉，`--safe-bottom` 只表示**键盘顶起的高度**。页面用它把输入框、弹层底栏抬到键盘上方（含 `100dvh` 不吃键盘的情况） |
| `window.AndroidBridge` | `addJavascriptInterface` | 见下表 |

### 页面 → 壳

| 方法 | 实现 | 页面侧调用点 |
| --- | --- | --- |
| `setTheme('light'\|'dark')` | 状态栏/导航栏图标明暗 + 系统栏底色 | `public/native.ts` `notifyTheme()`：首帧内联脚本 + `applyTheme()` |
| `openUrl(url)` | 系统浏览器 | `openExternal()`：壳内所有 `http(s)` 链接（含工作台/引用卡）都走它，否则 `target=_blank` 会在同一个 WebView 里把 app 顶掉 |
| `copyText(text)` | ClipboardManager | `copyText()`：WebView 里 `navigator.clipboard` 可能被拒，壳内优先走桥 |
| `haptic(kind)` | `performHapticFeedback`（`tap`/`toggle`/`confirm`/`warn`） | `haptic()`：发送、切换模式胶囊、复制、记忆压缩等轻量触感反馈，遵循系统触感设置 |
| `getVersionName()` | 版本号 | 设置页底部显示「Android 客户端 x.y.z」，报问题时先问这个 |
| `takePhoto(id)` / `readChunk(path,offset,len)` / `deleteTemp(path)` | 系统相机（FileProvider 输出到私有目录）→ 小文件 base64、大文件分块读 | `public/native.ts` `capturePhoto()`：`+` 菜单里「拍照」→ payload 拼成 `File` → 走服务器上传。分块按 4MB 读，读完删临时文件 |
| `window.__nativeResolve(id, {ok, payloads\|payload\|error})` | **页面侧必须实现**，壳用它回结果 | `public/native.ts` `installNativeResolver()`（`init()` 里第一个装）。漏装的话壳拍的照会消失得无声无息——这条通路曾经既没实现也没人发现 |
| `pickFile` | 旧的直传链路 | **现行前端不用**（`+`→「选择文件」走 `<input type=file>` + `onShowFileChooser`）。留作兼容，删之前先确认没有旧包在用 |

### 改完前端要做的三件事

1. `npm run build`（自动编译子模块与前后端 TS），将 `public/*.js` 部署上去；
2. 跑 `PLAYWRIGHT_MODULE=… node --test tests/android-shell.test.mjs`（移动视口 + 模拟桥）；
3. 手动过一遍：切主题看状态栏、开工作台面板按返回键、退后台再回来。

---

## 六、移动端适配要点（踩过的坑）

1. **空的浮层不要留在 DOM 里可见。** 面板标签条是 `position:fixed; z-index:91` 的整条，
   创建出来默认可见就等于在顶栏盖一层玻璃——桌面上只挡住标题区，手机上整条顶栏（菜单/标题/新对话/主题）全被吃掉点击。
   现在的规矩：创建即 `hidden`，由状态机决定何时显示。
2. **键盘是「盖」上来的，不是「挤」上来的。** `windowSoftInputMode=adjustNothing` + 原生 padding，
   所以任何贴底的固定层（设置弹层底栏、输入区）都要自己吃 `--safe-bottom`；
   弹层的 `max-height` 也要扣掉它，只给遮罩留边距没用。
3. **热区按手指算。** `@media (pointer: coarse)` 里把会话删除叉（原 18px）、
   「编辑/复制/回退」（原 27px 高）、工作台展开钮（原 26px）撑到 34px 以上。
4. **缓存会咬人。** 前端是 ES 模块且文件名不变，壳默认 `LOAD_DEFAULT`。
   服务器在 `index.html` 里给 `app.js`/`style.css` 及**所有模块 import** 加了 `?v=<mtime>`，
   改前端后不用清缓存；如果哪天拿掉了这套版本号，请立刻把壳改成 `LOAD_NO_CACHE`。
5. **启动页至少 900ms。** `onPageFinished` 触发时远端页面的模块还没执行完，太早隐藏会看到白屏闪。

---

## 七、历史：旧版纯客户端实现（现行壳已不使用）

这一节是老 `assets/www/app.js` 的实现笔记，代码仍在仓库里。留着是因为这些约束对
「以后要不要做离线/直连模式」仍然成立：

### 1. `server_tool_event` 是 choice 级字段

流式响应里工具事件挂在 `choices[0]` 上，不是顶层；`server_tool_calls` 和 `annotations`
只在带 `finish_reason` 的最后一帧出现一次。SSE 尾帧没有尾随换行，按 `indexOf('\n')` 逐行切会把它丢掉——
引用和工具调用就整段没了，下一轮还会重复搜索。

### 2. 上传 `purpose` 必须排在 `file` 前面

`text_recognition`（PDF/Word/PPT，要文字）/ `rich_layout_recognition`（保留版式，多花图片 token）/
`user_data`（txt/md/csv/代码/XLSX/EPUB，不计费）。

### 3. 服务端工具与文件解析只支持 `deepseek-flash`

硬发 400。旧版在代码里拦（切到 `deepseek-v4-pro` 时不发 `tools`、上传时提示切回）。

### 4. `annotations` 的 `start_index/end_index` 是 Unicode 码点偏移

不是 UTF-16 下标。旧实现按码点切分插角标；若 Markdown 渲染改变了字符序列，降级成末尾「来源」列表。

### 5. 大文件不走内存

≤8 MiB 直接 base64；>8 MiB 拷到 `files/uploads/`，前端 `readChunk()` 分块读、读完即删。

---

## 八、已知限制（诚实版）

1. **Android 端构建尚未进 GitHub CI**：目前 Java 侧改动靠本地 `gradle assembleDebug` 与本地 `Pixel_5` 模拟器实测验证（前端与壳契约由 CI 里的 `tests/android-shell.test.mjs` 守卫）。
2. **弱版本协商**：页面已通过 `getVersionName()` 与 `/api/health` 并列展示壳/服务端版本便于排查，但未做强制升级拦截；新增桥方法时请保持旧壳兼容（页面侧一律 `try/catch` + 可选链）。
3. **`usesCleartextTraffic="true"` 还在**（历史遗留，旧迁移地址是 `http://`）。现在全链路 https，
   只在需要连内网调试地址（`10.47.0.1` / `10.0.2.2`）时才需要它。
4. **前端缓存版本号依赖文件 mtime**：推荐直接使用 `npm run deploy`（`scripts/deploy.mjs`）发布；若手工同步 `public/` 时保留了旧 mtime，`?v=` 不会变，手机会继续用缓存。部署后建议 `curl -s https://…/app.js | head -1` 看一眼。
5. **release 用 debug 签名**：只能自己装，不能上架、不能覆盖不同机器构建的同包名应用。
6. **没有离线能力**：服务器不可达时只有错误页 + 自动重试（主框架失败退避重试 6 次）。

---

## 九、打包前检查清单

- [ ] `local.properties` 指向正确的 SDK（**不要提交到仓库**）
- [ ] `gradle assembleDebug` 通过，装到手机点一遍：切主题、返回键、键盘、工作台面板
- [ ] 若要发布：把 release 签名换成自己的 keystore
- [ ] 若改了包名：检查 `AndroidManifest.xml` 里 FileProvider 的 `${applicationId}` 仍然生效
- [ ] 改了服务器域名：`MainActivity.SERVER_HOST` 与 `migrate.html` 的 `window.__DS_SERVER` 两处都要改

---

## 十、许可与责任

自用工具。DeepSeek 计费、内容合规由服务器侧的 Key 承担。
工作台/引用里的外链会跳到系统浏览器，内容来自第三方网页。
