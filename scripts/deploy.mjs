#!/usr/bin/env node
/**
 * 生产一键幂等部署脚本（零第三方依赖）。
 *
 * 流程：
 *   1. 检查工作区干净（--allow-dirty 可跳过）并运行 npm run gate（--skip-gate 可跳过）
 *   2. 在临时目录打包运行时产物 + 生成 lib/build-meta.json（version / commit / builtAt）
 *   3. 经 SSH 管道上传 tarball 并执行远端原子部署：
 *      - 备份现有运行时用于失败自动回滚
 *      - 停止容器 → 按时间戳备份 data/
 *      - 原地覆写 server.js（保住 Docker 单文件 bind-mount inode）
 *      - 更新 lib/ 与本次部署的 public/ 文件（不动 wireguard.apk 等远端额外文件）
 *      - 启动容器并轮询 /api/health 校验 ok + version + commit，不通过则自动回滚
 *
 * 用法：
 *   node scripts/deploy.mjs
 *   node scripts/deploy.mjs --dry-run
 *   node scripts/deploy.mjs --with-apk
 *   node scripts/deploy.mjs --host server-47 --remote-dir /opt/chatbot --container chatbot
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const argv = process.argv.slice(2);

const hasFlag = (name) => argv.includes(`--${name}`);
const readFlag = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};

if (hasFlag('help') || hasFlag('h')) {
  console.log([
    '用法: node scripts/deploy.mjs [选项]',
    '  --host <ssh-host>       目标 SSH 主机（默认 DEPLOY_HOST 或 server-47）',
    '  --remote-dir <path>     远端部署目录（默认 DEPLOY_DIR 或 /opt/chatbot）',
    '  --container <name>      Docker 容器名（默认 DEPLOY_CONTAINER 或 chatbot）',
    '  --health-url <url>      远端健康检查地址（默认 DEPLOY_HEALTH_URL 或 http://10.47.0.1:3000/api/health）',
    '  --with-apk              同时部署 public/app-debug.apk',
    '  --skip-gate             跳过本地 npm run gate',
    '  --allow-dirty           允许在未提交工作区上部署',
    '  --dry-run               仅本地打包并打印清单，不连远端',
  ].join('\n'));
  process.exit(0);
}

const HOST = readFlag('host', process.env.DEPLOY_HOST || 'server-47');
const REMOTE_DIR = readFlag('remote-dir', process.env.DEPLOY_DIR || '/opt/chatbot');
const CONTAINER = readFlag('container', process.env.DEPLOY_CONTAINER || 'chatbot');
const HEALTH_URL = readFlag('health-url', process.env.DEPLOY_HEALTH_URL || 'http://10.47.0.1:3000/api/health');
const WITH_APK = hasFlag('with-apk');
const SKIP_GATE = hasFlag('skip-gate');
const ALLOW_DIRTY = hasFlag('allow-dirty');
const DRY_RUN = hasFlag('dry-run');

function fail(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function gitText(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
}

function listJsRecursive(dir, relPrefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...listJsRecursive(abs, rel));
    } else if (entry.name.endsWith('.js')) {
      out.push(rel);
    }
  }
  return out;
}

/* ---------- 1. Git 与门禁预检 ---------- */
if (!ALLOW_DIRTY) {
  const status = gitText(['status', '--porcelain']);
  if (status) {
    fail(`工作区有未提交改动，请先提交或传 --allow-dirty：\n${status}`);
  }
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = typeof pkg.version === 'string' && pkg.version ? pkg.version : fail('package.json 缺少 version');
const commit = gitText(['rev-parse', '--short=7', 'HEAD']);
if (!/^[0-9a-f]{7,12}$/i.test(commit)) fail(`无效的 git commit：${commit}`);

if (!SKIP_GATE) {
  // 清掉增量缓存，避免切分支删除 gitignored 产物后 tsc 误判跳过发射
  try {
    fs.rmSync(path.join(ROOT, 'tsconfig.tsbuildinfo'), { force: true });
  } catch {
    /* ignore */
  }
  console.log('→ 运行发布门禁（npm run gate）...');
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const gate = spawnSync(npmCmd, ['run', 'gate'], {
    cwd: ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (gate.status !== 0) fail('npm run gate 未通过，已中止部署');
}

/* ---------- 2. 临时目录打包运行时产物 + build-meta.json ---------- */
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'workbot-deploy-'));
const stageDir = path.join(tmpRoot, 'stage');
const archivePath = path.join(tmpRoot, 'payload.tar.gz');

const cleanupLocal = () => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
};

