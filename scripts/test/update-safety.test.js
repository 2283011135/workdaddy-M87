'use strict';

// 更新安全行为锁：版本/清单选包、下载重定向与体积限制、安装宽限、恢复包身份与哈希校验。
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test'), vm = require('node:vm');
const S = require('../update-service.js');
const { UPDATE_STAGES, UPDATE_STAGE_TIMEOUT_MS, UPDATE_ATTEMPT_TIMEOUT_MS, UPDATE_ATTEMPT_RECEIPT_PREFIX } = S;

const root = path.join(__dirname, '..');
const readSource = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const daemon = readSource('daemon.js');
const downloaderSource = (daemon.match(/function downloadUrlToFile\([\s\S]*?\n}\n\nfunction downloadUpdateWindows/) || [''])[0]
  .replace(/\n\nfunction downloadUpdateWindows$/, '');
assert.ok(downloaderSource, '共享下载函数必须存在');

function temporaryDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-update-safety-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeHttps(responses) {
  const calls = [];
  return {
    calls,
    get(url, options, callback) {
      calls.push(url);
      const request = Object.assign(new EventEmitter(), { setTimeout() {}, destroy() {} });
      const response = responses.shift();
      assert.ok(response, 'unexpected request: ' + url);
      process.nextTick(() => {
        const stream = new PassThrough();
        stream.statusCode = response.statusCode || 200;
        stream.headers = response.headers || {};
        callback(stream);
        stream.end(response.body || Buffer.alloc(0));
      });
      return request;
    },
  };
}

function loadDownloader(https) {
  const sandbox = {
    fs, path, URL,
    require: (name) => { assert.equal(name, 'https'); return https; },
    DAEMON_VERSION: 'test', UPDATE_STALL_TIMEOUT: 90000, UPDATE_MAX_DOWNLOAD_BYTES: 500 * 1024 * 1024,
    validateAssetUrl: (value) => /^https:\/\/([a-z]+\.)?(github\.com|githubusercontent\.com|gitee\.com)\//.test(value),
  };
  vm.createContext(sandbox);
  vm.runInContext(downloaderSource + '\nthis.download = downloadUrlToFile;', sandbox);
  return sandbox.download;
}

function releaseOf(version, names) {
  return {
    tag_name: 'v' + version,
    assets: names.map((name) => ({
      name,
      browser_download_url: 'https://github.com/2283011135/workdaddy-M87/releases/download/v' + version + '/' + name,
    })),
  };
}

test('版本比较识别三段四段、前导 v 与预发布后缀', () => {
  assert.equal(S.compareVersions('v5.2.0.16', '5.2.0.15'), 1);
  assert.equal(S.compareVersions('5.2.0.16', '5.2.0.16'), 0); assert.equal(S.compareVersions('5.2.0.9', '5.2.0.10'), -1);
  assert.equal(S.compareVersions('5.2.0', '5.2.0.0'), 0);
  assert.equal(S.compareVersions('5.2.0.1-beta', '5.2.0.1'), 0);
});

