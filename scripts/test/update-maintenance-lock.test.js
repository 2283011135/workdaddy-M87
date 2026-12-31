'use strict';
// 更新维护锁与原生启动器进程边界：锁语义用真实模块验证，PowerShell 判定用真实解释器切片执行。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const readSource = (name) => fs.readFileSync(path.join(root, name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const lock = require('../update-maintenance-lock.js');
const service = require('../update-service.js');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-maint-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

function runPowerShellHarness(script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-maint-ps-'));
  try {
    const psPath = path.join(dir, 'run.ps1');
    fs.writeFileSync(psPath, '\uFEFF' + script, 'utf8');
    const res = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psPath], {
      encoding: 'utf8', timeout: 60000, windowsHide: true,
    });
    if (res.error) throw res.error;
    assert.equal(res.status, 0, 'PowerShell harness 失败:\nstdout=' + res.stdout + '\nstderr=' + res.stderr);
    return res.stdout.trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function extractPsFunction(rawSource, name) {
  const source = rawSource.replace(/\r\n/g, '\n');
  const start = source.indexOf(`function ${name} {`);
  assert.ok(start >= 0, `PowerShell 函数 ${name} 必须存在`);
  const end = source.indexOf('\n}\n', start);
  assert.ok(end > start, `PowerShell 函数 ${name} 必须以顶层 } 结束`);
  return source.slice(start, end + 3);
}

test('维护锁原子写入、PID 存活与释放按 attemptId 精确匹配', (t) => {
  const dir = tempDir(t);
  assert.equal(lock.isMaintenanceActive(dir), false);
  assert.equal(lock.acquireMaintenanceLock(dir, { attemptId: 'a1', pid: process.pid, profile: 'workbuddy-cn' }), true);
  assert.equal(lock.isMaintenanceActive(dir), true);
  assert.equal(lock.isMaintenanceActive(dir, { profile: 'codebuddy-cn' }), false);
  assert.equal(lock.isMaintenanceActive(dir, { now: Date.now() + 31 * 60 * 1000 }), true, 'PID 仍存活时不受期限影响');
  assert.equal(lock.releaseMaintenanceLock(dir, 'other-attempt'), false);
  assert.equal(lock.isMaintenanceActive(dir), true);
  assert.equal(lock.releaseMaintenanceLock(dir, 'a1'), true);
  assert.equal(lock.isMaintenanceActive(dir), false);
  assert.equal(fs.existsSync(lock.maintenanceLockPath(dir)), false);
});

test('维护锁对死 PID、崩溃残留、半写与硬过期做有界判定', (t) => {
  const dir = tempDir(t);
  const file = lock.maintenanceLockPath(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const write = (data) => fs.writeFileSync(file, JSON.stringify(data), 'utf8');
  const base = { attemptId: 'a1', pid: 999999, createdAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 600000).toISOString() };
  write(base);
  assert.equal(lock.isMaintenanceActive(dir), true, '进程已死但 createdAt 在窗口内按崩溃残留 fail-closed');
  write({ ...base, createdAt: new Date(Date.now() - 20 * 60 * 1000).toISOString() });
  assert.equal(lock.isMaintenanceActive(dir), false);
  write({ ...base, deadlineAt: new Date(Date.now() - 20 * 60 * 1000).toISOString() });
  assert.equal(lock.isMaintenanceActive(dir), false);
  fs.writeFileSync(file, '{"partial":', 'utf8');
  assert.equal(lock.isMaintenanceActive(dir), true, '半写锁短时内 fail-closed');
  const old = new Date(Date.now() - 20 * 60 * 1000);
  fs.utimesSync(file, old, old);
  assert.equal(lock.isMaintenanceActive(dir), false, '超龄半写锁视为历史残留');
  fs.rmSync(file, { force: true });
  fs.mkdirSync(file);
  assert.equal(lock.isMaintenanceActive(dir), true, '锁存在但不可读时短时 fail-closed');
  fs.utimesSync(file, old, old);
  assert.equal(lock.isMaintenanceActive(dir), false, '不可读锁超 15 分钟后不再永久阻塞启动');
  fs.rmSync(file, { recursive: true, force: true });
  fs.writeFileSync(file, '{}', 'utf8');
  const realStat = fs.statSync;
  fs.statSync = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
  try { assert.equal(lock.isMaintenanceActive(dir), true, 'stat 失败的不可读锁仍 fail-closed'); assert.equal(lock.evaluateMaintenanceStartup({ dataDir: dir, appDir: dir, now: Date.now() }).action, 'block', 'stat 失败的锁启动判定仍阻塞'); } finally { fs.statSync = realStat; }
});