try {
  const files = ['server.js'];
  for (const rel of listJsRecursive(path.join(ROOT, 'lib'))) {
    files.push(`lib/${rel}`);
  }

  const publicStatic = ['index.html', 'style.css', 'Temml-Local.css', 'favicon.png', 'icon-192.png'];
  for (const name of publicStatic) files.push(`public/${name}`);
  for (const entry of fs.readdirSync(path.join(ROOT, 'public'), { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.js')) {
      files.push(`public/${entry.name}`);
    }
  }
  if (WITH_APK) {
    files.push('public/app-debug.apk');
  }

  for (const rel of files) {
    const src = path.join(ROOT, rel);
    if (!fs.existsSync(src)) fail(`缺少部署文件：${rel}（请先运行 npm run build）`);
    const dst = path.join(stageDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }

  const builtAt = new Date().toISOString();
  const buildMeta = { version, commit, builtAt };
  fs.writeFileSync(
    path.join(stageDir, 'lib', 'build-meta.json'),
    JSON.stringify(buildMeta, null, 2) + '\n',
    'utf8',
  );
  files.push('lib/build-meta.json');

  const tarRes = spawnSync('tar', ['-czf', archivePath, '-C', stageDir, '.'], {
    encoding: 'utf8',
  });
  if (tarRes.status !== 0) {
    fail(`打包失败：${tarRes.stderr || tarRes.stdout || `exit ${tarRes.status}`}`);
  }

  const bytes = fs.statSync(archivePath).size;
  console.log([
    `✓ 已打包运行时产物：`,
    `  · 版本：v${version} (${commit})`,
    `  · 文件：${files.length} 个（${WITH_APK ? '含 APK' : '不含 APK'}），压缩包 ${(bytes / 1024).toFixed(1)} KiB`,
    `  · 目标：${HOST}:${REMOTE_DIR}（容器 ${CONTAINER}）`,
  ].join('\n'));

  if (DRY_RUN) {
    console.log('✓ --dry-run 完成，未改动远端服务器');
    process.exit(0);
  }

  /* ---------- 3. 上传 tarball ---------- */
  const stamp = builtAt.replace(/[-:TZ.]/g, '').slice(0, 14);
  const remoteArchive = `/tmp/workbot-deploy-${stamp}.tar.gz`;
  const remoteStage = `/tmp/workbot-stage-${stamp}`;
  const remoteRollback = `/tmp/workbot-rollback-${stamp}`;

  console.log(`→ 上传部署包到 ${HOST}:${remoteArchive} ...`);
  const payload = fs.readFileSync(archivePath);
  const upload = spawnSync('ssh', [HOST, `cat > ${shQuote(remoteArchive)}`], {
    input: payload,
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  if (upload.status !== 0) fail(`SSH 上传失败（exit ${upload.status}）`);

  /* ---------- 4. 远端原子切换 + 健康验收 + 自动回滚 ---------- */
  const remoteScript = [
    'set -euo pipefail',
    `REMOTE_DIR=${shQuote(REMOTE_DIR)}`,
    `CONTAINER=${shQuote(CONTAINER)}`,
    `HEALTH_URL=${shQuote(HEALTH_URL)}`,
    `EXPECT_VERSION=${shQuote(version)}`,
    `EXPECT_COMMIT=${shQuote(commit)}`,
    `ARCHIVE=${shQuote(remoteArchive)}`,
    `STAGE=${shQuote(remoteStage)}`,
    `ROLLBACK=${shQuote(remoteRollback)}`,
    '',
    'mkdir -p "$STAGE" "$ROLLBACK"',
    'tar --no-same-owner -xzf "$ARCHIVE" -C "$STAGE"',
    '',
    '# 备份当前线上运行时，用于异常自动回滚',
    'cp -p "$REMOTE_DIR/server.js" "$ROLLBACK/server.js"',
    'cp -a "$REMOTE_DIR/lib" "$ROLLBACK/lib"',
    'mkdir -p "$ROLLBACK/public"',
    'for f in "$STAGE"/public/*; do',
    '  base="$(basename "$f")"',
    '  if [ -e "$REMOTE_DIR/public/$base" ]; then',
    '    cp -p "$REMOTE_DIR/public/$base" "$ROLLBACK/public/$base"',
    '  fi',
    'done',
    '',
    'rollback() {',
    '  trap - ERR',
    '  echo "[deploy] 部署异常或健康检查失败，正在自动回滚..." >&2',
    '  docker stop "$CONTAINER" >/dev/null 2>&1 || true',
    '  cat "$ROLLBACK/server.js" > "$REMOTE_DIR/server.js"',
    '  find "$REMOTE_DIR/lib" -maxdepth 2 \\( -name "*.js" -o -name "build-meta.json" \\) -delete 2>/dev/null || true',
    '  cp -a "$ROLLBACK/lib/." "$REMOTE_DIR/lib/"',
    '  for f in "$ROLLBACK"/public/*; do',
    '    [ -e "$f" ] || continue',
    '    cp -p "$f" "$REMOTE_DIR/public/$(basename "$f")"',
    '  done',
    '  docker start "$CONTAINER" >/dev/null 2>&1 || true',
    '  echo "[deploy] 已回滚至上一版本，最近容器日志：" >&2',
    '  docker logs --tail 30 "$CONTAINER" >&2 || true',
    '  rm -rf "$ARCHIVE" "$STAGE" "$ROLLBACK"',
    '  exit 1',
    '}',
    '',
    'trap rollback ERR',
    'docker stop "$CONTAINER" >/dev/null',
    '',
    'TS="$(date +%Y%m%d-%H%M%S)"',
    'BACKUP="$REMOTE_DIR/data-backup-$TS.tar.gz"',
    'tar -czf "$BACKUP" -C "$REMOTE_DIR" data',
    'echo "[deploy] 数据已备份：$BACKUP ($(stat -c%s "$BACKUP") bytes)"',
    '',
    '# server.js 是 Docker 单文件 bind-mount，必须原地覆写以保住 inode',
    'cat "$STAGE/server.js" > "$REMOTE_DIR/server.js"',
    'find "$REMOTE_DIR/lib" -maxdepth 2 \\( -name "*.js" -o -name "build-meta.json" \\) -delete',
    'cp -a "$STAGE/lib/." "$REMOTE_DIR/lib/"',
    'for f in "$STAGE"/public/*; do',
    '  base="$(basename "$f")"',
    '  cp -p "$f" "$REMOTE_DIR/public/$base"',
    'done',
    '',
    'docker start "$CONTAINER" >/dev/null',
    'trap - ERR',
    '',
    'TOKEN="$(tr -d "\\r\\n" < "$REMOTE_DIR/data/auth-token")"',
    'HEALTH=""',
    'OK=0',
    'for i in $(seq 1 15); do',
    '  if HEALTH="$(curl -fsS --max-time 3 -H "Authorization: Bearer $TOKEN" "$HEALTH_URL" 2>/dev/null)"; then',
    '    if printf "%s" "$HEALTH" | grep -q \'"ok":true\' \\',
    '      && printf "%s" "$HEALTH" | grep -q "\\"version\\":\\"$EXPECT_VERSION\\"" \\',
    '      && printf "%s" "$HEALTH" | grep -q "\\"commit\\":\\"$EXPECT_COMMIT\\""; then',
    '      OK=1',
    '      break',
    '    fi',
    '  fi',
    '  sleep 1',
    'done',
    '',
    'if [ "$OK" -ne 1 ]; then',
    '  echo "[deploy] /api/health 验收未通过（实际返回：${HEALTH:-<空>}）" >&2',
    '  rollback',
    'fi',
    '',
    'rm -rf "$ARCHIVE" "$STAGE" "$ROLLBACK"',
    'echo "[deploy] 线上验收通过：$HEALTH"',
  ].join('\n') + '\n';

  console.log(`→ 执行远端切换与健康验收...`);
  const execRemote = spawnSync('ssh', [HOST, 'bash -s'], {
    input: remoteScript,
    encoding: 'utf8',
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  if (execRemote.status !== 0) fail(`远端部署失败（exit ${execRemote.status}）`);
  console.log(`✓ 部署完成：v${version} (${commit})`);
} finally {
  cleanupLocal();
}
