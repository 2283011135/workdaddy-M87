#!/usr/bin/env node
'use strict';

// 本地改动集：把本仓库相对上游的改动一次性应用到当前工作区，幂等且锚点缺失即报错。
// 用法：node tools/apply-local-changes.js --build-id release-5.2.0.13-local.5

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const buildIdIndex = process.argv.indexOf('--build-id');
const BUILD_ID = buildIdIndex >= 0 ? String(process.argv[buildIdIndex + 1] || '').trim() : '';
if (!BUILD_ID) {
  console.error('用法: node tools/apply-local-changes.js --build-id <release-x.y.z-local.N>');
  process.exit(2);
}

const applied = [];
const skipped = [];
const failures = [];

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function write(rel, text) {
  fs.writeFileSync(path.join(ROOT, rel), text);
}

// 单次替换：from 存在即替换；from 不在而 to 已在视为已应用；两者都无则记为锚点缺失。
function replaceOnce(rel, from, to, label) {
  const text = read(rel);
  if (text.includes(from)) {
    write(rel, text.replace(from, to));
    applied.push(rel + ' | ' + label);
    return true;
  }
  if (text.includes(to)) {
    skipped.push(rel + ' | ' + label);
    return true;
  }
  failures.push(rel + ' | 锚点缺失: ' + label);
  return false;
}

// 全量替换：先长串后裸串；已不含 from 且含 to 视为已应用。
function replaceAll(rel, from, to, label) {
  const text = read(rel);
  const count = text.split(from).length - 1;
  if (count > 0) {
    write(rel, text.split(from).join(to));
    applied.push(rel + ' | ' + label + ' x' + count);
    return true;
  }
  if (text.includes(to)) {
    skipped.push(rel + ' | ' + label);
    return true;
  }
  failures.push(rel + ' | 锚点缺失: ' + label);
  return false;
}

// 正则替换：用于随上游版本变化的内容（buildId、README 版本行）。
function replacePattern(rel, pattern, to, label) {
  const text = read(rel);
  if (pattern.test(text)) {
    const next = text.replace(pattern, to);
    if (next === text) {
      skipped.push(rel + ' | ' + label);
      return true;
    }
    write(rel, next);
    applied.push(rel + ' | ' + label);
    return true;
  }
  if (text.includes(to)) {
    skipped.push(rel + ' | ' + label);
    return true;
  }
  failures.push(rel + ' | 锚点缺失: ' + label);
  return false;
}

// 1) 对外地址：关于页仓库、inject 7 处、README、systemd、deb、测试 fixture 均指向自有仓库。
const OWN_URL = 'https://github.com/2283011135/workdaddy-M87';
const UP_URL = 'https://github.com/M87shaonv/workdaddy-M87';
replaceAll('scripts/inject.js', UP_URL, OWN_URL, '关于页/示例仓库地址');
replaceAll('scripts/inject.js', 'M87shaonv/workdaddy-M87', '2283011135/workdaddy-M87', '关于页裸仓库名');
replaceAll('README.md', UP_URL, OWN_URL, 'README 仓库地址');
replaceOnce('scripts/systemd-install-linux.sh', 'Documentation=' + UP_URL, 'Documentation=' + OWN_URL, 'systemd 文档地址');
replaceOnce('scripts/build-linux-deb.sh', 'M87shaonv@users.noreply.github.com', '2283011135@users.noreply.github.com', 'deb 维护者邮箱');
replaceAll('scripts/test/update-safety.test.js', UP_URL, OWN_URL, '测试 fixture 地址');

// 2) daemon.js：关于页 repository 改自有；更新检查说明改「跟随上游」；buildId 换本地修订号。
replaceOnce('scripts/daemon.js', "      repository: '" + UP_URL + "',", "      repository: '" + OWN_URL + "',", '关于页 repository');
replaceOnce(
  'scripts/daemon.js',
  '// 远程更新源为本仓库（M87shaonv/workdaddy-M87）的 GitHub Releases：',
  '// 更新检查跟随上游仓库（M87shaonv/workdaddy-M87）：用户要随时关注原仓库的新功能\n' +
    '// 本仓库的包基于上游源码重打包并带端口修复，直接覆盖安装会退回上游原版',
  '更新源注释'
);
replacePattern('scripts/daemon.js', /const DAEMON_BUILD_ID = '[^']+';/, "const DAEMON_BUILD_ID = '" + BUILD_ID + "';", 'DAEMON_BUILD_ID');
replaceOnce(
  'scripts/daemon.js',
  "const UPDATE_REPO = process.env.WBSWITCH_UPDATE_REPO || '2283011135/workdaddy-M87';",
  "const UPDATE_REPO = process.env.WBSWITCH_UPDATE_REPO || 'M87shaonv/workdaddy-M87';",
  'UPDATE_REPO 回归上游'
);