test('更新清单优先选包，版本不符或清单无效时回退历史前缀且不串包', () => {
  const HASH = 'a'.repeat(64);
  const slot = (asset, size) => ({ asset, size, sha256: HASH });
  const raw = {
    schema: 1, version: '5.2.0.16',
    products: { 'workbuddy-cn': {
      windows: { setup: slot('WorkDaddy-CN-Setup-5.2.0.16.exe', 10), portable: slot('WorkDaddy-CN-Portable-5.2.0.16.zip', 20) },
      linux: { amd64: slot('WorkDaddy-CN_5.2.0.16_amd64.deb', 30) },
      macos: { dmg: slot('workdaddy-cn-5.2.0.16.dmg', 40) },
    } },
  };
  const manifest = S.parseUpdateManifest(JSON.stringify(raw));
  const release = releaseOf('5.2.0.16', ['WorkDaddy-CN-Setup-5.2.0.16.exe', 'WorkDaddy-CN-Portable-5.2.0.16.zip', 'WorkDaddy-CN_5.2.0.16_amd64.deb', 'workdaddy-cn-5.2.0.16.dmg']);
  const setup = S.resolveReleaseAsset(release, { profileId: 'workbuddy-cn', manifest });
  assert.equal(manifest.version, '5.2.0.16');
  assert.equal(setup.asset.name, 'WorkDaddy-CN-Setup-5.2.0.16.exe');
  assert.equal(setup.fromManifest, true);
  assert.equal(setup.sha256, HASH);
  assert.equal(S.resolveReleaseAsset(release, { profileId: 'workbuddy-cn', portable: true, manifest }).asset.name, 'WorkDaddy-CN-Portable-5.2.0.16.zip');
  assert.equal(S.resolveReleaseAsset(release, { profileId: 'workbuddy-cn', deb: true, arch: 'x64', manifest }).asset.name, 'WorkDaddy-CN_5.2.0.16_amd64.deb');
  assert.equal(S.resolveReleaseAsset(release, { profileId: 'workbuddy-cn', dmg: true, manifest }).asset.name, 'workdaddy-cn-5.2.0.16.dmg');
  assert.equal(S.resolveReleaseAsset(release, { profileId: 'workbuddy-ai', manifest }), null, '清单没有该产品时不猜');
  const fallback = S.resolveReleaseAsset(releaseOf('5.2.0.15', ['workdaddy-Setup-5.2.0.15.exe']), { profileId: 'workbuddy-cn', manifest });
  assert.equal(fallback.asset.name, 'workdaddy-Setup-5.2.0.15.exe');
  assert.deepEqual({ fromManifest: fallback.fromManifest, sha256: fallback.sha256 }, { fromManifest: false, sha256: null });

  // 非法清单整份丢弃。
  const badPath = JSON.parse(JSON.stringify(raw));
  badPath.products['workbuddy-cn'].windows.setup.asset = '../escape.exe';
  const badHash = JSON.parse(JSON.stringify(raw));
  badHash.products['workbuddy-cn'].windows.setup.sha256 = 'not-a-hash';
  assert.equal(S.parseUpdateManifest(badPath), null);
  assert.equal(S.parseUpdateManifest(badHash), null);
  assert.equal(S.parseUpdateManifest({ ...raw, schema: 2 }), null);
  assert.equal(S.parseUpdateManifest('{'), null);

  // 不串包：现行统一后缀名与历史旧名都能选中，但不同产品互不抢占。
  const current = releaseOf('5.2.0.16', ['WorkDaddy-CN-Setup-5.2.0.16.exe', 'WorkDaddy-AI-Setup-5.2.0.16.exe', 'CodeDaddy-CN-Setup-5.2.0.16.exe', 'CodeDaddy-AI-Setup-5.2.0.16.exe']);
  for (const [profileId, expected] of [
    ['workbuddy-cn', 'WorkDaddy-CN-Setup-5.2.0.16.exe'], ['workbuddy-ai', 'WorkDaddy-AI-Setup-5.2.0.16.exe'],
    ['codebuddy-cn', 'CodeDaddy-CN-Setup-5.2.0.16.exe'], ['codebuddy-intl', 'CodeDaddy-AI-Setup-5.2.0.16.exe'],
  ]) assert.equal(S.selectReleaseAsset(current, { profileId }).name, expected);
  const partial = releaseOf('5.2.0.16', ['WorkDaddy-AI-Setup-5.2.0.16.exe', 'CodeDaddy-CN-Setup-5.2.0.16.exe']);
  assert.equal(S.selectReleaseAsset(partial, { profileId: 'workbuddy-cn' }), null);
  assert.equal(S.selectReleaseAsset(partial, { profileId: 'codebuddy-intl' }), null);
  const historical = releaseOf('5.2.0.15', ['workdaddy-Setup-5.2.0.15.exe', 'workdaddyai-Portable-5.2.0.15.zip', 'codedaddycn-Setup-5.2.0.15.exe', 'codedaddy-Portable-5.2.0.15.zip']);
  for (const [profileId, opts, expected] of [
    ['workbuddy-cn', {}, 'workdaddy-Setup-5.2.0.15.exe'], ['workbuddy-ai', { portable: true }, 'workdaddyai-Portable-5.2.0.15.zip'],
    ['codebuddy-cn', {}, 'codedaddycn-Setup-5.2.0.15.exe'], ['codebuddy-intl', { portable: true }, 'codedaddy-Portable-5.2.0.15.zip'],
  ]) assert.equal(S.selectReleaseAsset(historical, { profileId, ...opts }).name, expected);
  for (const [profileId, prefixes] of Object.entries({
    'workbuddy-cn': ['WorkDaddy-CN', 'WorkDaddy'], 'workbuddy-ai': ['WorkDaddy-AI', 'workdaddyai'],
    'codebuddy-cn': ['CodeDaddy-CN', 'codedaddycn'], 'codebuddy-intl': ['CodeDaddy-AI', 'CodeDaddy'],
  })) assert.deepEqual(S.releaseAssetPrefixesFor(profileId), prefixes);
  assert.deepEqual(S.releaseAssetPrefixesFor('unknown'), []);
});

