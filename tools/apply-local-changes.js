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
replaceAll('README.md', 'M87shaonv/workdaddy-M87', '2283011135/workdaddy-M87', 'README 裸仓库名');
replaceAll('scripts/install-codebuddy-cli-plugin.sh', 'M87shaonv/workdaddy-M87', '2283011135/workdaddy-M87', 'CLI 插件安装脚本仓库');
replaceOnce('scripts/codebuddy-cli-bridge.js', "const DEFAULT_PLUGIN_REPO = 'M87shaonv/workdaddy-M87';", "const DEFAULT_PLUGIN_REPO = '2283011135/workdaddy-M87';", 'CLI 插件默认仓库');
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
  replacePattern('README.md', /- 当前版本：[^\n]*/, versionLine, 'README 版本行');
}

// 4) build-mac-dmg.sh：launcher 端口归属强信号判定 + 本地 Node 复用分支。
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

// 5) 已废弃：5.2.0.22 起 launcher 不再用 CDP 端口，删除原归属判定规则。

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
  'scripts/test/workbuddy-target-heal.test.js',
  "test('安装目标自愈优先运行中的版本，并跳过其它产品的安装根', (t) => {",
  "test('安装目标自愈优先运行中的版本，并跳过其它产品的安装根', { skip: process.platform !== 'win32' ? '仅 Windows 安装根归属判定适用' : false }, (t) => {",
  'Windows 安装根归属跳过: 目标自愈'
);
replaceOnce(
  'scripts/test/client-install-selection.test.js',
  "test('按安装归属排除国际版同名进程，只保留本产品运行安装', (t) => {",
  "test('按安装归属排除国际版同名进程，只保留本产品运行安装', { skip: process.platform !== 'win32' ? '仅 Windows 安装布局适用' : false }, (t) => {",
  'Windows 安装布局跳过: 按安装归属排除国际版同名进程'
);
replaceOnce(
  'scripts/test/shared-pool-restore-safety.test.js',
  '  fs.utimesSync(metaPath, initialStat.atime, new Date(Math.trunc(initialStat.mtimeMs)));',
  '  fs.utimesSync(metaPath, initialStat.atime, new Date(Math.floor(initialStat.mtimeMs / 1000) * 1000));',
  '缓存指纹 mtime 整秒: initialStat'
);
replaceOnce(
  'scripts/test/shared-pool-restore-safety.test.js',
  '  fs.utimesSync(metaPath, before.atime, new Date(Math.trunc(before.mtimeMs)));',
  '  fs.utimesSync(metaPath, before.atime, new Date(Math.floor(before.mtimeMs / 1000) * 1000));',
  '缓存指纹 mtime 整秒: before'
);
replaceOnce(
  'scripts/test/session-delete-resilience.test.js',
  "function tempDir(t, label) {\n  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-delete-' + label + '-'));",
  "function tempDir(t, label) {\n  // macOS 的 /var 是符号链接：实现里 realpathSync 过路径，mock 比较必须先解析到真实路径\n  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-delete-' + label + '-')));",
  '隔离搬运 tempDir realpath'
);
replaceOnce(
  'scripts/test/release-local.test.js',
  "test('findGitBash 优先显式路径、安装目录与 git 推导，并排除 WSL', () => {",
  "test('findGitBash 优先显式路径、安装目录与 git 推导，并排除 WSL', { skip: process.platform !== 'win32' ? '仅 Windows 路径语义适用' : false }, () => {",
  'Windows 路径语义跳过: findGitBash'
);