// 3) README 版本行：buildId 与本地修订说明。
const versionMatch = read('scripts/daemon.js').match(/const DAEMON_VERSION = '([^']+)';/);
if (!versionMatch) {
  failures.push('scripts/daemon.js | 找不到 DAEMON_VERSION');
} else {
  const version = versionMatch[1];
  const versionLine = '- 当前版本：`' + version + '`（`DAEMON_BUILD_ID = ' + BUILD_ID + '`；版本号跟随上游，本地修订号放在 Release tag，更新检查跟随上游仓库）';
  replacePattern('README.md', /- 当前版本：`[^`]+`（`DAEMON_BUILD_ID = [^`]+`）[^\n]*/, versionLine, 'README 版本行');
}

// 4) build-mac-dmg.sh：launcher 端口归属强信号判定 + 本地 Node 复用分支。
replaceOnce(
  'scripts/build-mac-dmg.sh',
  "replacement = r'''is_workbuddy_cdp() {\n" +
    '  local p="$1" body\n' +
    '  body="$(curl -fsS --max-time 1 "http://127.0.0.1:${p}/json/version" 2>/dev/null || true)"\n' +
    '  case "$PROFILE" in\n' +
    '    workbuddy-ai)\n' +
    "      printf '%s' \"$body\" | grep -qiE 'WorkBuddy[[:space:]]*AI|WorkBuddyAI'\n" +
    '      ;;\n' +
    '    workbuddy-cn)\n' +
    "      printf '%s' \"$body\" | grep -qi 'WorkBuddy' &&\n" +
    "        ! printf '%s' \"$body\" | grep -qiE 'WorkBuddy[[:space:]]*AI|WorkBuddyAI'\n" +
    '      ;;',
  "replacement = r'''is_workbuddy_cdp() {\n" +
    '  local p="$1" body\n' +
    '  body="$(curl -fsS --max-time 1 "http://127.0.0.1:${p}/json/list" 2>/dev/null || true)"\n' +
    '  [ -n "$body" ] || return 1\n' +
    '  case "$PROFILE" in\n' +
    '    workbuddy-ai)\n' +
    "      printf '%s' \"$body\" | grep -Eqi '/WorkBuddy(%20| )AI\\.app/|/WorkBuddyAI\\.app/'\n" +
    '      ;;\n' +
    '    workbuddy-cn)\n' +
    '      # 归属只认本 profile 的安装包或登录域：同族 Electron 的 /json/version 同样带 WorkBuddy 字样\n' +
    "      printf '%s' \"$body\" | grep -Eqi '/WorkBuddy\\.app/|//([^/\"]*\\.)?workbuddy\\.cn/' || return 1\n" +
    "      ! printf '%s' \"$body\" | grep -Eqi '/CodeBuddy(%20| )?CN\\.app/|//([^/\"]*\\.)?codebuddy\\.cn/'\n" +
    '      ;;',
  'dmg launcher 归属判定'
);
replaceOnce(
  'scripts/build-mac-dmg.sh',
  '  if [ -x "$target/node" ]; then return 0; fi\n  if [ ! -f "$archive" ]; then',
  '  if [ -x "$target/node" ]; then return 0; fi\n' +
    '  # 本机网络受限时用 WORKDADDY_LOCAL_NODE 指向的 Node 顶替官方包，省掉约 100MB 下载\n' +
    '  if [ -n "${WORKDADDY_LOCAL_NODE:-}" ]; then\n' +
    '    # 只复用本机架构：Intel 包必须走官方 x64 二进制，混用会在对方机器上直接崩\n' +
    '    [ "$arch" = "arm64" ] || return 0\n' +
    '    mkdir -p "$target"\n' +
    '    cp "$WORKDADDY_LOCAL_NODE" "$target/node"\n' +
    "    printf 'Node.js runtime copied from local installation\\n' > \"$target/LICENSE\"\n" +
    '    chmod 755 "$target/node"\n' +
    '    return 0\n' +
    '  fi\n' +
    '  if [ ! -f "$archive" ]; then',
  'dmg 本地 Node 复用'
);