test('Linux deb 与 macOS dmg 按产品、架构选包，缺架构不猜', () => {
  const deb = releaseOf('5.2.0.16', [
    'WorkDaddy-CN_5.2.0.16_amd64.deb', 'WorkDaddy-AI_5.2.0.16_amd64.deb',
    'CodeDaddy-CN_5.2.0.16_arm64.deb', 'CodeDaddy-AI_5.2.0.16_arm64.deb',
  ]);
  assert.equal(S.selectReleaseAsset(deb, { profileId: 'workbuddy-cn', deb: true, arch: 'x64' }).name, 'WorkDaddy-CN_5.2.0.16_amd64.deb');
  assert.equal(S.selectReleaseAsset(deb, { profileId: 'workbuddy-ai', deb: true, arch: 'amd64' }).name, 'WorkDaddy-AI_5.2.0.16_amd64.deb');
  assert.equal(S.selectReleaseAsset(deb, { profileId: 'codebuddy-cn', deb: true, arch: 'aarch64' }).name, 'CodeDaddy-CN_5.2.0.16_arm64.deb');
  assert.equal(S.selectReleaseAsset(deb, { profileId: 'codebuddy-intl', deb: true, arch: 'arm64' }).name, 'CodeDaddy-AI_5.2.0.16_arm64.deb');
  assert.equal(S.selectReleaseAsset(deb, { profileId: 'workbuddy-cn', deb: true, arch: 'arm64' }), null); assert.equal(S.selectReleaseAsset(deb, { profileId: 'workbuddy-cn', deb: true }), null);
  const dmg = releaseOf('5.2.0.16', ['workdaddy-cn-5.2.0.16.dmg', 'codedaddy-ai-5.2.0.16.dmg']);
  assert.equal(S.selectReleaseAsset(dmg, { profileId: 'workbuddy-cn', dmg: true }).name, 'workdaddy-cn-5.2.0.16.dmg');
  assert.equal(S.selectReleaseAsset(dmg, { profileId: 'codebuddy-intl', dmg: true }).name, 'codedaddy-ai-5.2.0.16.dmg');
});