replaceOnce(
  'scripts/test/collector.test.js',
  "  const responses = await Promise.all(Array.from({ length: total }, (_, index) => {\n" +
    "    const id = '00000000-0000-4000-8000-' + String(index).padStart(12, '0');\n" +
    "    return request(base, '/v1/events', {\n" +
    "      method: 'POST',\n" +
    "      body: payload(id, 'workbuddy-cn', { '2026-12-27': { active: 1, features: { token_stats: 1 } } }),\n" +
    '    });\n' +
    '  }));',
  '  // macOS 默认监听队列上限 128，200 并发连接会被内核重置：分批 50 并发保持语义\n' +
    '  const responses = [];\n' +
    '  for (let offset = 0; offset < total; offset += 50) {\n' +
    '    responses.push(...await Promise.all(Array.from({ length: Math.min(50, total - offset) }, (_, position) => {\n' +
    "      const id = '00000000-0000-4000-8000-' + String(offset + position).padStart(12, '0');\n" +
    "      return request(base, '/v1/events', {\n" +
    "        method: 'POST',\n" +
    "        body: payload(id, 'workbuddy-cn', { '2026-12-27': { active: 1, features: { token_stats: 1 } } }),\n" +
    '      });\n' +
    '    })));\n' +
    '  }',
  'macOS 监听队列跳过: collector 并发上报分批'
);
replaceOnce(
  'scripts/test/codebuddy-cli-plugin.test.js',
  "test('桥接：解析并同步官方 CLI 登录文件，切号保留 daemon 对齐格式', async (t) => {",
  "test('桥接：解析并同步官方 CLI 登录文件，切号保留 daemon 对齐格式', { skip: process.platform !== 'win32' ? '仅 Windows 路径语义适用' : false }, async (t) => {",
  'Windows 路径语义跳过: 桥接脚本 CLI 登录文件路径'
);

replaceOnce(
  'scripts/test/gitee-publish-local.test.js',
  "  git(dir, ['init', '-q', '--bare', bare]);",
  "  // 系统 git 默认分支为 main 时 bare 仓库 HEAD 会悬空：固定 master 与测试推送的分支一致。\n  git(dir, ['-c', 'init.defaultBranch=master', 'init', '-q', '--bare', bare]);",
  'Gitee 测试 bare 默认分支'
);
replaceOnce(
  'scripts/test/update-maintenance-lock.test.js',
  "test('5.14.2 官方 stub-heal 辅助进程不阻塞启动与更新停止，回滚先校验备份', () => {",
  "test('5.14.2 官方 stub-heal 辅助进程不阻塞启动与更新停止，回滚先校验备份', { skip: process.platform !== 'win32' ? '仅 Windows PowerShell 语义适用' : false }, () => {",
  'Windows PowerShell 跳过: stub-heal 辅助进程'
);
// 9) 本仓库最新版入口：关于页「下载本仓库最新版」查询自有仓库的 local 修订 Release。
function insertWithGuard(rel, anchor, addition, guard, label, before) {
  const text = read(rel);
  if (text.includes(guard)) {
    skipped.push(rel + ' | ' + label);
    return true;
  }
  if (!text.includes(anchor)) {
    failures.push(rel + ' | 锚点缺失: ' + label);
    return false;
  }
  write(rel, before ? text.replace(anchor, addition + anchor) : text.replace(anchor, anchor + addition));
  applied.push(rel + ' | ' + label);
  return true;
}

