'use strict';

// Windows 安装脚本能力：能力标记、参数、回执协议、增量预检、恢复模式与温和关闭。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');
const applyPath = path.join(ROOT, 'apply-update.ps1'), boundaryPath = path.join(ROOT, 'windows-process-boundary.ps1');
const apply = fs.readFileSync(applyPath, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const boundary = fs.readFileSync(boundaryPath, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function extractPsFunction(source, name) {
  const normalized = source.replace(/\r\n/g, '\n');
  const start = normalized.indexOf(`function ${name} {`);
  assert.ok(start >= 0, `PowerShell 函数 ${name} 必须存在`);
  const end = normalized.indexOf('\n}\n', start);
  assert.ok(end > start, `PowerShell 函数 ${name} 必须以顶层 } 结束`);
  return normalized.slice(start, end + 3);
}

const psQuote = (value) => "'" + String(value).replace(/'/g, "''") + "'";

function tempDir(t, prefix = 'workdaddy-apply-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }));
  return dir;
}

function writeFile(root, rel, content) {
  const full = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function runPowerShellHarness(script, timeoutMs = 120000) {
  const harnessDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-apply-ps-'));
  try {
    const psPath = path.join(harnessDir, 'run.ps1');
    const encodingPrefix = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\r\n";
    fs.writeFileSync(psPath, '\uFEFF' + encodingPrefix + script, 'utf8');
    const res = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psPath], {
      encoding: 'utf8', timeout: timeoutMs, windowsHide: true,
    });
    if (res.error) throw res.error;
    assert.equal(res.status, 0, 'PowerShell harness 失败:\nstdout=' + res.stdout + '\nstderr=' + res.stderr);
    return res.stdout;
  } finally {
    fs.rmSync(harnessDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

function buildZipWithEntries(zipPath, items) {
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-zip-stage-'));
  try {
    const payload = items.map((item, index) => {
      const filePath = path.join(stageDir, `entry-${index}.bin`);
      fs.writeFileSync(filePath, item.content, 'utf8');
      return { name: item.name, file: filePath };
    });
    const manifestPath = path.join(stageDir, 'entries.json');
    fs.writeFileSync(manifestPath, JSON.stringify(payload), 'utf8');
    const script = [
      '$ErrorActionPreference = \'Stop\'',
      'Add-Type -AssemblyName System.IO.Compression',
      'Add-Type -AssemblyName System.IO.Compression.FileSystem',
      `$zipPath = ${psQuote(zipPath)}`,
      `$items = Get-Content -LiteralPath ${psQuote(manifestPath)} -Raw -Encoding UTF8 | ConvertFrom-Json`,
      '$zip = [IO.Compression.ZipFile]::Open($zipPath, [IO.Compression.ZipArchiveMode]::Create)',
      'try { foreach ($item in @($items)) { [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, [string]$item.file, [string]$item.name) | Out-Null } } finally { $zip.Dispose() }',
    ].join('\r\n');
    runPowerShellHarness(script, 30000);
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

function readAttempts(logPath, attemptId) {
  return fs.readFileSync(logPath, 'utf8').split(/\r?\n/)
    .map((line) => {
      const index = line.indexOf('ATTEMPT ');
      if (index < 0) return null;
      try { return JSON.parse(line.slice(index + 'ATTEMPT '.length).trim()); } catch (_) { return null; }
    })
    .filter((item) => item && (!attemptId || item.attemptId === attemptId));
}

test('能力标记、参数与互斥校验保持旧调用兼容', () => {
  assert.match(apply, /^\$WbsApplyCapabilities = 'deltaPatch,recoverOnly,receiptBeforeRestart'$/m); assert.doesNotMatch(apply, /(^|\n)\s*Expand-Archive\s/m, '解包不得调用 Expand-Archive（旧版 .NET 缺少三参 ExtractToDirectory 重载）');
  assert.ok(apply.indexOf('$WbsApplyCapabilities') > apply.indexOf('\n)\n'), '能力标记必须在 param 块之后');
  assert.match(apply, /\[Parameter\(Mandatory = \$false\)\]\[Alias\('SrcZip'\)\]\[string\]\$SrcPackage = ''/);
  for (const token of ['[switch]$DeltaPatch', "[string]$DeltaFromVersion = ''", '[switch]$RecoverOnly', '[switch]$RuntimePatch']) {
    assert.ok(apply.includes(token), '缺参数: ' + token);
  }
  for (const pattern of [
    /if \(\$isDeltaPatch -and \$isRuntimePatch\) \{ throw/,
    /if \(\$isRecoverOnly -and \(\$isDeltaPatch -or \$isRuntimePatch\)\) \{ throw/,
    /if \(\$isDeltaPatch -and \$isSetupPackage\) \{ throw/,
    /if \(\$isRuntimePatch -and \$isSetupPackage\) \{ throw/,
  ]) assert.match(apply, pattern);
  const recoverBranch = apply.indexOf('if ($isRecoverOnly) {');
  const srcEmptyCheck = apply.indexOf("if ([string]::IsNullOrWhiteSpace($SrcPackage)) { throw '更新包路径为空' }");
  assert.ok(recoverBranch > 0 && srcEmptyCheck > recoverBranch, 'RecoverOnly 必须先于 SrcPackage 校验处理');
});

test('回执字段齐全，顺序为文件恢复、rollback、启动验证、最后 final', () => {
  const rollbackReceipt = extractPsFunction(apply, 'Write-ApplyRollbackReceipt');
  for (const token of ["kind = 'rollback'", 'mode = $Mode', 'rollbackSucceeded = [bool]$RollbackSucceeded', 'filesRestored = [bool]$FilesRestored', 'createdRemoved = [int]$CreatedRemoved', "status = 'installing'", "stage = 'rollback'", 'pid = $PID', 'error = $null', 'errorCode = $null']) {
    assert.ok(rollbackReceipt.includes(token), 'rollback 回执缺少字段: ' + token);
  }
  const finalReceipt = extractPsFunction(apply, 'Write-ApplyFinalReceipt');
  for (const token of ["kind = 'final'", 'outcome = $Outcome', 'oldDaemonVerified = [bool]$OldDaemonVerified', 'errorCode = if ($ErrorCode)', "ValidateSet('restored', 'manualRequired', 'unmodified')", "$unmodified = $Outcome -eq 'unmodified'", 'manualRequired = ((-not $restored) -and (-not $unmodified))', 'rollbackSucceeded = $restored', "status = 'error'", "stage = 'rollback'", 'finishedAt = $now']) {
    assert.ok(finalReceipt.includes(token), 'final 回执缺少字段: ' + token);
  }
  for (const name of ['Rollback-App', 'Rollback-RuntimePatch']) {
    const fn = extractPsFunction(apply, name);
    const receiptIndex = fn.indexOf('Write-ApplyRollbackReceipt -Mode');
    const lockIndex = fn.indexOf('Remove-ApplyMaintenanceLock');
    const startIndex = fn.indexOf('Start-ApplyLauncher');
    const waitIndex = fn.indexOf('Wait-ApplyDaemonReady');
    assert.ok(receiptIndex > 0 && receiptIndex < lockIndex && lockIndex < startIndex && startIndex < waitIndex, name + ' 回执或启动顺序错误');
  }
  assert.match(extractPsFunction(apply, 'Rollback-DeltaPatch'), /Rollback-RuntimePatch .* -Mode 'delta'/);
  const catchStart = apply.indexOf('} catch {\n', apply.indexOf("Set-ApplyStage 'done'"));
  const finallyStart = apply.indexOf('\n} finally {', catchStart);
  const catchBody = apply.slice(catchStart, finallyStart);
  const failureIndex = catchBody.indexOf('Write-ApplyFailure -Stage $failureStage');
  const finalIndex = catchBody.indexOf('Write-ApplyFinalReceipt -Mode $rollbackMode');
  assert.ok(failureIndex > 0 && finalIndex > failureIndex, 'final 回执必须在 FAILED/ATTEMPT error 之后');
  const afterFinal = catchBody.slice(finalIndex);
  assert.doesNotMatch(afterFinal, /Write-ApplyAttempt|Set-ApplyStage|Write-ApplyLog/);
  assert.match(afterFinal, /Stop-ApplyTranscript[\s\S]*exit 1/);
  for (const pattern of [/Rollback-DeltaPatch -BackupDir \$oldDir/, /Rollback-RuntimePatch -BackupDir \$oldDir/, /Rollback-App -OldDir \$oldDir/]) assert.match(catchBody, pattern);
  assert.ok(catchBody.indexOf('Write-ApplyRollbackReceipt -Mode $rollbackMode') < catchBody.indexOf('Start-ApplyLauncher'));
  assert.match(apply, /Write-ApplyLog "done attempt=\$AttemptId"/);
});

test('DeltaPatch 预检规则覆盖路径、重复、上限、双向清单、sha256 与 removed 保护', () => {
  assert.match(apply, /\$script:DeltaMaxEntries = 2000/);
  assert.match(apply, /\$script:DeltaMaxTotalBytes = \[int64\]209715200/);
  const precheck = extractPsFunction(apply, 'Test-DeltaPatchPackage');
  for (const token of ['delta-manifest.json', '大小写不敏感重复条目', '条目数量超过上限', '解压体积超过上限', 'schema 必须为 1', 'manifest.from', 'manifest.to', 'manifest.profile', '缺少清单声明的文件', '清单未声明的文件', 'sha256 与清单不一致', 'Test-ApplySafeScriptRelativePath', 'Test-ApplyProtectedRemovedPath', 'scripts/daemon.js', 'DAEMON_BUILD_ID', 'profile-id']) {
    assert.ok(precheck.includes(token), '增量预检缺少规则: ' + token);
  }
  const protectedRemoved = extractPsFunction(apply, 'Test-ApplyProtectedRemovedPath');
  for (const pattern of [/scripts\/runtime/, /scripts\/win/, /apply-update/, /exe\|dll\|ps1\|cmd\|vbs\|ico/]) assert.match(protectedRemoved, pattern);
  assert.ok(apply.indexOf('Test-DeltaPatchPackage -PackagePath') < apply.indexOf("Set-ApplyStage 'stop'"), '预检必须在 stop 之前');
  assert.match(apply, /if \(\$isDeltaPatch\) \{ \$oldDir = "\$AppDir\.old-delta" \}/);
  assert.match(apply, /function Rollback-DeltaPatch/);
  const deltaBranch = apply.slice(apply.indexOf('} elseif ($isDeltaPatch) {'), apply.indexOf("\n  } else {\n    Set-ApplyStage 'backup'"));
  assert.ok(deltaBranch.indexOf("Set-ApplyStage 'backup'") < deltaBranch.indexOf("Set-ApplyStage 'copy'"));
  assert.ok(deltaBranch.includes('$deltaCopyItems') && deltaBranch.includes('$deltaPrecheck.Removed') && deltaBranch.includes('created-files.txt'));
});

test('清理传 --force 与 --strict，full 时间戳备份不被自动删除', () => {
  const cleanupFn = extractPsFunction(apply, 'Invoke-PackageScriptCleanup');
  for (const token of ['[switch]$Force', '[switch]$Strict', "if ($Force) { $cleanupArgs += '--force' }", "if ($Strict) { $cleanupArgs += '--strict' }", 'if ($Strict) { throw }']) {
    assert.ok(cleanupFn.includes(token), '清理函数缺能力: ' + token);
  }
  assert.match(apply, /Invoke-PackageScriptCleanup -Mode 'runtime'[^\n]*-BackupScriptsDir \(Join-Path \$oldDir 'scripts'\) -Force -Strict/);
  assert.match(apply, /Invoke-PackageScriptCleanup -Mode 'full'[^\n]*-NoBackup -Force -Strict/);
  assert.match(apply, /\.old-\\d\{14\}\$/);
  const catchStart = apply.indexOf('} catch {\n', apply.indexOf("Set-ApplyStage 'done'"));
  const catchBody = apply.slice(catchStart, apply.indexOf('\n} finally {', catchStart));
  assert.doesNotMatch(catchBody, /\.old-/, '回滚不得触碰 .old-<时间戳> 整目录备份');
  assert.doesNotMatch(catchBody, /Select-Object -Skip/);
  const recoverFn = extractPsFunction(apply, 'Invoke-ApplyRecoverOnly');
  assert.match(recoverFn, /if \(\$mode -ne 'full' -and \(Test-Path -LiteralPath \$backupDir\)\)/);
  assert.doesNotMatch(recoverFn, /old-\\d\{14\}|Select-Object -Skip/);
});

test('宿主温和关闭 8 秒有界、归属校验隔离，原生启动器优先重启', () => {
  const forUpdate = extractPsFunction(boundary, 'Stop-VerifiedWorkBuddyForUpdate');
  for (const pattern of [/\[int\]\$GraceSeconds = 8/, /CloseMainWindow\(\)/, /Start-Sleep -Milliseconds 250/, /Get-VerifiedWorkBuddyProcessRecords/, /Stop-VerifiedWorkBuddyProcesses/]) assert.match(forUpdate, pattern);
  const verified = extractPsFunction(boundary, 'Stop-VerifiedWorkBuddyProcesses');
  assert.match(verified, /WorkBuddy-app/);
  assert.match(verified, /AppDir/);
  assert.match(verified, /Profile/);
  const recordsFn = extractPsFunction(boundary, 'Get-VerifiedWorkBuddyProcessRecords');
  assert.match(recordsFn, /WorkBuddyAI-app/);
  assert.match(recordsFn, /WorkBuddy-app/);
  assert.match(recordsFn, /Test-WorkBuddyProcessOwnedByInstall/);
  const ownedFn = extractPsFunction(boundary, 'Test-WorkBuddyProcessOwnedByInstall');
  assert.match(ownedFn, /Get-WorkDaddyInstallRoot/);
  assert.match(ownedFn, /Get-WorkBuddyExclusiveBinaryNames/);
  const nativeStop = extractPsFunction(boundary, 'Stop-VerifiedNativeLauncher');
  const closeIndex = nativeStop.indexOf('CloseMainWindow');
  assert.ok(closeIndex > 0 && closeIndex < nativeStop.indexOf('Stop-VerifiedProcess'), '原生启动器先温和关闭再强制停止');
  assert.match(extractPsFunction(apply, 'Stop-WorkBuddyForUpdate'), /Stop-VerifiedWorkBuddyForUpdate -AppDir \$AppDir -Profile \$Profile -GraceSeconds 8/);
  assert.match(extractPsFunction(apply, 'Get-ApplyNativeLauncherPath'), /Resolve-ExpectedNativeLauncher/);
  const startLauncher = extractPsFunction(apply, 'Start-ApplyLauncher');
  const nativeIndex = startLauncher.indexOf('$nativeLauncher = Get-ApplyNativeLauncherPath');
  const vbsIndex = startLauncher.indexOf("'scripts\\launcher-hidden.vbs'");
  const cmdIndex = startLauncher.indexOf("'scripts\\launcher.cmd'");
  assert.ok(nativeIndex > 0 && nativeIndex < vbsIndex && vbsIndex < cmdIndex, '重启优先原生启动器');
  const restartIndex = apply.indexOf("Set-ApplyStage 'restart'");
  assert.ok(apply.indexOf('Start-ApplyLauncher -TargetDir $AppDir', restartIndex) > restartIndex);
});

test('真实 PowerShell：安装根归属与 WorkBuddy-app.exe 实体进程隔离', (t) => {
  if (process.platform !== 'win32') return t.skip('仅 Windows 需要 PowerShell 行为验证');
  const root = tempDir(t);
  const cnRoot = path.join(root, 'WorkBuddyCN');
  const aiRoot = path.join(root, 'WorkBuddyAI');
  const appDir = path.join(root, 'WorkDaddy');
  const bareRoot = path.join(root, 'BareHost');
  fs.mkdirSync(path.join(cnRoot, 'versions', '5.14.1'), { recursive: true });
  fs.mkdirSync(path.join(aiRoot, 'versions', '5.13.4'), { recursive: true });
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(bareRoot, { recursive: true });
  writeFile(cnRoot, 'WorkBuddy.exe', 'stub');
  writeFile(aiRoot, 'WorkBuddyAI.exe', 'stub');
  writeFile(appDir, 'WorkBuddy-app.exe', 'entity');
  writeFile(bareRoot, 'WorkBuddy-app.exe', 'entity');
  const exe = (dir, rel) => psQuote(path.join(dir, ...rel.split('/')));
  const script = [
    "$ErrorActionPreference = 'Stop'",
    extractPsFunction(boundary, 'Get-WorkBuddyExclusiveBinaryNames'),
    extractPsFunction(boundary, 'Get-WorkDaddyInstallRoot'),
    extractPsFunction(boundary, 'Test-WorkBuddyProcessOwnedByInstall'),
    `$cnExe = ${exe(cnRoot, 'versions/5.14.1/WorkBuddy-app.exe')}`,
    `$aiExe = ${exe(aiRoot, 'versions/5.13.4/WorkBuddy-app.exe')}`,
    `$appExe = ${exe(appDir, 'WorkBuddy-app.exe')}`,
    `$bareExe = ${exe(bareRoot, 'WorkBuddy-app.exe')}`,
    `$appDir = ${psQuote(appDir)}`,
    '$r = [ordered]@{}',
    "$r.cnByCn = Test-WorkBuddyProcessOwnedByInstall -Process ([pscustomobject]@{ ExecutablePath = $cnExe }) -AppDir $appDir -Profile 'workbuddy-cn'",
    "$r.cnByAi = Test-WorkBuddyProcessOwnedByInstall -Process ([pscustomobject]@{ ExecutablePath = $cnExe }) -AppDir $appDir -Profile 'workbuddy-ai'",
    "$r.aiByAi = Test-WorkBuddyProcessOwnedByInstall -Process ([pscustomobject]@{ ExecutablePath = $aiExe }) -AppDir $appDir -Profile 'workbuddy-ai'",
    "$r.aiByCn = Test-WorkBuddyProcessOwnedByInstall -Process ([pscustomobject]@{ ExecutablePath = $aiExe }) -AppDir $appDir -Profile 'workbuddy-cn'",
    "$r.underAppDir = Test-WorkBuddyProcessOwnedByInstall -Process ([pscustomobject]@{ ExecutablePath = $appExe }) -AppDir $appDir -Profile 'codebuddy-cn'",
    "$r.bareShared = Test-WorkBuddyProcessOwnedByInstall -Process ([pscustomobject]@{ ExecutablePath = $bareExe }) -AppDir $appDir -Profile 'workbuddy-cn'",
    '$r.installRoot = Get-WorkDaddyInstallRoot -BinaryPath $cnExe',
    "Write-Output ('OWN_RESULT=' + ($r | ConvertTo-Json -Compress))",
  ].join('\r\n');
  const line = runPowerShellHarness(script).split(/\r?\n/).find((item) => item.startsWith('OWN_RESULT='));
  assert.ok(line, '必须输出 OWN_RESULT');
  const r = JSON.parse(line.slice('OWN_RESULT='.length));
  assert.equal(r.cnByCn, true); assert.equal(r.aiByAi, true); assert.equal(r.underAppDir, true);
  assert.equal(r.cnByAi, false, '不得把国内版安装根的 WorkBuddy-app.exe 判给 AI 版');
  assert.equal(r.aiByCn, false, '不得把 AI 版安装根的 WorkBuddy-app.exe 判给国内版');
  assert.equal(r.bareShared, false, '无独占文件证据的共用实体名不得误杀');
  assert.equal(fs.realpathSync.native(r.installRoot).toLowerCase(), fs.realpathSync.native(cnRoot).toLowerCase());
});

test('真实 PowerShell：增量预检拒绝重复、越界、双向清单、sha256 与受保护 removed', (t) => {
  if (process.platform !== 'win32') return t.skip('仅 Windows 需要 PowerShell 行为验证');
  const root = tempDir(t);
  const appDir = path.join(root, 'app');
  writeFile(appDir, 'scripts/daemon.js', "const DAEMON_VERSION = '5.2.0.24';\nconst DAEMON_BUILD_ID = 'old-build';\n");
  writeFile(appDir, 'scripts/profile-id.txt', 'workbuddy-cn\n');
  const sha = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
  const daemonNew = "const DAEMON_VERSION = '5.2.0.25';\nconst DAEMON_BUILD_ID = 'new-build';\n";
  const jsNew = "console.log('new');\n";
  const jsFiles = [{ path: 'scripts/daemon.js', sha256: sha(daemonNew) }, { path: 'scripts/new.js', sha256: sha(jsNew) }];
  const manifest = (over = {}) => JSON.stringify({ schema: 1, from: '5.2.0.24', to: '5.2.0.25', profile: 'workbuddy-cn', files: jsFiles, removed: [], ...over });
  const mf = (text) => ({ name: 'delta-manifest.json', content: text });
  const core = [{ name: 'scripts/daemon.js', content: daemonNew }, { name: 'scripts/new.js', content: jsNew }];
  const withManifest = (text, extra = []) => [mf(text), ...core, ...extra];
  const manifestOnlyDaemon = (shaValue = sha(daemonNew)) => manifest({ files: [{ path: 'scripts/daemon.js', sha256: shaValue }] });
  const cases = [
    ['good', withManifest(manifest({ removed: ['scripts/old.js'] }))],
    ['missingManifest', [{ name: 'scripts/daemon.js', content: daemonNew }]],
    ['schema2', withManifest(manifest({ schema: 2 }))],
    ['fromMismatch', withManifest(manifest({ from: '5.2.0.20' }))],
    ['toMismatch', withManifest(manifest({ to: '5.2.0.99' }))],
    ['profileMismatch', withManifest(manifest({ profile: 'workbuddy-ai' }))],
    ['duplicateEntry', [mf(manifestOnlyDaemon()), { name: 'scripts/daemon.js', content: daemonNew }, { name: 'scripts/DAEMON.js', content: daemonNew }]],
    ['traversal', withManifest(manifest(), [{ name: '../evil.js', content: 'x' }])],
    ['backslash', withManifest(manifest(), [{ name: 'scripts\\evil.js', content: 'x' }])],
    ['undeclared', withManifest(manifest(), [{ name: 'scripts/extra.js', content: 'x' }])],
    ['missingDeclared', [mf(manifest({ files: [jsFiles[0], { path: 'scripts/missing.js', sha256: sha('x') }, { path: 'scripts/new.js', sha256: jsFiles[1].sha256 }] })), ...core]], // new.js present; missing.js absent
    ['shaMismatch', withManifest(manifest({ files: [jsFiles[0], { path: 'scripts/new.js', sha256: '0'.repeat(64) }] }))],
    ['removedProtected', withManifest(manifest({ removed: ['scripts/win/workdaddy.iss'] }))],
    ['removedRuntime', withManifest(manifest({ removed: ['scripts/runtime/node/node.exe'] }))],
    ['tooManyEntries', withManifest(manifest()), 2, 0],
    ['tooLarge', withManifest(manifest()), 0, 10],
    ['daemonVersionMismatch', [mf(manifest({ files: [{ path: 'scripts/daemon.js', sha256: sha("const DAEMON_VERSION = '5.2.0.99';\nconst DAEMON_BUILD_ID = 'new-build';\n") }] })), { name: 'scripts/daemon.js', content: "const DAEMON_VERSION = '5.2.0.99';\nconst DAEMON_BUILD_ID = 'new-build';\n" }]],
    ['emptyBuildId', [mf(manifest({ files: [{ path: 'scripts/daemon.js', sha256: sha("const DAEMON_VERSION = '5.2.0.25';\nconst DAEMON_BUILD_ID = '';\n") }] })), { name: 'scripts/daemon.js', content: "const DAEMON_VERSION = '5.2.0.25';\nconst DAEMON_BUILD_ID = '';\n" }]],
    ['removedOk', withManifest(manifest({ removed: ['scripts/old.js'] }))],
  ];
  const b64 = (value) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
  const caseLines = cases.map(([name, entries, maxEntries, maxBytes]) => {
    const args = [`(ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(entries)}'))))`];
    if (maxEntries !== undefined) args.push(String(maxEntries));
    if (maxBytes !== undefined) args.push(String(maxBytes));
    return `$results['${name}'] = Invoke-PrecheckCase ${args.join(' ')}`;
  });
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'function Write-ApplyLog { param([string]$Message) Write-Host $Message }',
    '$script:DeltaMaxEntries = 2000',
    '$script:DeltaMaxTotalBytes = [int64]209715200',
    extractPsFunction(apply, 'Test-ApplySafeScriptRelativePath'),
    extractPsFunction(apply, 'Test-ApplyProtectedRemovedPath'),
    extractPsFunction(apply, 'Get-ApplyZipEntrySha256'), extractPsFunction(apply, 'Expand-ApplyZipArchive'),
    extractPsFunction(apply, 'Test-DeltaPatchPackage'),
    'Add-Type -AssemblyName System.IO.Compression',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    'function New-TestZip { param([string]$ZipPath, [object[]]$Entries) $zip = [IO.Compression.ZipFile]::Open($ZipPath, [IO.Compression.ZipArchiveMode]::Create); try { foreach ($e in $Entries) { $entry = $zip.CreateEntry([string]$e.name); $stream = $entry.Open(); try { $bytes = [Text.Encoding]::UTF8.GetBytes([string]$e.content); $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() } } } finally { $zip.Dispose() } }',
    `$appDir = ${psQuote(appDir)}`,
    `$root = ${psQuote(root)}`,
    '$results = [ordered]@{}',
    '$script:caseIndex = 0',
    'function Invoke-PrecheckCase { param([object[]]$ZipEntries, [int]$MaxEntries = 0, [int]$MaxBytes = 209715200) $script:caseIndex++; $zipPath = Join-Path $root ("case-" + $script:caseIndex + ".zip"); $extract = Join-Path $root ("extract-" + $script:caseIndex); $oldEntries = $script:DeltaMaxEntries; $oldBytes = $script:DeltaMaxTotalBytes; if ($MaxEntries -gt 0) { $script:DeltaMaxEntries = $MaxEntries }; $script:DeltaMaxTotalBytes = [int64]$MaxBytes; try { New-TestZip -ZipPath $zipPath -Entries $ZipEntries; $r = Test-DeltaPatchPackage -PackagePath $zipPath -AppDir $appDir -Profile \'workbuddy-cn\' -DeltaFromVersion \'5.2.0.24\' -ExpectedVersion \'5.2.0.25\' -ExtractDir $extract; [pscustomobject]@{ ok = $true; result = $r } } catch { [pscustomobject]@{ ok = $false; error = $_.Exception.Message } } finally { $script:DeltaMaxEntries = $oldEntries; $script:DeltaMaxTotalBytes = $oldBytes } }',
    ...caseLines,
    "Write-Output ('PRECHECK_RESULT=' + ($results | ConvertTo-Json -Depth 6 -Compress))",
  ].join('\r\n');
  const line = runPowerShellHarness(script, 180000).split(/\r?\n/).find((item) => item.startsWith('PRECHECK_RESULT='));
  assert.ok(line, '必须输出 PRECHECK_RESULT');
  const r = JSON.parse(line.slice('PRECHECK_RESULT='.length));
  assert.equal(r.good.ok, true, JSON.stringify(r.good));
  assert.equal(r.good.result.SourceDaemonVersion, '5.2.0.25');
  assert.equal(r.good.result.SourceBuildId, 'new-build');
  assert.ok(r.good.result.Files.includes('scripts/daemon.js'));
  assert.ok(r.good.result.Removed.includes('scripts/old.js'));
  for (const key of ['missingManifest', 'schema2', 'fromMismatch', 'toMismatch', 'profileMismatch', 'duplicateEntry', 'traversal', 'backslash', 'undeclared', 'missingDeclared', 'shaMismatch', 'removedProtected', 'removedRuntime', 'tooManyEntries', 'tooLarge', 'daemonVersionMismatch', 'emptyBuildId']) {
    assert.equal(r[key].ok, false, key + ' 必须被拒绝');
    assert.ok(String(r[key].error || '').length > 0);
  }
  assert.match(r.duplicateEntry.error, /重复条目/);
  assert.match(r.missingManifest.error, /delta-manifest\.json/);
  assert.match(r.undeclared.error, /未声明/);
  assert.match(r.missingDeclared.error, /缺少清单声明/);
  assert.match(r.shaMismatch.error, /sha256/);
  assert.match(r.removedProtected.error, /受保护/);
  assert.equal(r.removedOk.ok, true, JSON.stringify(r.removedOk));
});

function copyApplyScripts(appDir) {
  writeFile(appDir, 'scripts/apply-update.ps1', fs.readFileSync(applyPath));
  writeFile(appDir, 'scripts/windows-process-boundary.ps1', fs.readFileSync(boundaryPath));
  writeFile(appDir, 'scripts/daemon.js', "const DAEMON_VERSION = '9.0.0';\nconst DAEMON_BUILD_ID = 'old-build';\n");
  writeFile(appDir, 'scripts/profile-id.txt', 'workbuddy-cn\n');
}

test('真实 PowerShell：坏增量包预检失败写 rollback 与最后 final 回执，不改安装目录', (t) => {
  if (process.platform !== 'win32') return t.skip('仅 Windows 需要 PowerShell 集成验证');
  const root = tempDir(t);
  const appDir = path.join(root, 'app');
  const dataDir = path.join(root, 'data');
  const logPath = path.join(dataDir, 'update', 'apply.log');
  copyApplyScripts(appDir);
  const zipPath = path.join(root, 'bad-delta.zip');
  buildZipWithEntries(zipPath, [{ name: 'scripts/daemon.js', content: "const DAEMON_VERSION = '9.1.0';\nconst DAEMON_BUILD_ID = 'new-build';\n" }]);
  const res = spawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(appDir, 'scripts', 'apply-update.ps1'),
    '-SrcPackage', zipPath, '-AppDir', appDir, '-DataDir', dataDir, '-Port', '49327', '-LogPath', logPath,
    '-AttemptId', 'bad-delta-attempt', '-Profile', 'workbuddy-cn',
    '-DeltaPatch', '-DeltaFromVersion', '9.0.0', '-ExpectedVersion', '9.1.0',
  ], { encoding: 'utf8', timeout: 60000, windowsHide: true });
  assert.equal(res.error, undefined, String(res.error));
  assert.notEqual(res.status, 0, '坏增量包必须失败退出');
  const logText = fs.readFileSync(logPath, 'utf8');
  assert.match(logText, /FAILED attempt=bad-delta-attempt/);
  const attempts = readAttempts(logPath, 'bad-delta-attempt');
  assert.ok(attempts.length >= 3, '必须包含 rollback 与 final 回执\n' + logText);
  const rollbackIndex = attempts.findIndex((item) => item.kind === 'rollback');
  const finalIndex = attempts.map((item) => item.kind).lastIndexOf('final');
  assert.ok(rollbackIndex >= 0 && finalIndex === attempts.length - 1 && rollbackIndex < finalIndex);
  const rollback = attempts[rollbackIndex];
  assert.deepEqual(
    [rollback.mode, rollback.rollbackSucceeded, rollback.filesRestored, rollback.createdRemoved, rollback.status, rollback.stage, rollback.error, rollback.errorCode],
    ['delta', true, true, 0, 'installing', 'rollback', null, null],
  );
  const final = attempts[finalIndex];
  assert.deepEqual([final.mode, final.outcome, final.manualRequired, final.rollbackSucceeded, final.oldDaemonVerified, final.status, final.stage], ['delta', 'manualRequired', true, false, false, 'error', 'rollback']);
  assert.ok(final.errorCode && final.finishedAt);
  assert.equal(fs.readFileSync(path.join(appDir, 'scripts', 'daemon.js'), 'utf8').includes("'9.0.0'"), true);
  assert.equal(fs.existsSync(appDir + '.old-delta'), false);
  assert.equal(fs.existsSync(path.join(dataDir, 'update', '.maintenance-lock')), true, 'manualRequired 保留维护锁');
});

test('真实 PowerShell：RecoverOnly 缺 SrcPackage 不早退，无备份写 manualRequired 并保留锁', (t) => {
  if (process.platform !== 'win32') return t.skip('仅 Windows 需要 PowerShell 集成验证');
  const root = tempDir(t);
  const appDir = path.join(root, 'app');
  const dataDir = path.join(root, 'data');
  const logPath = path.join(dataDir, 'update', 'apply.log');
  copyApplyScripts(appDir);
  const res = spawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(appDir, 'scripts', 'apply-update.ps1'),
    '-AppDir', appDir, '-DataDir', dataDir, '-Port', '49328', '-LogPath', logPath,
    '-AttemptId', 'recover-only-attempt', '-Profile', 'workbuddy-cn', '-RecoverOnly',
  ], { encoding: 'utf8', timeout: 60000, windowsHide: true });
  assert.equal(res.error, undefined, String(res.error));
  assert.notEqual(res.status, 0, '无备份恢复必须失败退出');
  const logText = fs.readFileSync(logPath, 'utf8');
  assert.doesNotMatch(logText, /更新包路径为空/, 'RecoverOnly 不得因缺 SrcPackage 早退');
  const attempts = readAttempts(logPath, 'recover-only-attempt');
  const final = attempts[attempts.length - 1];
  assert.deepEqual([final.kind, final.outcome, final.manualRequired, final.rollbackSucceeded, final.errorCode], ['final', 'manualRequired', true, false, 'recovery-backup-missing']);
  assert.equal(fs.existsSync(path.join(dataDir, 'update', '.maintenance-lock')), true);
  assert.equal(fs.existsSync(appDir + '.old-delta'), false);
});