test('共享下载器只跟随白名单重定向，限制体积并清理残留', async (t) => {
  const dir = temporaryDir(t);
  const dest = path.join(dir, 'asset.part');
  const redirect = fakeHttps([
    { statusCode: 302, headers: { location: 'https://objects.githubusercontent.com/asset' } },
    { body: Buffer.from('verified-package') },
  ]);
  const result = await loadDownloader(redirect)('https://github.com/release/asset', dest);
  assert.equal(result.size, 16);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'verified-package');
  assert.equal(redirect.calls.length, 2);
  const cases = [
    ['白名单外重定向', [{ statusCode: 302, headers: { location: 'https://evil.example/asset' } }], {}, /白名单/, 1],
    ['流式超限', [{ body: Buffer.alloc(32, 1) }], { maxBytes: 8 }, /大小限制/, 1],
    ['零字节响应', [{ body: Buffer.alloc(0) }], { maxBytes: 8 }, /下载文件为空/, 1],
    ['content-length 超限', [{ headers: { 'content-length': '64' }, body: Buffer.alloc(64) }], { maxBytes: 8 }, /大小限制/, 1]];

  for (const [index, [label, responses, options, pattern, calls]] of cases.entries()) {
    const part = path.join(dir, 'part-' + index + '.part');
    const https = fakeHttps(responses);
    await assert.rejects(loadDownloader(https)('https://github.com/release/asset', part, options), pattern, label);
    assert.equal(fs.existsSync(part), false, label + ' 不能留下残留文件');
    assert.equal(https.calls.length, calls, label + ' 不能继续请求');
  }
  for (const [url, expected] of [
    ['https://api.github.com/repos/a/b', true], ['https://objects.githubusercontent.com/x.zip', true],
    ['https://gitee.com/a/b.zip', true], ['https://files.gitee.com/a.zip', true],
    ['https://evil.example.com/payload.zip', false], ['http://github.com/a.zip', false],
    ['https://github.com:8443/a.zip', false], ['https://user:pass@github.com/a.zip', false]])
    assert.equal(S.validateAssetUrl(url), expected, url);
});

test('更新尝试统一期限与阶段预算，失败策略正确且进度不伪造', () => {
  const now = Date.parse('2026-12-08T00:00:00.000Z');
  const attempt = S.createUpdateAttempt({ attemptId: 'a1', pid: 9, now });
  const installing = S.transitionUpdateAttempt(attempt, UPDATE_STAGES.INSTALL, { now });
  assert.equal(attempt.deadlineAt, new Date(now + UPDATE_ATTEMPT_TIMEOUT_MS).toISOString());
  assert.equal(installing.stageDeadlineAt, new Date(now + 600000).toISOString());
  assert.equal(UPDATE_STAGE_TIMEOUT_MS.install, 600000);
  assert.equal(S.isUpdateAttemptActive(attempt, now + 240000), true);
  assert.equal(S.getUpdateAttemptTiming(installing, now + 180000).stageExpired, false);
  assert.equal(S.getUpdateAttemptTiming(installing, now + 600000).stageExpired, true);
  const tight = S.transitionUpdateAttempt(
    S.createUpdateAttempt({ attemptId: 'a2', now, deadlineAt: new Date(now + 240000).toISOString() }), UPDATE_STAGES.INSTALL, { now });
  assert.equal(tight.stageDeadlineAt, tight.deadlineAt);
  assert.equal(S.isUpdateAttemptActive(tight, now + 240000), false);
  const failed = S.failUpdateAttempt(installing, '安装器超时', { now: now + 1000, errorCode: 'timeout', rollbackSucceeded: true });
  const receipt = S.parseUpdateAttemptReceipts('[apply] old\n[apply] ' + UPDATE_ATTEMPT_RECEIPT_PREFIX + JSON.stringify(failed) + '\n', 'a1');
  assert.equal(receipt.stage, 'install');
  assert.equal(receipt.error, '安装器超时');
  assert.equal(receipt.retryable, true);
  assert.equal(S.failUpdateAttempt(attempt, '无回执', { errorCode: 'no-receipt', now }).manualRequired, true);
  assert.equal(S.failUpdateAttempt(attempt, '回滚失败', { errorCode: 'timeout', rollbackSucceeded: false, now }).errorCode, 'rollback-failed');
  assert.deepEqual(S.getUpdateAttemptProgress({ stage: UPDATE_STAGES.COPY }), { percent: null, known: false, indeterminate: true });
  assert.deepEqual(S.getUpdateAttemptProgress({ stage: UPDATE_STAGES.DONE }), { percent: 100, known: true, indeterminate: false });
  const apply = readSource('apply-update.ps1');
  const block = apply.match(/\$script:StageTimeoutMs = @\{([\s\S]*?)\n\}/);
  assert.ok(block, 'PowerShell 必须声明统一阶段预算');
  for (const match of block[1].matchAll(/^\s*([a-z]+)\s*=\s*(\d+)\s*$/gm)) {
    assert.equal(Number(match[2]), UPDATE_STAGE_TIMEOUT_MS[match[1]], '阶段预算不一致: ' + match[1]);
  }
});