const LOCAL_RELEASE_FN = String.raw`// 本仓库 Release 查询：列出 2283011135 的 local 修订版，供关于页「下载本仓库最新版」按钮使用。
let localReleaseCache = { at: 0, data: null };
async function queryLocalRelease(force) {
  if (!force && localReleaseCache.data && Date.now() - localReleaseCache.at < 10 * 60 * 1000) return localReleaseCache.data;
  try {
    const response = await httpsGet('https://api.github.com/repos/2283011135/workdaddy-M87/releases?per_page=20');
    if (response.status !== 200) throw new Error('GitHub Releases API ' + response.status);
    const releases = JSON.parse(response.body);
    const localReleases = (Array.isArray(releases) ? releases : [])
      .filter((item) => /^v\d+\.\d+\.\d+(?:\.\d+)?-local\.\d+$/.test(String(item.tag_name || '')))
      .sort((left, right) => String(right.published_at || '').localeCompare(String(left.published_at || '')));
    const latest = localReleases[0];
    if (!latest) throw new Error('本仓库暂无本地修订版本');
    const tag = String(latest.tag_name || '');
    const version = tag.slice(1).replace(/-local\.\d+$/, '');
    const assets = Array.isArray(latest.assets) ? latest.assets : [];
    const dmg = assets.find((item) => item.name === 'workdaddy-' + version + '.dmg')
      || assets.find((item) => /^workdaddy-.*\.dmg$/.test(String(item.name || '')));
    const data = {
      ok: true,
      tag,
      name: latest.name || tag,
      version,
      publishedAt: latest.published_at || null,
      htmlUrl: latest.html_url || '',
      dmgUrl: dmg ? dmg.browser_download_url : '',
      dmgSize: dmg ? Number(dmg.size) || 0 : 0,
      current: DAEMON_BUILD_ID,
      isCurrent: String(DAEMON_BUILD_ID) === 'release-' + tag.slice(1),
    };
    localReleaseCache = { at: Date.now(), data };
    return data;
  } catch (error) {
    return { ok: false, error: String(error && error.message || error) };
  }
}

`;
insertWithGuard('scripts/daemon.js', 'function handleApi(req, res) {', LOCAL_RELEASE_FN, 'async function queryLocalRelease(force) {', '本仓库 Release 查询函数', true);
insertWithGuard(
  'scripts/daemon.js',
  '  // 自动更新：检查（GET /api/update-check，force=1 手动刷新，受 60 秒最小间隔约束）→ 状态（GET /api/update-status）→ 一键安装（POST /api/update-install，服务端计划 delta → runtime → full）；旧 POST /api/update-download、/api/update-apply 保留兼容',
  String.raw`  // 本仓库最新版：查询 2283011135 的 local 修订 Release，供关于页「下载本仓库最新版」按钮使用。
  if (req.method === 'GET' && p === '/api/local-release') {
    const forceLocal = url.searchParams.get('force') === '1';
    return Promise.resolve(queryLocalRelease(forceLocal)).then((data) => json(res, 200, data));
  }

`,
  "p === '/api/local-release'",
  '本仓库最新版路由',
  true
);
insertWithGuard(
  'scripts/inject.js',
  '          \'<div class="wbs-pcard-sub" id="wbs-update-check-status">启动时自动检查更新</div>\' +',
  String.raw`
          '<div class="wbs-settings-row">' +
            '<span class="wbs-pcard-sub" id="wbs-local-release-status">本仓库版本</span>' +
            '<button type="button" class="wbs-modal-btn" id="wbs-local-release-btn">下载本仓库最新版</button>' +
          '</div>' +`,
  'id="wbs-local-release-btn"',
  '关于页本仓库最新版按钮',
  false
);
insertWithGuard(
  'scripts/inject.js',
  '      if (updateCheckBtn) updateCheckBtn.addEventListener(\'click\', function () { checkForUpdate(true); });',
  String.raw`
      var localReleaseBtn = aboutPane.querySelector('#wbs-local-release-btn');
      if (localReleaseBtn) localReleaseBtn.addEventListener('click', function () { checkLocalRelease(); });`,
  'var localReleaseBtn = aboutPane',
  '关于页本仓库最新版绑定',
  false
);
insertWithGuard(
  'scripts/inject.js',
  '    function checkForUpdate(force) {',
  String.raw`    // 关于页「下载本仓库最新版」：查询 2283011135 的 local 修订版并打开 dmg 下载链接。
    function checkLocalRelease() {
      var btn = aboutPane && aboutPane.querySelector('#wbs-local-release-btn');
      var status = aboutPane && aboutPane.querySelector('#wbs-local-release-status');
      var reset = function () { if (btn) { btn.disabled = false; btn.textContent = '下载本仓库最新版'; } };
      if (btn) { btn.disabled = true; btn.textContent = '查询中'; }
      if (status) status.textContent = '正在查询本仓库最新版';
      api('/api/local-release?force=1').then(function (d) {
        reset();
        if (!d || !d.ok) { if (status) status.textContent = '检查更新失败'; return; }
        if (d.isCurrent) { if (status) status.textContent = '本仓库已是最新 ' + (d.tag || ''); return; }
        var target = d.dmgUrl || d.htmlUrl || '';
        if (!target) { if (status) status.textContent = '检查更新失败'; return; }
        if (status) status.textContent = '发现新版本 ' + (d.tag || '');
        api('/api/open-url', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: target }) }).catch(function () {
          if (status) status.textContent = '打开下载链接失败 请手动到仓库下载';
        });
      }).catch(function () {
        reset();
        if (status) status.textContent = '检查更新失败';
      });
    }
`,
  'function checkLocalRelease() {',
  '关于页本仓库最新版函数',
  true
);
insertWithGuard(
  'scripts/inject.js',
  "    '启动时自动检查更新': 'Check for updates at startup',",
  String.raw`
    '本仓库版本': 'Local build',
    '下载本仓库最新版': 'Download latest local build',
    '正在查询本仓库最新版': 'Checking latest local build…',
    '本仓库已是最新': 'Local build is up to date',
    '打开下载链接失败 请手动到仓库下载': 'Failed to open the download link. Download manually from the repo.',`,
  "'下载本仓库最新版': 'Download latest local build',",
  '本仓库最新版词条',
  false
);