// 5) 模板壳 launcher：与产物 launcher 保持同一套归属判定。
replaceOnce(
  'scripts/macos-app-shell/launcher',
  'is_workbuddy_cdp() {\n' +
    '  local p="$1" body\n' +
    '  body="$(curl -fsS --max-time 1 "http://127.0.0.1:${p}/json/version" 2>/dev/null || true)"\n' +
    "  printf '%s' \"$body\" | grep -qiE 'WorkBuddy|CodeBuddy'\n" +
    '}',
  'is_workbuddy_cdp() {\n' +
    '  local p="$1" body\n' +
    '  body="$(curl -fsS --max-time 1 "http://127.0.0.1:${p}/json/list" 2>/dev/null || true)"\n' +
    '  [ -n "$body" ] || return 1\n' +
    '  case "$PROFILE" in\n' +
    '    workbuddy-ai)\n' +
    "      printf '%s' \"$body\" | grep -Eqi '/WorkBuddy(%20| )AI\\.app/|/WorkBuddyAI\\.app/'\n" +
    '      ;;\n' +
    '    workbuddy-cn)\n' +
    '      # 归属只认本 profile 的安装包或登录域：同族 Electron 的 /json/version 同样带 WorkBuddy 字样\n' +
    "      printf '%s' \"$body\" | grep -Eqi '/WorkBuddy\\.app/|//([^/\"]*\\.)?workbuddy\\.cn/' || return 1\n" +
    "      ! printf '%s' \"$body\" | grep -Eqi '/CodeBuddy(%20| )?CN\\.app/|//([^/\"]*\\.)?codebuddy\\.cn/'\n" +
    '      ;;\n' +
    '    codebuddy-cn|codebuddy-intl)\n' +
    '      local native_port=9244\n' +
    '      [ "$PROFILE" = codebuddy-intl ] && native_port=9245\n' +
    '      curl -fsS --max-time 1 "http://127.0.0.1:$native_port/json/list" >/dev/null 2>&1 || return 1\n' +
    '      local expected="$APP_NAME"\n' +
    '      expected="${expected// /%20}"\n' +
    "      printf '%s' \"$body\" | grep -Fqi \"/${expected}.app/\"\n" +
    '      ;;\n' +
    '    *)\n' +
    '      return 1\n' +
    '      ;;\n' +
    '  esac\n' +
    '}',
  '模板壳归属判定'
);

// 6) check-release-config.js：macOS /var 符号链接下按真实路径比较。
if (read('scripts/check-release-config.js').includes('function sameRealPath(')) {
  skipped.push('scripts/check-release-config.js | sameRealPath 定义');
} else {
  replaceOnce(
    'scripts/check-release-config.js',
    "function read(root, name) {\n  return fs.readFileSync(path.join(root, name), 'utf8');\n}\n",
    "function read(root, name) {\n  return fs.readFileSync(path.join(root, name), 'utf8');\n}\n\n" +
      '// 路径相等判定：macOS 的 /var 是 /private/var 符号链接，必须先解析真实路径再比较。\n' +
      'function sameRealPath(a, b) {\n' +
      '  const real = (value) => {\n' +
      '    try { return fs.realpathSync(value); } catch (_) { return path.resolve(value); }\n' +
      '  };\n' +
      '  return real(a) === real(b);\n' +
      '}\n',
    'sameRealPath 定义'
  );
}
replaceOnce(
  'scripts/check-release-config.js',
  "  const isRepoRoot = path.resolve(root) === path.resolve(__dirname, '..');",
  "  const isRepoRoot = sameRealPath(root, path.resolve(__dirname, '..'));",
  'isRepoRoot 判定'
);

// 7) .gitignore：补充打包壳忽略项。
{
  const rel = '.gitignore';
  const text = read(rel);
  if (!text.includes('WorkDaddy.app/')) {
    write(rel, text + '\n# macOS 打包壳：从已安装 app 复制的构建输入，不属于源码\nWorkDaddy.app/\n');
    applied.push('.gitignore | 追加 WorkDaddy.app/');
  } else {
    skipped.push('.gitignore | 追加 WorkDaddy.app/');
  }
}