function applyScriptSandbox(dir) {
  const start = daemon.indexOf('const APPLY_SCRIPT_GRACE_MS');
  const aliveStart = daemon.indexOf('function applyScriptProcessAlive(attemptId) {');
  const aliveEnd = daemon.indexOf('\n}', aliveStart) + 2;
  assert.ok(start > 0 && aliveStart > start && aliveEnd > aliveStart);
  const sandbox = { fs, path, process, UPDATE_DIR: dir };
  vm.createContext(sandbox);
  vm.runInContext(
    daemon.slice(start, aliveStart) + daemon.slice(aliveStart, aliveEnd) +
      '\nthis.applyScriptGraceExpired = applyScriptGraceExpired;' +
      '\nthis.applyScriptProcessAlive = applyScriptProcessAlive;' +
      '\nthis.APPLY_SCRIPT_GRACE_MS = APPLY_SCRIPT_GRACE_MS;', sandbox
  );
  return sandbox;
}

test('安装脚本宽限 10 分钟有界，存活判定必须匹配 attemptId', (t) => {
  const dir = temporaryDir(t);
  const sandbox = applyScriptSandbox(dir);
  const deadline = 1_000_000;
  assert.equal(sandbox.APPLY_SCRIPT_GRACE_MS, 600000);
  assert.equal(sandbox.applyScriptGraceExpired(deadline, deadline + 599999), false);
  assert.equal(sandbox.applyScriptGraceExpired(deadline, deadline + 600000), true);
  assert.equal(sandbox.applyScriptGraceExpired(null, Date.now()), false);
  const receiptPath = path.join(dir, 'apply-attempt.json');
  assert.equal(sandbox.applyScriptProcessAlive('a1'), false);
  fs.writeFileSync(receiptPath, JSON.stringify({ attemptId: 'old', pid: process.pid }));
  assert.equal(sandbox.applyScriptProcessAlive('a1'), false, 'PID 复用不能算本次脚本');
  fs.writeFileSync(receiptPath, JSON.stringify({ attemptId: 'a1', pid: process.pid }));
  assert.equal(sandbox.applyScriptProcessAlive('a1'), true);
});

test('watchdog 宽限 10 分钟且回滚阶段不提前判失败', () => {
  const source = readSource('watchdog.js');
  assert.match(source, /UPDATE_SCRIPT_GRACE_MS = 10 \* 60 \* 1000/);
  assert.match(source, /if \(isUpdateAttemptActive\(attempt, Date\.now\(\)\)\) return attempt;/);
  assert.match(source, /errorCode: 'script-still-running'/);
});