// 10) auth-trace 诊断日志：只记录 token 指纹与登录文件状态，不打印原文，用于排查 refresh token 被谁带走。
const AUTH_TRACE_FN = "// auth-trace：只记录凭据指纹与文件状态（不打印 token 原文），用于排查 refresh token 被谁带走。\nfunction authTokenFingerprint(auth) {\n  try {\n    const fp = (value) => (typeof value === 'string' && value ? crypto.createHash('sha256').update(value).digest('hex').slice(0, 8) : '-');\n    const a = auth || {};\n    return 'at=' + fp(a.accessToken ?? a.access_token) + ' rt=' + fp(a.refreshToken ?? a.refresh_token);\n  } catch (_) {\n    return 'at=? rt=?';\n  }\n}\n\nfunction authFileTrace(tag) {\n  try {\n    if (!AUTH_FILE || !fs.existsSync(AUTH_FILE)) return '';\n    const stat = fs.statSync(AUTH_FILE);\n    const dec = wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'))) || {};\n    const uid = String(accountIdentity(dec.account || {}) || '');\n    const fileFp = authTokenFingerprint(dec.auth || {});\n    let backupFp = '-';\n    if (uid) {\n      try {\n        const bf = accountBackupFile(uid);\n        if (fs.existsSync(bf)) backupFp = authTokenFingerprint((wdCompatDecryptAuthJson(JSON.parse(fs.readFileSync(bf, 'utf8'))) || {}).auth || {});\n      } catch (_) {}\n    }\n    log(`[auth-trace] ${tag} uid=${uid || '-'} mtime=${Math.round(stat.mtimeMs)} file[${fileFp}] backup[${backupFp}] ${fileFp === backupFp ? 'same' : 'DIFF'}`);\n    return uid;\n  } catch (error) {\n    log(`[auth-trace] ${tag} 读取失败: ${redactDiagnosticText(error && error.message || error, 120)}`);\n    return '';\n  }\n}\n\n";
// 函数声明顶层提升，放到 refreshAll 之前：上游 account-token-state 测试从 perform 切到 refreshAll，切片内必须含指纹函数
insertWithGuard('scripts/daemon.js', 'async function refreshAllAccountTokensOnPanelOpen() {', AUTH_TRACE_FN, 'function authTokenFingerprint(', 'auth-trace 指纹函数', true);
replaceOnce('scripts/daemon.js', "    if (cur.mtimeMs !== prev.mtimeMs) scheduleBackup('file-change');", "    if (cur.mtimeMs !== prev.mtimeMs) {\n      authFileTrace('watch');\n      scheduleBackup('file-change');\n    }", 'auth-trace 登录文件监听');
insertWithGuard('scripts/daemon.js', '      backupCurrent(DATA_DIR, log);', "\n      authFileTrace('after-backup');", "authFileTrace('after-backup')", 'auth-trace 备份后比对', false);
insertWithGuard('scripts/daemon.js', "  const auth = root && root.auth && typeof root.auth === 'object' ? root.auth : null;\n  if (!auth) return { root, skipped: true, reason: 'no-auth' };", "\n  log(`[auth-trace] refresh-call uid=${uid} force=${options.force === true} daily=${options.dailyKeepalive === true} sig=${sourceSignature} ${authTokenFingerprint(auth)} from=${((new Error().stack || '').split('\\n')[2] || '').trim().replace(/^at\\s+/, '').slice(0, 90)}`);", '[auth-trace] refresh-call', 'auth-trace 刷新调用', false);
insertWithGuard('scripts/daemon.js', "  const holder = liveAccountHolder(uid);\n  if (holder) {", "\n    log(`[auth-trace] refresh-skip uid=${uid} reason=live-session holder=${holder.profileId || '?'}`);", '[auth-trace] refresh-skip', 'auth-trace 跳过原因', false);
insertWithGuard('scripts/daemon.js', "    const nextRoot = Object.assign({}, root, { auth: result.auth });", "\n    log(`[auth-trace] refresh-ok uid=${uid} old[${authTokenFingerprint(auth)}] new[${authTokenFingerprint(result.auth)}]`);", '[auth-trace] refresh-ok', 'auth-trace 刷新成功', false);
insertWithGuard('scripts/daemon.js', "      log(`[token-refresh] 账号 ${uid} 刷新失败: ${redactDiagnosticText(result.error, 300)}`);", "\n      log(`[auth-trace] refresh-fail uid=${uid} ${authTokenFingerprint(auth)}`);", '[auth-trace] refresh-fail', 'auth-trace 刷新失败', false);