test('原生启动器身份严格核对路径、属主并排除 helper 分支', { skip: process.platform !== 'win32' }, () => {
  const boundary = extractPsFunction(readSource('windows-process-boundary.ps1'), 'Get-NativeLauncherHelperArguments') + '\n' +
    extractPsFunction(readSource('windows-process-boundary.ps1'), 'Test-NativeLauncherIdentity');
  const script = `
${boundary}
function Assert-SameProcessOwner {
  param([Parameter(Mandatory = $true)]$Process)
  if ([string]$Process.Owner -ine 'HOST\\user') { throw "PID $($Process.ProcessId) 不属于当前用户" }
}
function Test-SameWindowsPath {
  param([string]$Left, [string]$Right)
  return ([string]$Left -ieq [string]$Right)
}
function Test-StrictCommandTokenPath {
  param([string]$Token, [string]$ExpectedPath)
  return ($Token -ieq $ExpectedPath)
}
$expected = 'E:\\WorkDaddy-CN\\WorkDaddyLauncher.exe'
$resident = [pscustomobject]@{
  Name = 'WorkDaddyLauncher.exe'; Owner = 'HOST\\user'
  ExecutablePath = $expected; Arguments = @($expected)
}
$stopHelper = [pscustomobject]@{
  Name = 'WorkDaddyLauncher.exe'; Owner = 'HOST\\user'
  ExecutablePath = $expected; Arguments = @($expected, '--stop-lifecycle', '--app-dir', 'E:\\WorkDaddy-CN')
}
$relaunch = [pscustomobject]@{
  Name = 'WorkDaddyLauncher.exe'; Owner = 'HOST\\user'
  ExecutablePath = $expected; Arguments = @($expected, '--desktop-shell-relaunch')
}
$foreign = [pscustomobject]@{
  Name = 'WorkDaddyLauncher.exe'; Owner = 'HOST\\user'
  ExecutablePath = 'D:\\Other\\WorkDaddyLauncher.exe'; Arguments = @('D:\\Other\\WorkDaddyLauncher.exe')
}
$otherOwner = [pscustomobject]@{
  Name = 'WorkDaddyLauncher.exe'; Owner = 'HOST\\other'
  ExecutablePath = $expected; Arguments = @($expected)
}
$lines = @(
  $(if (Test-NativeLauncherIdentity -Process $resident -ExpectedLauncher $expected) { 'resident=1' } else { 'resident=0' }),
  $(if (Test-NativeLauncherIdentity -Process $stopHelper -ExpectedLauncher $expected) { 'helper=1' } else { 'helper=0' }),
  $(if (Test-NativeLauncherIdentity -Process $relaunch -ExpectedLauncher $expected) { 'relaunch=1' } else { 'relaunch=0' }),
  $(if (Test-NativeLauncherIdentity -Process $foreign -ExpectedLauncher $expected) { 'foreign=1' } else { 'foreign=0' })
)
$lines -join ','
try { Test-NativeLauncherIdentity -Process $otherOwner -ExpectedLauncher $expected } catch { 'owner-blocked' }
`;
  const output = runPowerShellHarness(script).split(/\r?\n/);
  assert.equal(output[0], 'resident=1,helper=0,relaunch=1,foreign=0');
  assert.equal(output[1], 'owner-blocked');
});