test('恢复与安装前核对安装包身份，缺可信 SHA-256 拒绝安装', () => {
  assert.match(daemon, /const matchesProfile = releaseAssetPrefixesFor\(PROFILE\.id\)/);
  assert.match(daemon, /const matchesProfileAsset = releaseAssetPrefixesFor\(PROFILE\.id\)/);
  assert.match(daemon, /linuxDebPrefixesFor\(PROFILE\.id\)\.some\(/);
  assert.match(daemon, /const sameVersionPlan = cachedCmp === 0 && !!updatePlan/);
  assert.match(daemon, /if \(cachedCmp < 0 \|\| \(cachedCmp === 0 && !sameVersionPlan\)\) return false;/, '恢复包版本必须高于当前版本，仅同版本重建计划例外');
  assert.doesNotMatch(daemon, /updatePrefix \+ `Setup-/, '安装前核对不能写死小写包名前缀');
  assert.doesNotMatch(daemon, /Gitee 镜像未提供 SHA-256 跳过完整性校验/);
  const applyBlock = daemon.slice(daemon.indexOf('async function applyUpdateWindowsInternal'));
  assert.match(applyBlock, /restoreDownloadedUpdateState\(\);/, '安装入口发现内存态缺失时必须先从磁盘恢复');
  const hashBlock = daemon.slice(daemon.indexOf('// 安装前复核哈希'), daemon.indexOf('// 复用安装目录内已有的 apply-update.ps1'));
  assert.match(hashBlock, /const expectedSha = \/\\b\[a-f0-9\]\{64\}\\b\/i\.test\(String\(updateState\.assetSha256 \|\| ''\)\)/);
  assert.match(hashBlock, /if \(!expectedSha\) \{/, '缺哈希必须直接进错误态');
  assert.match(hashBlock, /if \(!verifySha256\(packagePath, expectedSha\)\) \{/, '有摘要必须真的比对安装包');
  assert.doesNotMatch(hashBlock, /expectedSha \|\|/, '不能拿别的值兜底成 expectedSha');
});

test('更新脚本在 %TEMP% 启动，VBS 参数转义并拒绝控制字符且保持纯 ASCII CRLF', () => {
  const vbs = readSource('apply-update.vbs');
  const apply = readSource('apply-update.ps1');
  assert.ok(vbs.indexOf('shell.CurrentDirectory = shell.ExpandEnvironmentStrings("%TEMP%")') <
    vbs.indexOf('rc = shell.Run(cmd, 0, False)'), 'VBS 必须先切走工作目录再启动 PowerShell');
  assert.match(readSource('launcher-hidden.vbs'), /shell\.CurrentDirectory = shell\.ExpandEnvironmentStrings\("%TEMP%"\)/);
  assert.match(apply, /Set-Location -LiteralPath \$env:TEMP/);
  assert.match(apply, /\[Environment\]::CurrentDirectory = \$env:TEMP/);
  assert.match(daemon, /cwd: os\.tmpdir\(\) \}\)/);
  assert.match(vbs, /Replace\(text, """", """"""\)/);
  assert.match(vbs, /InStr\(text, vbCr\) > 0 Or InStr\(text, vbLf\) > 0 Or InStr\(text, vbTab\) > 0/);
  assert.doesNotMatch(vbs, /cmd = cmd & " """ & WScript\.Arguments/);
  const raw = fs.readFileSync(path.join(root, 'apply-update.vbs'));
  assert.equal(Array.from(raw).some((byte) => byte > 0x7f), false, 'apply-update.vbs 不能包含非 ASCII 字节'); assert.equal((raw.toString('latin1').match(/(?<!\r)\n/g) || []).length, 0, 'apply-update.vbs 必须使用 CRLF');
});

test('Windows 增量与轻量运行时更新：按 delta → runtime → full 选档并保留各档信息', () => {
  const service = readSource('update-service.js');
  const checkStart = daemon.indexOf('const capabilities = IS_WIN && !IS_PORTABLE_WIN ? windowsUpdateCapabilities()');
  const checkBlock = daemon.slice(checkStart, daemon.indexOf("updateDebug('check-result'", checkStart));
  assert.ok(checkBlock.length > 0, '检查选档块必须可切片');
  for (const pattern of [
    /const deltaCandidate = IS_WIN && !IS_PORTABLE_WIN && selectedAsset/,
    /const useDelta = !!\(deltaCandidate && !deltaBlocked\)/,
    /const runtimeCandidate = IS_WIN && !IS_PORTABLE_WIN && selectedAsset/,
    /const useRuntime = !!\(runtimeCandidate && !runtimeBlocked && !useDelta\)/,
    /updateState\.deltaUpdate = deltaUpdate/,
    /updateState\.runtimeUpdate = runtimeUpdate/,
    /updateState\.fullUpdate = fullUpdate/,
    /updateState\.updateMode = nextMode/,
    /updateState\.deltaFrom = useDelta \? deltaCandidate\.from : null/,
  ]) assert.match(checkBlock, pattern);
  const downloadBlock = daemon.slice(daemon.indexOf('function downloadUpdateWindows()'), daemon.indexOf('async function downloadUpdateWindowsInternal'));
  assert.match(downloadBlock, /drivePlanDownload\(\)/);
  assert.match(downloadBlock, /advancePlanTier\(/);
  assert.doesNotMatch(downloadBlock, /runtime-download-fallback/, '预下载失败不级联、不写永久标记');
  assert.match(service, /function normalizeUpdateMode\(value\)/);
  assert.match(service, /function windowsApplyScriptCapabilities\(source\)/);
  for (const pattern of [/function buildDeltaMirrors\(selectedCandidate\)/, /function windowsUpdateCapabilities\(\)/, /function normalizeCachedUpdateMode\(cache\)/, /function writeDeltaFallbackMarker\(version\)/]) {
    assert.match(daemon, pattern);
  }
  const applyStart = daemon.indexOf('async function applyUpdateWindowsInternal');
  const applyBlock = daemon.slice(applyStart, daemon.indexOf('// 多源同时可用时取最高版本', applyStart));
  assert.match(applyBlock, /const updateMode = normalizeUpdateMode\(updateState\.updateMode\)/);
  assert.match(applyBlock, /const deltaMode = updateMode === 'delta'/);
  assert.match(applyBlock, /args\.push\('-DeltaPatch', '-DeltaFromVersion'/);
  assert.match(applyBlock, /args\.push\('-RuntimePatch', '-ExpectedVersion', String\(updateState\.latest\)\)/);
  assert.doesNotMatch(applyBlock, /writeRuntimeFallbackMarker\(updateState\.latest\)/, 'spawn 前不再写永久回退标记');
  assert.match(applyBlock, /capabilities\.deltaPatch/, '增量更新必须探测本机脚本能力');
});

test('apply-update.ps1 轻量模式：严格校验条目、备份回滚且不打断 WorkBuddy', () => {
  const apply = readSource('apply-update.ps1');
  assert.match(apply, /\[switch\]\$RuntimePatch/);
  assert.match(apply, /\[string\]\$ExpectedVersion = ''/);
  for (const pattern of [
    /if \(\$isRuntimePatch -and \$isSetupPackage\)/,
    /if \(-not \$isRuntimePatch\) \{ Stop-WorkBuddyForUpdate \}/,
    /轻量更新包包含非法路径条目/,
    /segment\.EndsWith\('\.'\) -or \$segment\.EndsWith\(' '\)/,
    /轻量更新包不能覆盖内置运行时/,
    /轻量更新包包含保留文件/,
    /if \(\$isRuntimePatch\) \{ \$oldDir = "\$AppDir\.old-runtime" \}/,
    /\.old-\\d\{14\}\$/,
    /轻量更新包 profile-id \$sourceProfile 与目标 \$Profile 不一致/,
    /轻量更新包内部 daemon 版本 \$sourceDaemonVersion 与预期版本 \$ExpectedVersion 不一致/,
    /function Rollback-RuntimePatch/,
    /Rollback-RuntimePatch -BackupDir \$oldDir/,
    /created-files\.txt/,
  ]) assert.match(apply, pattern);
  assert.ok(apply.includes("^scripts/[^/]+\\.(exe|ps1|cmd|vbs|ico)$"), '顶层脚本与工具 exe 全按保留文件拒绝');
});

test('轻量更新回退标记与缓存切换：失败后自动改用完整包', (t) => {
  const dir = temporaryDir(t);
  const start = daemon.indexOf('function readRuntimeFallbackMarker');
  const switchAt = daemon.indexOf('function switchUpdateStateToFull');
  const end = daemon.indexOf('\n// 启动时读取上次成功的更新源', switchAt);
  assert.ok(start > 0 && switchAt > start && end > switchAt, '回退辅助函数必须可切片');
  const sandbox = {
    fs, path, Date, Number, Array, Object, String, WORKDADDY_DIR_WIN: dir, log: () => {}, UPDATE_DIR: dir,
    RUNTIME_FALLBACK_FILE: path.join(dir, 'runtime-fallback.json'), DELTA_FALLBACK_FILE: path.join(dir, 'delta-fallback.json'),
    UPDATE_CHECK_CACHE: path.join(dir, 'update-check.json'), DAEMON_VERSION: '5.2.0.20', PROFILE: { id: 'workbuddy-cn' },
    normalizeAssetSha256: (value) => /^[a-f0-9]{64}$/i.test(String(value || '')) ? String(value).toLowerCase() : null,
    updateState: { latest: '5.2.0.21', fullUpdate: null, downloaded: true, verified: true, packagePath: 'old.zip', error: 'old' },
    updateCachePayload: () => ({ ok: true }), semverCompare: S.compareVersions, normalizeUpdateMode: S.normalizeUpdateMode,
    windowsDeltaPatchSupported: () => false, deltaFallbackBlocked: () => false,
  };
  vm.createContext(sandbox);
  vm.runInContext(daemon.slice(start, end) + `
    this.api = { readRuntimeFallbackMarker, runtimeFallbackBlocked, writeRuntimeFallbackMarker, normalizeCachedUpdateMode, applyFullUpdateToState, windowsRuntimePatchSupported, switchUnavailableRuntimeToFull };
  `, sandbox);
  const api = sandbox.api;
  assert.equal(api.runtimeFallbackBlocked('5.2.0.21'), false);
  assert.equal(api.writeRuntimeFallbackMarker('5.2.0.21'), true);
  assert.equal(api.runtimeFallbackBlocked('5.2.0.21'), true);
  assert.equal(api.runtimeFallbackBlocked('5.2.0.22'), false, '不同版本不互相阻断');
  const sha = 'a'.repeat(64);
  const cache = {
    updateMode: 'runtime', latest: '5.2.0.21', assetName: 'WorkDaddy-CN-Runtime-5.2.0.21.zip',
    fullUpdate: { assetName: 'WorkDaddy-CN-Setup-5.2.0.21.exe', dmgUrl: 'https://github.com/org/repo/releases/download/v5.2.0.21/Setup.exe',
      dmgSize: 100, assetSha256: sha, assetFromManifest: true, assetProfileId: 'workbuddy-cn' },
  };
  const normalized = api.normalizeCachedUpdateMode(cache);
  assert.deepEqual([normalized.updateMode, normalized.assetName, normalized.assetSha256, normalized.fullUpdate], ['full', 'WorkDaddy-CN-Setup-5.2.0.21.exe', sha, null]);
  assert.equal(api.applyFullUpdateToState(cache.fullUpdate), true);
  assert.deepEqual([sandbox.updateState.updateMode, sandbox.updateState.packagePath, sandbox.updateState.downloaded], ['full', null, false]);
  // 重试链路：本地脚本不支持或同版本有失败标记时必须切完整包，不能复用残留 Runtime 包。
  const runtimeState = () => Object.assign(sandbox.updateState, { updateMode: 'runtime', fullUpdate: cache.fullUpdate, latest: '5.2.0.21', downloaded: true, verified: true, packagePath: 'old.zip' });
  runtimeState(); assert.equal(api.windowsRuntimePatchSupported(), false, '缺少脚本时不支持轻量');
  assert.equal(api.switchUnavailableRuntimeToFull('test'), true);
  assert.deepEqual([sandbox.updateState.updateMode, sandbox.updateState.downloaded], ['full', false]);
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scripts', 'apply-update.ps1'), 'param([switch]$RuntimePatch, [string]$ExpectedVersion)');
  runtimeState(); assert.equal(api.windowsRuntimePatchSupported(), true);
  runtimeState(); assert.equal(api.switchUnavailableRuntimeToFull('test'), true, '有失败标记时仍切完整包');
  fs.rmSync(sandbox.RUNTIME_FALLBACK_FILE, { force: true });
  runtimeState(); assert.equal(api.switchUnavailableRuntimeToFull('test'), false, '无标记且脚本支持时保留轻量包');
  assert.equal(sandbox.updateState.updateMode, 'runtime');
});

test('轻量更新包构建与发布流水线校验', () => {
  const installer = readSource('build-win-installer.ps1');
  const release = readSource('build-win-release.ps1');
  const workflow = readSource('..', '.github', 'workflows', 'release-windows.yml');
  for (const pattern of [/Runtime-\$version\.zip/, /scripts\/runtime\/node\/node\.exe/, /scripts\/apply-update\.ps1/, /scripts\/daemon\.js/]) assert.match(installer, pattern);
  assert.match(release, /Runtime-\$\{Version\}\.zip/);
  for (const pattern of [/Runtime-\$version\.zip/, /scripts\/runtime\/node\/node\.exe/, /release\/windows\/\*-Runtime-\*\.zip/]) assert.match(workflow, pattern);
});