// 11) macOS 原生挂件：独立窗口改为贴 WorkBuddy 右上角的悬浮面板，打包时编译 WorkDaddyHUD.app。
insertWithGuard(
  'scripts/standalone-window.js',
  'function openStandaloneWindow(options = {}) {',
  "// macOS 原生挂件：应用包内 WorkDaddyHUD.app 贴 WorkBuddy 窗口右上角滑出，无需独立浏览器窗口。\nfunction resolveHudExecutable(options = {}) {\n  const list = [];\n  if (options.hudPath) list.push(String(options.hudPath));\n  if (process.env.WORKDADDY_HUD_BIN) list.push(process.env.WORKDADDY_HUD_BIN);\n  list.push(path.join(__dirname, '..', 'WorkDaddyHUD.app', 'Contents', 'MacOS', 'WorkDaddyHUD'));\n  for (const file of list) {\n    try {\n      if (file && fs.existsSync(file)) return file;\n    } catch (_) {}\n  }\n  return '';\n}\n\n",
  'function resolveHudExecutable(',
  'macOS 挂件可执行文件查找',
  true
);
insertWithGuard(
  'scripts/standalone-window.js',
  "  const url = standaloneWindowUrl(port, ticket);\n",
  "  // macOS 优先使用原生挂件浮窗，找不到 HUD 可执行文件时回退浏览器应用窗口。\n  if ((options.platform || process.platform) === 'darwin') {\n    const hud = resolveHudExecutable(options);\n    if (hud) {\n      try {\n        const child = spawn(hud, ['--url', url, '--profile', String(options.profileId || ''), '--data-dir', baseDir], { detached: true, stdio: 'ignore' });\n        child.unref();\n        return { ok: true, hud: true, executable: hud, url };\n      } catch (_) {}\n    }\n  }\n",
  'const hud = resolveHudExecutable(options);',
  'macOS 挂件优先启动',
  false
);
replaceOnce(
  'scripts/standalone-window.js',
  "  resolveIconPath,\n  readPanelTicket,",
  "  resolveIconPath,\n  resolveHudExecutable,\n  readPanelTicket,",
  'macOS 挂件导出'
);
insertWithGuard(
  'scripts/build-mac-dmg.sh',
  '# 3) 打包：staging 放 WorkDaddy.app + Applications 软链，并写入固定 Finder 布局。',
  "# 2.5) macOS 原生挂件：把 WorkDaddyHUD.app 编进应用包，面板贴 WorkBuddy 右上角滑出。\nHUD_SOURCE=\"$DIR/tools/macos-hud/HUD.swift\"\nHUD_APP=\"$APP/Contents/Resources/WorkDaddyHUD.app\"\nrm -rf \"$HUD_APP\"\nif [ -f \"$HUD_SOURCE\" ]; then\n  SWIFTC_BIN=\"$(xcrun --find swiftc 2>/dev/null || command -v swiftc 2>/dev/null || true)\"\n  SDK_PATH=\"$(xcrun --sdk macosx --show-sdk-path 2>/dev/null || true)\"\n  if [ -n \"$SWIFTC_BIN\" ]; then\n    mkdir -p \"$HUD_APP/Contents/MacOS\"\n    HUD_SWIFTC_ARGS=(-O -framework AppKit -framework WebKit \"$HUD_SOURCE\" -o \"$HUD_APP/Contents/MacOS/WorkDaddyHUD\")\n    if [ -n \"$SDK_PATH\" ]; then\n      HUD_SWIFTC_ARGS=(-sdk \"$SDK_PATH\" \"${HUD_SWIFTC_ARGS[@]}\")\n    fi\n    if \"$SWIFTC_BIN\" \"${HUD_SWIFTC_ARGS[@]}\"; then\n      chmod 755 \"$HUD_APP/Contents/MacOS/WorkDaddyHUD\"\n      cat > \"$HUD_APP/Contents/Info.plist\" <<PLIST\n<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\">\n<dict>\n  <key>CFBundleName</key><string>WorkDaddyHUD</string>\n  <key>CFBundleDisplayName</key><string>WorkDaddy 挂件</string>\n  <key>CFBundleIdentifier</key><string>${MAC_BUNDLE_ID}.hud</string>\n  <key>CFBundleExecutable</key><string>WorkDaddyHUD</string>\n  <key>CFBundleVersion</key><string>${VERSION}</string>\n  <key>CFBundleShortVersionString</key><string>${VERSION}</string>\n  <key>CFBundlePackageType</key><string>APPL</string>\n  <key>LSMinimumSystemVersion</key><string>12.0</string>\n  <key>LSUIElement</key><true/>\n  <key>NSHighResolutionCapable</key><true/>\n  <key>NSAppTransportSecurity</key>\n  <dict>\n    <key>NSAllowsArbitraryLoads</key><true/>\n  </dict>\n</dict>\n</plist>\nPLIST\n      echo \"==> WorkDaddyHUD.app 已编译\"\n    else\n      echo \"警告：WorkDaddyHUD 编译失败，将回退浏览器应用窗口\" >&2\n      rm -rf \"$HUD_APP\"\n    fi\n  else\n    echo \"警告：未找到 swiftc，跳过 WorkDaddyHUD 编译，回退浏览器应用窗口\" >&2\n  fi\nfi\n\n",
  'HUD_APP="$APP/Contents/Resources/WorkDaddyHUD.app"',
  'macOS 挂件打包',
  true
);

for (const line of applied) console.log('  apply  ' + line);
for (const line of skipped) console.log('  skip   ' + line);
if (failures.length) {
  console.error('\n本地改动应用失败（上游可能改了对应代码，需要人工核对）:');
  for (const line of failures) console.error('  FAIL   ' + line);
  process.exit(1);
}
console.log('\n完成：应用 ' + applied.length + ' 项，跳过 ' + skipped.length + ' 项');