test('四产品原生启动器路径解析与 profile-id 回退门控', { skip: process.platform !== 'win32' }, (t) => {
  const dir = tempDir(t);
  const resolve = extractPsFunction(readSource('windows-process-boundary.ps1'), 'Resolve-ExpectedNativeLauncher');
  const files = {
    'workbuddy-cn': 'WorkDaddyLauncher.exe',
    'workbuddy-ai': 'WorkDaddyAILauncher.exe',
    'codebuddy-cn': 'CodeDaddyCNLauncher.exe',
    'codebuddy-intl': 'CodeDaddyLauncher.exe',
  };
  for (const name of Object.values(files)) fs.writeFileSync(path.join(dir, name), '');
  const quote = (value) => value.replace(/'/g, "''");
  const check = (profile, name) =>
    `(Resolve-ExpectedNativeLauncher -AppDir '${quote(dir)}' -Profile '${profile}') -eq '${quote(path.join(dir, name))}'`;
  let script = resolve + '\n';
  for (const [profile, name] of Object.entries(files)) script += check(profile, name) + '\n';
  assert.deepEqual(runPowerShellHarness(script).split(/\r?\n/).map((line) => line.trim()), ['True', 'True', 'True', 'True']);

  // 只有产品专属启动器缺失且 profile-id.txt 缺失或等于当前 profile 时才回退旧名。
  fs.unlinkSync(path.join(dir, 'CodeDaddyLauncher.exe'));
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scripts', 'profile-id.txt'), 'codebuddy-intl\n', 'utf8');
  assert.equal(runPowerShellHarness(resolve + '\n' + check('codebuddy-intl', 'WorkDaddyLauncher.exe')).trim(), 'True');
  fs.writeFileSync(path.join(dir, 'scripts', 'profile-id.txt'), 'workbuddy-cn\n', 'utf8');
  assert.equal(runPowerShellHarness(resolve + '\n' + check('codebuddy-intl', 'CodeDaddyLauncher.exe')).trim(), 'True');
});

test('回滚时安装目录已移走仍可校验原生启动器路径', { skip: process.platform !== 'win32' }, (t) => {
  const assertPath = extractPsFunction(readSource('windows-process-boundary.ps1'), 'Assert-ExpectedNativeLauncherPath');
  const missingApp = path.join(tempDir(t), 'WorkDaddy-CN');
  const expected = path.join(missingApp, 'CodeDaddyCNLauncher.exe');
  const script = `
${assertPath}
(Assert-ExpectedNativeLauncherPath -ExpectedLauncher '${expected.replace(/'/g, "''")}' -AppDir '${missingApp.replace(/'/g, "''")}') -eq '${expected.replace(/'/g, "''")}'
try { Assert-ExpectedNativeLauncherPath -ExpectedLauncher 'C:\\Windows\\notepad.exe' -AppDir '${missingApp.replace(/'/g, "''")}' } catch { 'blocked' }
`;
  const output = runPowerShellHarness(script).split(/\r?\n/).map((line) => line.trim());
  assert.deepEqual(output, ['True', 'blocked']);
});

test('更新脚本错误码细化与 PS 维护锁写入释放', { skip: process.platform !== 'win32' }, (t) => {
  const dir = tempDir(t);
  const apply = readSource('apply-update.ps1');
  const getCode = extractPsFunction(apply, 'Get-ApplyErrorCode');
  const writeLock = extractPsFunction(apply, 'Write-ApplyMaintenanceLock');
  const removeLock = extractPsFunction(apply, 'Remove-ApplyMaintenanceLock');
  const script = `
$ErrorActionPreference = 'Stop'
function Write-ApplyLog { param([Parameter(Mandatory = $true)][string]$Message) }
${getCode}
${writeLock}
${removeLock}
$LogDir = '${dir.replace(/'/g, "''")}'
$AttemptId = 'attempt-42'
$Profile = 'workbuddy-cn'
$script:Attempt = [ordered]@{ deadlineAt = [DateTimeOffset]::UtcNow.AddMinutes(30).ToString('o') }
$script:MaintenanceLockPath = ''
Write-ApplyMaintenanceLock
$lockFile = Join-Path $LogDir '.maintenance-lock'
$present = Test-Path -LiteralPath $lockFile
$parsed = Get-Content -LiteralPath $lockFile -Raw | ConvertFrom-Json
Remove-ApplyMaintenanceLock
$removed = -not (Test-Path -LiteralPath $lockFile)
@(
  (Get-ApplyErrorCode -Message '原生启动器仍占用安装目录 请完全退出客户端后重试'),
  (Get-ApplyErrorCode -Message '更新维护锁已由另一安装流程持有 pid=123'),
  (Get-ApplyErrorCode -Message '无法移动安装目录（可能仍被进程占用）'),
  $present, $parsed.attemptId, $parsed.pid, $removed
) -join '|'
`;
  const parts = runPowerShellHarness(script).split('|');
  assert.deepEqual(parts.slice(0, 3), ['native-launcher-busy', 'maintenance-lock-active', 'directory-busy']);
  assert.deepEqual([parts[3], parts[4], parts[6]], ['True', 'attempt-42', 'True']);
  assert.match(parts[5], /^[1-9][0-9]*$/, '锁记录写入 PowerShell 写入进程 PID');
  assert.equal(service.UPDATE_FAILURE_POLICY['native-launcher-busy'].retryable, true);
  assert.equal(service.UPDATE_FAILURE_POLICY['maintenance-lock-active'].retryable, true);
});

test('进程边界 Go JS PS 三侧接线完整且维护锁在重启前释放', () => {
  const boundary = readSource('windows-process-boundary.ps1');
  assert.match(boundary, /\[string\]\$ExpectedNativeLauncher = ''/);
  assert.doesNotMatch(boundary, /'WorkDaddyLauncher\.exe'/, '打包脚本会品牌替换该字面量，旧名回退须动态拼接');
  const lifecycle = boundary.slice(boundary.indexOf('function Stop-VerifiedWorkDaddyLifecycle'));
  const lifecycleEnd = lifecycle.indexOf('\nfunction ', 1);
  const body = lifecycle.slice(0, lifecycleEnd > 0 ? lifecycleEnd : undefined);
  assert.ok(body.indexOf('Stop-VerifiedNativeLauncher') < body.indexOf('Get-VerifiedNodeProcessesForScript'), '原生启动器必须先于 Node 生命周期终止');
  assert.ok(body.indexOf('Wait-VerifiedFileUnlocked -Path $ExpectedNativeLauncher') > 0, '末尾等待启动器镜像解锁');
  assert.match(body, /stop 阶段结束后 watchdog\/daemon 再次启动，拒绝进入 backup/);

  const apply = readSource('apply-update.ps1');
  assert.match(apply, /Stop-WatchdogAndPort[\s\S]{0,260}-ExpectedNativeLauncher \(Resolve-ExpectedNativeLauncher/);
  assert.match(apply, /Write-ApplyMaintenanceLock/);
  const restartIndex = apply.indexOf("Set-ApplyStage 'restart'");
  const calls = [...apply.matchAll(/^\s*Remove-ApplyMaintenanceLock$/gm)].map((m) => m.index);
  assert.ok(calls.length >= 5, 'restart、三处回滚拉起旧 launcher 前与 finally 均需释放维护锁');
  assert.ok(calls.some((index) => index < restartIndex && restartIndex - index < 300), '释放锁必须早于 restart 拉起新版 launcher');
  const catchIndex = apply.indexOf('} catch {', restartIndex);
  const firstRollback = apply.indexOf('Set-ApplyStage \'rollback\'', catchIndex);
  assert.ok(!calls.some((index) => index > catchIndex && index < firstRollback), '回滚替换目录期间必须保持维护锁');

  const mainGo = readSource('windows-native/main.go');
  assert.match(mainGo, /exitMaintenanceLock\s+=\s+21/);
  const mainBody = mainGo.slice(mainGo.indexOf('func main() {'));
  assert.ok(mainBody.indexOf('helperMain(appDir, profile)') < mainBody.indexOf('if maintenanceLockActive(profile)'), 'helper 分支必须豁免维护锁');
  assert.match(mainGo, /if code == exitMaintenanceLock \{\s*\/\/ 更新安装期间 JS 启动链主动退出/);
  assert.match(readSource('windows-native/window.go'), /if maintenanceLockActive\(standaloneWindowProfile\)/);

  for (const name of ['win-launcher.js', 'watchdog.js', 'daemon.js']) {
    assert.match(readSource(name), /require\('\.\/update-maintenance-lock\.js'\)/, name + ' 未接入维护锁');
  }
  assert.match(readSource('profiles.js'), /'update-maintenance-lock\.js'/);
});

test('死 PID 维护锁在恢复计划与备份存在时可接管，半写锁保持 fail-closed', (t) => {
  const now = Date.now();
  const plan = { state: 'applying', attemptId: 'attempt-7', targetVersion: '5.2.0.25' };
  const fresh = {
    attemptId: 'attempt-7', pid: 999999, profile: 'workbuddy-cn',
    createdAt: new Date(now - 20 * 60 * 1000).toISOString(),
    deadlineAt: new Date(now + 10 * 60 * 1000).toISOString(),
  };
  assert.equal(lock.planNeedsRecovery(plan), true);
  assert.equal(lock.planNeedsRecovery({ state: 'armed', attemptId: 'attempt-7' }), false);
  assert.equal(lock.planNeedsRecovery(null), false);
  const base = { lock: fresh, pidAlive: false, plan, backupExists: true, now };
  assert.equal(lock.canRecoverMaintenanceLock(base), true, '死 PID createdAt 超过 15 分钟但未超恢复宽限仍可接管');
  assert.equal(lock.canRecoverMaintenanceLock({ ...base, lock: { ...fresh, attemptId: '' } }), true, 'plan.attemptId 为空时兼容');
  assert.equal(lock.canRecoverMaintenanceLock({ ...base, plan: { ...plan, state: 'armed' } }), false, '非 applying 不接管');
  assert.equal(lock.canRecoverMaintenanceLock({ ...base, plan: { ...plan, state: 'terminal' } }), false);
  assert.equal(lock.canRecoverMaintenanceLock({ ...base, plan: { ...plan, attemptId: 'other-attempt' } }), false, 'attemptId 不匹配不接管');
  assert.equal(lock.canRecoverMaintenanceLock({ ...base, backupExists: false }), false, '备份不存在不进入自动恢复');
  assert.equal(lock.canRecoverMaintenanceLock({ ...base, pidAlive: true }), false, '锁内 PID 仍存活不接管');
  assert.equal(lock.canRecoverMaintenanceLock({ ...base, lock: { ...fresh, deadlineAt: new Date(now - 31 * 60 * 1000).toISOString() } }), false, '超过 deadline 加恢复宽限不接管');
  assert.equal(lock.canRecoverMaintenanceLock({
    ...base, lock: { ...fresh, deadlineAt: '', createdAt: new Date(now - 31 * 60 * 1000).toISOString() },
  }), false, '无 deadline 时超过 30 分钟上限不接管');
  assert.equal(lock.canRecoverMaintenanceLock({ ...base, lock: { unreadable: true, active: true, mtimeMs: now } }), false, '半写不可读锁 fail-closed');
  assert.equal(lock.canRecoverMaintenanceLock({ ...base, lock: { unreadable: false, active: true, lock: null } }), false, '不可解析锁 fail-closed');
  assert.equal(lock.canRecoverMaintenanceLock({ ...base, lock: { attemptId: 'attempt-7', pid: 999999 } }), false, '缺少时间字段不接管');

  // 半写锁文件通过 readMaintenanceLock 读出后同样不可接管。
  const dir = tempDir(t);
  const file = lock.maintenanceLockPath(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"partial":', 'utf8');
  const halfWritten = lock.readMaintenanceLock(dir);
  assert.equal(lock.canRecoverMaintenanceLock({ ...base, lock: halfWritten, lockFile: true }), false);
});

test('启动判定覆盖死锁接管、未改动继续启动、能力门控与回执终态', (t) => {
  const dir = tempDir(t);
  const dataDir = path.join(dir, 'data');
  const appDir = path.join(dir, 'app');
  fs.mkdirSync(path.join(dataDir, 'update'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'scripts'), { recursive: true });
  const writeLock = (data) => fs.writeFileSync(lock.maintenanceLockPath(dataDir), JSON.stringify(data), 'utf8');
  const writePlan = (data) => fs.writeFileSync(lock.updatePlanPath(dataDir), JSON.stringify(data), 'utf8');
  const now = Date.now();
  const deadLock = {
    attemptId: 'attempt-9', pid: 999999, stage: 'copy', profile: 'workbuddy-cn',
    createdAt: new Date(now - 1000).toISOString(), deadlineAt: new Date(now + 600000).toISOString(),
  };

  assert.equal(lock.evaluateMaintenanceStartup({ dataDir, appDir, now, pidAlive: false }).action, 'start');
  writeLock(deadLock);
  writePlan({ state: 'armed', attemptId: 'attempt-9' });
  let decision = lock.evaluateMaintenanceStartup({ dataDir, appDir, now, pidAlive: false });
  assert.equal(decision.action, 'start', '死 PID 加非活跃计划不阻塞启动');
  assert.equal(decision.releaseLock, true);

  writePlan({ state: 'applying', attemptId: 'attempt-9' });
  decision = lock.evaluateMaintenanceStartup({ dataDir, appDir, now, pidAlive: false });
  assert.equal(decision.action, 'start', 'applying 但无备份且未产生 ATTEMPT 视为未改动');
  assert.equal(decision.reason, 'unmodified-no-backup');

  fs.mkdirSync(path.join(appDir, '.old-delta'));
  fs.writeFileSync(path.join(appDir, 'scripts', 'apply-update.ps1'), "$RecoverOnly\n", 'utf8');
  decision = lock.evaluateMaintenanceStartup({ dataDir, appDir, now, pidAlive: false });
  assert.equal(decision.action, 'manual', '旧脚本无能力标记只提示手动恢复');
  assert.equal(decision.reason, 'recover-only-unsupported');

  fs.writeFileSync(path.join(appDir, 'scripts', 'apply-update.ps1'),
    "param($RecoverOnly)\n$WbsApplyCapabilities = 'deltaPatch,recoverOnly,forceCleanup'\n", 'utf8');
  decision = lock.evaluateMaintenanceStartup({ dataDir, appDir, now, pidAlive: false });
  assert.equal(decision.action, 'recover');
  assert.equal(decision.attemptId, 'attempt-9');

  fs.writeFileSync(lock.applyLogPath(dataDir),
    '[apply] 2026-12-30T00:00:00Z ATTEMPT {"attemptId":"attempt-9","status":"installing"}\n', 'utf8');
  assert.equal(lock.evaluateMaintenanceStartup({ dataDir, appDir, now, pidAlive: false }).action, 'recover');
  fs.appendFileSync(lock.applyLogPath(dataDir),
    '[apply] 2026-12-30T00:00:02Z ATTEMPT {"attemptId":"attempt-9","status":"installing"}\n' +
    '[apply] 2026-12-30T00:00:03Z FINAL {"attemptId":"attempt-9","kind":"final","outcome":"restored"}\n', 'utf8');
  decision = lock.evaluateMaintenanceStartup({ dataDir, appDir, now, pidAlive: false });
  assert.equal(decision.action, 'start', 'FINAL restored 后不再重复恢复');
  assert.equal(decision.reason, 'receipt-terminal-success');

  fs.appendFileSync(lock.applyLogPath(dataDir),
    '[apply] 2026-12-30T00:00:04Z FINAL {"attemptId":"attempt-9","kind":"final","outcome":"manualRequired"}\n', 'utf8');
  decision = lock.evaluateMaintenanceStartup({ dataDir, appDir, now, pidAlive: false });
  assert.equal(decision.action, 'manual', '最后一条 FINAL manualRequired 为准');
});

test('回执解析按 attemptId 取最后一条并识别 done 与旧脚本 error', () => {
  const text = [
    '[apply] ATTEMPT {"attemptId":"a1","status":"installing"}',
    '[apply] ATTEMPT {"attemptId":"a2","status":"error","rollbackSucceeded":false,"manualRequired":true}',
    '[apply] ATTEMPT {"attemptId":"a1","status":"error","rollbackSucceeded":true,"manualRequired":false}',
  ].join('\n');
  const restored = lock.parseApplyReceiptState(text, 'a1');
  assert.equal(restored.terminal, 'restored');
  assert.equal(restored.sawAttempt, true);
  const manual = lock.parseApplyReceiptState(text, 'a2');
  assert.equal(manual.terminal, 'manualRequired');
  const done = lock.parseApplyReceiptState('[apply] done attempt=a1\n', 'a1');
  assert.equal(done.terminal, 'done');
  assert.equal(lock.parseApplyReceiptState('[apply] STAGE copy attempt=a1\n', 'a1').terminal, '');
  assert.equal(lock.parseApplyReceiptState(text, 'a3').terminal, '', '不匹配 attemptId 的回执不算本次');
  const unmodified = lock.parseApplyReceiptState('[apply] ATTEMPT {"attemptId":"a4","kind":"final","outcome":"unmodified"}', 'a4');
  assert.equal(unmodified.terminal, 'unmodified', '未改动早退与真实回滚区分');
  assert.equal(lock.applyScriptSupportsRecoverOnly("$WbsApplyCapabilities = 'deltaPatch,recoverOnly'\n$RecoverOnly"), true);
  assert.equal(lock.applyScriptSupportsRecoverOnly("$WbsApplyCapabilities = 'deltaPatch'\n$RecoverOnly"), false);
  assert.equal(lock.applyScriptSupportsRecoverOnly('param($RuntimePatch)'), false);
});

test('5.14.2 官方 stub-heal 辅助进程不阻塞启动与更新停止，回滚先校验备份', { skip: process.platform !== 'win32' ? '仅 Windows PowerShell 语义适用' : false }, () => {
  const helper = extractPsFunction(readSource('windows-process-boundary.ps1'), 'Test-OfficialStubHelperCommandLine');
  const psScript = helper + String.raw`
$tray = 'E:\WorkBuddy\WorkBuddy.exe --wb-activation-tray-host'
$heal = 'E:\WorkBuddy\versions\5.14.2\WorkBuddy-app.exe C:\tmp\wb-stub-heal-435444-1.cjs {}'
$main = 'E:\WorkBuddy\WorkBuddy.exe'
if (Test-OfficialStubHelperCommandLine -CommandLine $tray) { Write-Output 'tray=helper' }
if (Test-OfficialStubHelperCommandLine -CommandLine $heal) { Write-Output 'heal=helper' }
if (-not (Test-OfficialStubHelperCommandLine -CommandLine $main)) { Write-Output 'main=host' }
$otherCjs = 'E:\WorkBuddy\WorkBuddy.exe C:\tmp\other-task.cjs'
if (-not (Test-OfficialStubHelperCommandLine -CommandLine $otherCjs)) { Write-Output 'cjs=host' }
`;
  const psResult = runPowerShellHarness(psScript);
  assert.match(psResult, /tray=helper/);
  assert.match(psResult, /heal=helper/);
  assert.match(psResult, /main=host/);
  assert.match(psResult, /cjs=host/, '任意 .cjs 参数不当作官方 stub-heal 辅助进程');

  const launcher = readSource('win-launcher.js');
  const start = launcher.indexOf('function isPrewarmProcess(process) {');
  const end = launcher.indexOf('\nfunction workBuddyProcessEnumeration', start);
  const sandbox = { String, RegExp };
  vm.createContext(sandbox);
  vm.runInContext(launcher.slice(start, end) + '\nthis.isHelper = isPrewarmProcess;', sandbox);
  assert.equal(sandbox.isHelper({ CommandLine: '"E:\\WorkBuddy\\versions\\5.14.2\\WorkBuddy-app.exe" C:\\tmp\\wb-stub-heal-1.cjs "{}"' }), true);
  assert.equal(sandbox.isHelper({ CommandLine: '"E:\\WorkBuddy\\WorkBuddy.exe" --wb-activation-tray-host' }), true);
  assert.equal(sandbox.isHelper({ CommandLine: '"E:\\WorkBuddy\\WorkBuddy.exe"' }), false);
  assert.equal(sandbox.isHelper({ CommandLine: '"E:\\WorkBuddy\\WorkBuddy.exe" C:\\tmp\\other-task.cjs' }), false);

  const rollback = readSource('apply-update.ps1').slice(readSource('apply-update.ps1').indexOf('function Rollback-App'));
  const backupCheck = rollback.indexOf('if (-not (Test-Path -LiteralPath $oldDaemon -PathType Leaf))');
  const deleteNew = rollback.indexOf('Remove-Item -LiteralPath $TargetDir -Recurse -Force');
  assert.ok(backupCheck > 0 && deleteNew > backupCheck, '回滚必须先确认旧版备份完整再删除新版本目录');
});