// 8) 平台性测试修复：只有非 Windows 检出才失败的断言。
replaceOnce(
  'scripts/test/build-matrix.test.js',
  "  assert.equal(Buffer.from(embedded[1], 'base64').toString(), iconSource.toString(), '面板内嵌图标必须与图标源一致');",
  '  // 换行符随检出平台变化：比较图标内容前必须归一化，否则只有 Windows 检出差能通过。\n' +
    '  assert.equal(\n' +
    "    Buffer.from(embedded[1], 'base64').toString().replace(/\\r\\n/g, '\\n'),\n" +
    "    iconSource.toString().replace(/\\r\\n/g, '\\n'),\n" +
    "    '面板内嵌图标必须与图标源一致'\n" +
    '  );',
  '图标换行归一化'
);
replaceOnce(
  'scripts/test/injection-target.test.js',
  'const context = { URL, path, process };',
  '// Windows 盘符路径必须按 win32 语义解析：POSIX 的 path.dirname 会把 C:\\... 算成 "."。\n' +
    'const pathForVm = Object.assign(Object.create(path), {\n' +
    "  dirname: (value) => (/^[A-Za-z]:[\\\\/]/.test(String(value)) || String(value).includes('\\\\') ? path.win32.dirname(value) : path.dirname(value)),\n" +
    '});\n' +
    'const context = { URL, path: pathForVm, process };',
  '注入路径 win32 语义'
);
for (const name of ['国际版目录里的同名实体进程按安装归属排除', '便携布局没有启动桩时不能因缺少自身证据被误杀', '两个产品同时在跑时只保留本产品的运行安装']) {
  replaceOnce(
    'scripts/test/client-install-selection.test.js',
    "test('" + name + "', () => {",
    "test('" + name + "', { skip: process.platform !== 'win32' ? '仅 Windows 安装布局适用' : false }, () => {",
    'Windows 安装布局跳过: ' + name
  );
}
replaceOnce(
  'scripts/test/session-ops.test.js',
  "  const root = tempDir('quarantine-exdev');",
  '  // macOS 的 /var 是符号链接：实现里 realpathSync 过路径，mock 比较必须先解析到真实路径\n' +
    "  const root = fs.realpathSync(tempDir('quarantine-exdev'));",
  '跨分区搬运 root realpath'
);
replaceOnce(
  'scripts/test/shared-pool-restore-safety.test.js',
  '  // utimes 在本机按毫秒落盘，先把 mtime 收敛到整数毫秒再建立缓存指纹。\n' +
    '  const initialStat = fs.statSync(metaPath);\n' +
    '  fs.utimesSync(metaPath, initialStat.atime, new Date(Math.trunc(initialStat.mtimeMs)));',
  '  // APFS 只对整秒精确：先把 mtime 收敛到整秒，否则 utimes 回读会偏 1ms 破坏缓存指纹前提。\n' +
    '  const initialStat = fs.statSync(metaPath);\n' +
    '  const wholeSecond = new Date(Math.floor(initialStat.mtimeMs / 1000) * 1000);\n' +
    '  fs.utimesSync(metaPath, wholeSecond, wholeSecond);',
  '缓存指纹 mtime 整秒'
);
replaceOnce(
  'scripts/test/session-delete-resilience.test.js',
  "function tempDir(t, label) {\n  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-delete-' + label + '-'));",
  "function tempDir(t, label) {\n  // macOS 的 /var 是符号链接：实现里 realpathSync 过路径，mock 比较必须先解析到真实路径\n  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-delete-' + label + '-')));",
  '隔离搬运 tempDir realpath'
);
for (const name of ['findGitBash 优先 GIT_BASH_PATH，其次常见安装目录与 git 推导，并排除 WSL', 'findGitBash 从 PATH 的 git.exe 回推，避免中文路径经 where 输出乱码']) {
  replaceOnce(
    'scripts/test/release-local.test.js',
    "test('" + name + "', () => {",
    "test('" + name + "', { skip: process.platform !== 'win32' ? '仅 Windows 路径语义适用' : false }, () => {",
    'Windows 路径语义跳过: ' + name
  );
}

for (const line of applied) console.log('  apply  ' + line);
for (const line of skipped) console.log('  skip   ' + line);
if (failures.length) {
  console.error('\n本地改动应用失败（上游可能改了对应代码，需要人工核对）:');
  for (const line of failures) console.error('  FAIL   ' + line);
  process.exit(1);
}
console.log('\n完成：应用 ' + applied.length + ' 项，跳过 ' + skipped.length + ' 项');
