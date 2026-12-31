'use strict';
// 更新中断恢复链路静态门禁：静默 Setup 禁模态、启动器恢复能力门控、宿主等待重试与原生转交递归保护。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..', '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8')
  .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, '缺少起点 ' + startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(end > start, '缺少终点 ' + endMarker);
  return source.slice(start, end);
}

test('静默 Setup 下 EnsureWorkBuddyClosed 与关闭弹窗不触发任何模态框', () => {
  const iss = read('scripts/win/workdaddy.iss');
  const fn = sliceBetween(iss, 'function EnsureWorkBuddyClosed(): Boolean;', 'function ShowElevatedSessionConsent(): Boolean;');
  const guardAt = fn.indexOf('if WizardSilent then');
  const dialogAt = fn.indexOf('ShowWorkBuddyCloseDialog()');
  assert.ok(guardAt > 0 && dialogAt > guardAt, 'WizardSilent 守卫必须位于 ShowWorkBuddyCloseDialog 调用之前');
  const silentBranch = fn.slice(guardAt, dialogAt);
  assert.match(silentBranch, /exit;/, '静默检测到宿主未退出必须直接返回 False 退出循环');
  assert.doesNotMatch(silentBranch, /MsgBox/, '静默分支禁止 MsgBox');
  // 其余 MsgBox 全部处于 not WizardSilent 守卫内或静默分支之后不可达。
  assert.match(fn, /if not WizardSilent then\s*\n\s*MsgBox\(/, '检测失败提示必须受 not WizardSilent 守卫');
  assert.match(fn, /if not WizardSilent then\s*\n\s*begin[\s\S]*?MsgBox\([\s\S]*?end;/, '错误码提示必须受 not WizardSilent 守卫');
  const dialogFn = sliceBetween(iss, 'function ShowWorkBuddyCloseDialog(): Integer;', 'function EnsureWorkBuddyClosed(): Boolean;');
  assert.match(dialogFn, /if WizardSilent then\s*\n\s*begin\s*\n\s*Result := mrCancel;\s*\n\s*exit;\s*\n\s*end;/, '关闭弹窗自身也必须在静默下立即返回');
  const consentFn = sliceBetween(iss, 'function ShowElevatedSessionConsent(): Boolean;', 'function ConfirmElevatedInstall(): Boolean;');
  assert.match(consentFn, /if WizardSilent then\s*\n\s*begin\s*\n\s*Result := False;\s*\n\s*exit;\s*\n\s*end;/, '风险确认框在静默下直接拒绝');
});

test('静默 Setup 快速失败与其余交互路径无模态框', () => {
  const iss = read('scripts/win/workdaddy.iss');
  const validate = sliceBetween(iss, 'function ValidateClientSelection(const ShowError: Boolean): Boolean;', 'procedure InitializeWizard();');
  assert.match(validate, /if \(not Result\) and ShowError and \(not WizardSilent\) then/, 'ValidateClientSelection 静默不出错弹框');
  const confirm = sliceBetween(iss, 'function ConfirmElevatedInstall(): Boolean;', 'function RobocopySetupTree(');
  const consentAt = confirm.indexOf('ShowElevatedSessionConsent()');
  assert.ok(consentAt > 0);
  const beforeConsent = confirm.slice(0, consentAt);
  assert.ok(beforeConsent.includes('if WizardSilent then'), 'ShowElevatedSessionConsent 只能出现在非静默分支');
  const consentBlockStart = confirm.lastIndexOf('else', consentAt);
  assert.ok(confirm.indexOf('ShowElevatedSessionConsent()') > consentBlockStart, '风险确认框位于非静默 else 分支');
  assert.match(confirm, /if WizardSilent then\s*\n\s*exit;/, '静默管理员安装无既有同意时直接返回失败');
  assert.match(confirm, /if WizardSilent then\s*\n\s*exit;\s*\n\s*Result := MsgBox\(/, '确认弹框前必须有 WizardSilent 提前退出守卫');

  const prepare = sliceBetween(iss, 'function PrepareToInstall(var NeedsRestart: Boolean): String;', 'procedure DeinitializeSetup();');
  const closedAt = prepare.indexOf('if not EnsureWorkBuddyClosed() then');
  assert.ok(closedAt > 0);
  const failBlock = prepare.slice(closedAt, prepare.indexOf('AppDir := ExpandConstant', closedAt));
  assert.match(failBlock, /if WizardSilent then\s*\n\s*Result := '[^']+'/, '静默模式返回非空错误字符串快速失败');
  assert.match(failBlock, /exit;/, '快速失败分支立即退出');
  assert.match(failBlock, /手动结束当前客户端/, '错误提示给出下一步');
  const deinit = iss.slice(iss.indexOf('procedure DeinitializeSetup();'));
  const msgBoxCalls = [...deinit.matchAll(/MsgBox\(/g)];
  assert.ok(msgBoxCalls.length >= 2);
  for (const match of msgBoxCalls) {
    const before = deinit.slice(Math.max(0, match.index - 120), match.index);
    assert.match(before, /if not WizardSilent then/, 'DeinitializeSetup 的 MsgBox 也必须受静默守卫');
  }
});

test('win-launcher 恢复检测能力门控在 spawn -RecoverOnly 之前', () => {
  const launcher = read('scripts/win-launcher.js');
  const lock = read('scripts/update-maintenance-lock.js');
  assert.ok(launcher.includes("require('./update-maintenance-lock.js')"));
  assert.ok(launcher.includes('function ensureUpdateRecoveryBeforeStartup(stage)'));
  assert.ok(launcher.includes('function runRecoverOnlyUpdate(decision, stage)'));
  const startup = sliceBetween(launcher, 'async function ensureUpdateRecoveryBeforeStartup(stage)', '// 兜底转交原生启动器');
  const recoverBranchAt = startup.indexOf("decision.action === 'recover'");
  const runCallAt = startup.indexOf('runRecoverOnlyUpdate(decision, stage)');
  assert.ok(recoverBranchAt > 0 && runCallAt > recoverBranchAt, '仅在 action 为 recover 时调用恢复脚本');
  const manualAt = startup.indexOf("decision.action === 'manual'");
  assert.ok(manualAt > 0 && manualAt < recoverBranchAt, 'manual 分支提示手动恢复不调用脚本');
  const manualBlock = startup.slice(manualAt, recoverBranchAt);
  assert.ok(manualBlock.includes('showWindowsMessageBox'), '手动恢复分支必须弹出提示');
  assert.ok(!manualBlock.includes('-RecoverOnly') && !manualBlock.includes('runRecoverOnlyUpdate'), '手动恢复分支绝不传 -RecoverOnly');

  const spawnCalls = [...launcher.matchAll(/'?-RecoverOnly'?/g)];
  assert.equal(spawnCalls.length, 3, '仅注释与 spawn 参数各出现一次 -RecoverOnly（不重复）');
  const recoverFn = sliceBetween(launcher, 'async function runRecoverOnlyUpdate(decision, stage)', '// 启动 daemon 前的更新恢复入口');
  assert.equal([...recoverFn.matchAll(/-RecoverOnly/g)].length, 1, '恢复参数只在这一处传入');
  assert.ok(recoverFn.indexOf("'-RecoverOnly'") > recoverFn.indexOf('fs.existsSync(script)'), '缺少脚本时不启动恢复');
  for (const flag of ["'-AppDir'", "'-DataDir'", "'-Port'", "'-LogPath'", "'-AttemptId'", "'-Profile'"]) {
    assert.ok(recoverFn.includes(flag), '恢复调用缺少参数 ' + flag);
  }
  assert.match(recoverFn, /detached:\s*true/, '恢复脚本以 detached 方式启动不占互斥量');
  assert.ok(recoverFn.includes('recoveryWaitDeadlineMs(decision, startedAt)') && recoverFn.includes('sleep(RECOVER_ONLY_POLL_MS)'), '恢复等待有界轮询');
  assert.ok(launcher.includes('startedAt + RECOVER_ONLY_TIMEOUT_MS'), '等待上限 180 秒');
  assert.ok(recoverFn.includes("state.terminal === 'restored'") && recoverFn.includes("state.terminal === 'done'"), '成功终态继续启动');
  assert.ok(recoverFn.includes("state.terminal === 'manualRequired'"), 'manualRequired 不继续启动');

  // 能力判定位于模块返回 recover 之前，且 recover 要求能力为 true。
  const evaluate = sliceBetween(lock, 'function evaluateMaintenanceStartup(options = {})', 'module.exports = {');
  const capabilityAt = evaluate.indexOf('applyScriptSupportsRecoverOnly(');
  const recoverAt = evaluate.indexOf("action: 'recover'");
  assert.ok(capabilityAt > 0 && capabilityAt < recoverAt, '能力门控必须在 recover 判定之前');
  assert.ok(evaluate.includes("action: 'manual', reason: 'recover-only-unsupported'"), '能力为假返回 manual 不进入恢复');
  assert.ok(evaluate.includes("if (options.profile && lock.profile && lock.profile !== options.profile)"), '只接管当前 profile 的维护锁');
});

test('win-launcher 启动 daemon 前做恢复双检并接管死 PID 锁', () => {
  const launcher = read('scripts/win-launcher.js');
  assert.ok(launcher.includes("await ensureUpdateRecoveryBeforeStartup('ensureDaemon')"));
  assert.ok(launcher.includes("await ensureUpdateRecoveryBeforeStartup('ensureDaemonNative')"));
  assert.ok(launcher.includes("await ensureUpdateRecoveryBeforeStartup('nativeStartupMain')"));
  const startup = sliceBetween(launcher, 'async function ensureUpdateRecoveryBeforeStartup(stage)', '// 兜底转交原生启动器');
  assert.match(startup, /if \(decision\.action === 'start'\)[\s\S]*?if \(decision\.releaseLock\)[\s\S]*?releaseMaintenanceLock\(DATA_DIR\)/, '死 PID 且非活跃计划时释放锁继续启动');
  assert.match(startup, /if \(decision\.action === 'block'\)[\s\S]*?return false;/, '活跃维护锁仍阻止启动');
});

test('win-launcher 宿主等待重试与原生启动器转交递归保护', () => {
  const launcher = read('scripts/win-launcher.js');
  const host = sliceBetween(launcher, 'async function ensureHostClientForStandalone()', 'function spawnHostClientInBackground()');
  const waitAt = host.indexOf('waitForNativeWorkBuddyGone(8000)');
  assert.ok(waitAt > 0, '检测到宿主残留进程必须有界等待退出');
  assert.ok(host.indexOf('nativeWorkBuddyRunning()', waitAt) > waitAt, '等待后重新检测宿主状态');
  assert.ok(host.indexOf('launchWorkBuddyHost(wb)') > waitAt, '退出后重试启动宿主');
  const skipAt = host.indexOf('已在运行 无需重复启动');
  assert.ok(skipAt > host.indexOf('nativeWorkBuddyRunning()', waitAt), '等待重检之后才允许跳过');

  const handoff = sliceBetween(launcher, 'function maybeHandOffToNativeLauncher()', 'async function ensureDaemonNative(nodeBin)');
  assert.ok(handoff.includes("process.env.WBSWITCH_NATIVE_LAUNCHER === '1'"), '原生入口不再转交避免递归');
  assert.ok(handoff.includes("process.env.WBSWITCH_NATIVE_HANDOFF === '1'"), '转交标记再次防递归');
  assert.ok(handoff.includes("'WBSWITCH_NATIVE_HANDOFF': '1'") || handoff.includes("WBSWITCH_NATIVE_HANDOFF: '1'"), '转交子进程带递归保护标记');
  assert.ok(handoff.includes('detached: true') && handoff.includes('.git'), '仅安装目录转交且 detached 启动');
  const legacy = launcher.slice(launcher.indexOf('} else if (require.main === module) (async () => {'));
  assert.ok(legacy.includes('maybeHandOffToNativeLauncher()'), '脚本入口启动时尝试转交原生启动器');
  assert.ok(legacy.indexOf('maybeHandOffToNativeLauncher()') < legacy.indexOf('configureUiPort()'), '转交发生在启动流程之前');
});

test('Go 原生启动器先读计划回执备份与能力再触发 -RecoverOnly', () => {
  const source = read('scripts/windows-native/main.go');
  const fn = sliceBetween(source, 'func maybeRecoverInterruptedUpdate(appDir, profile string) (bool, int) {', 'func productName(profile string) string {');
  const planAt = fn.indexOf('readUpdatePlanFile(');
  const receiptAt = fn.indexOf('readApplyReceiptStateFile(');
  const backupAt = fn.indexOf('updateBackupExists(appDir)');
  const capabilityAt = fn.indexOf('applyScriptSupportsRecoverOnly(appDir)');
  const recoverAt = fn.indexOf('return runRecoverOnly(');
  for (const [name, index] of [['plan', planAt], ['receipt', receiptAt], ['backup', backupAt], ['capability', capabilityAt], ['runRecoverOnly', recoverAt]]) {
    assert.ok(index > 0, 'maybeRecoverInterruptedUpdate 缺少 ' + name);
  }
  assert.ok(planAt < receiptAt && receiptAt < backupAt && backupAt < capabilityAt && capabilityAt < recoverAt,
    '顺序必须是 计划 -> 回执 -> 备份 -> 能力 -> 启动恢复脚本');
  assert.ok(source.includes('func runRecoverOnly('), '恢复脚本启动函数存在');
  assert.equal([...source.matchAll(/"-RecoverOnly"/g)].length, 1, '-RecoverOnly 只允许在 runRecoverOnly 中传入');
  const recoverFn = sliceBetween(source, 'func runRecoverOnly(', '// maybeRecoverInterruptedUpdate 是');
  assert.ok(recoverFn.includes('"-AppDir", appDir') && recoverFn.includes('"-DataDir", dataDir') && recoverFn.includes('"-AttemptId", attemptId'));
  assert.ok(recoverFn.includes('HideWindow: true'), 'detached 隐藏窗口启动恢复脚本');
  assert.ok(recoverFn.includes('time.NewTicker(recoverOnlyPollInterval)') && recoverFn.includes('recoveryWaitDeadline('), '恢复等待有界轮询');
  assert.ok(source.includes('deadline := start.Add(recoverOnlyWaitLimit)'), '等待上限 180 秒');
  assert.ok(recoverFn.includes('state.Terminal == "restored" || state.Terminal == "done"'));
  assert.ok(recoverFn.includes('manualRecoveryFailed'));
  assert.ok(fn.includes('messageBox(productName(profile), manualRecovery'), '手动恢复分支必须弹窗提示');
  assert.ok(source.includes('手动运行安装包'), '手动恢复文案包含下一步');
  assert.ok(source.includes('canRecoverDeadMaintenanceLock('), '死 PID 接管判定与 JS 语义一致');
});

test('Go 原生启动器未 spawn 分支不触发恢复且不删除时间戳整目录备份', () => {
  const source = read('scripts/windows-native/main.go');
  const fn = sliceBetween(source, 'func maybeRecoverInterruptedUpdate(appDir, profile string) (bool, int) {', 'func productName(profile string) string {');
  const noBackupAt = fn.indexOf('if !backupExists {');
  assert.ok(noBackupAt > 0);
  const untouched = fn.slice(noBackupAt, fn.indexOf('if planAttempt != "" && lockAttempt != ""', noBackupAt));
  assert.ok(untouched.includes('!receipt.SawAttempt || planAttempt == ""'), 'applying 未 spawn 且无备份判定为未改动');
  assert.ok(untouched.includes('return true, 0'), '未改动直接继续启动 daemon');
  assert.ok(!untouched.includes('runRecoverOnly('), '未 spawn 分支绝不调用恢复脚本');
  assert.ok(untouched.indexOf('return true, 0') < untouched.indexOf('manualRecoveryNoBackup'), '未 spawn 先命中继续启动');
  assert.equal([...fn.matchAll(/"-RecoverOnly"/g)].length, 0, 'maybeRecover 本身不直接传参数');

  assert.ok(source.includes('".old-delta", ".old-runtime", ".old"'), '只探测三个轻量备份目录');
  assert.match(source, /\.old-<yyyyMMddHHmmss> 整目录备份绝不在探测、恢复或清理范围内/, '时间戳整目录备份不可触碰');
  assert.ok(!/os\.RemoveAll\([^\n]*\.old/.test(source), '不得删除任何 .old 备份目录');
  assert.ok(!/RemoveAll\([^\n]*backup/i.test(source), 'main.go 不应清理备份目录');
  const mainBody = source.slice(source.indexOf('func main() {'));
  assert.ok(mainBody.indexOf('maybeRecoverInterruptedUpdate(appDir, profile)') < mainBody.indexOf('if maintenanceLockActive(profile)'),
    '恢复判定位于维护期退出之前且早于单实例互斥与 daemon 启动');
});

test('Setup 回滚点用同卷改名且按清单差集回拷用户文件，失败原路恢复不堆失败目录', () => {
  const iss = read('scripts/win/workdaddy.iss');
  const prepare = sliceBetween(iss, 'function PrepareToInstall(var NeedsRestart: Boolean): String;', 'procedure DeinitializeSetup();');
  const stopAt = prepare.indexOf('--stop-lifecycle');
  const renameAt = prepare.indexOf('RenameFile(AppDir, SetupBackupDir)');
  assert.ok(stopAt > 0 && renameAt > stopAt, '必须先停 lifecycle 再改名创建回滚点');
  assert.match(prepare, /SetupBackupStamp := BackupStamp/, '必须记录当前回滚点时间戳');
  assert.match(prepare, /CreateHardlinkTree\(AppDir, SetupBackupDir\)/, '改名失败先降级 NTFS 硬链接快照');
  assert.ok(prepare.indexOf('CreateHardlinkTree(AppDir, SetupBackupDir)') < prepare.indexOf('RobocopySetupTree(AppDir, SetupBackupDir'),
    'robocopy 只能作为非 NTFS 最后回退');
  assert.equal([...iss.matchAll(/RobocopySetupTree\(/g)].length, 2, '整目录复制仅保留声明与回退调用');
  assert.match(prepare, /SetupBackupDir := AppDir \+ '\.setup-backup-' \+ BackupStamp/, '回滚点使用严格命名');

  const restore = sliceBetween(iss, 'procedure RestoreUserFiles();', 'procedure PruneSetupBackups();');
  assert.match(restore, /CollectAppFiles\(AppDir, '', '', PostFiles\)/, '按安装后清单求差集');
  assert.match(restore, /PostFiles\.IndexOf\(RelPath\) >= 0/, '已存在文件不回拷');
  assert.match(restore, /FileCopy\(SrcPath, DestPath, False\)/, '缺失用户文件从回滚点回拷');
  assert.match(restore, /SetupRestoreWarning := True/, '回拷失败必须告警并保留回滚点');
  assert.match(restore, /if not WizardSilent then\s*\n\s*MsgBox\(/, '回拷失败告警不得阻塞静默安装');

  const step = sliceBetween(iss, 'procedure CurStepChanged(CurStep: TSetupStep);', 'procedure CurUninstallStepChanged(');
  assert.ok(step.indexOf('RestoreUserFiles()') < step.indexOf('SetupInstallSucceeded := True'), '用户文件回拷早于成功标记');
  const prune = sliceBetween(iss, 'procedure PruneSetupBackups();', 'procedure CurStepChanged(');
  assert.match(prune, /FILE_ATTRIBUTE_REPARSE_POINT/, '必须排除 symlink/junction');
  assert.match(prune, /IsAllDigits\(Stamp\)/, '必须校验 14 位数字时间戳');
  assert.match(prune, /Stamp >= SetupBackupStamp/, '只清严格早于当前的旧备份');
  assert.match(prune, /for Attempt := 1 to 3 do[\s\S]*?DelTree\(Target, True, True, True\)/, 'DelTree 需有界重试');
  assert.match(prune, /Log\('清理旧回滚点失败 已保留: ' \+ Target\)/, '删除失败必须记录日志');
  const deinit = iss.slice(iss.indexOf('procedure DeinitializeSetup();')).replace(/\/\/[^\n]*/g, '');
  assert.doesNotMatch(deinit, /setup-failed-/, '不再堆 .setup-failed-* 目录');
  assert.match(deinit, /DelTree\(AppDir, True, True, True\)/, '先删半成品安装目录');
  assert.ok(deinit.indexOf('DelTree(AppDir, True, True, True)') < deinit.indexOf('RenameFile(SetupBackupDir, AppDir)'),
    '删掉半成品后再把回滚点改回原名');
  assert.match(deinit, /Log\('Setup 改名回退失败/, '改名回退失败必须明确报错并保留回滚点');
});

test('安装器 Pascal 常量加 WD_ 前缀避开 Inno Setup 6.7+ 内置标识符', () => {
  const iss = read('scripts/win/workdaddy.iss');
  const code = iss.slice(iss.indexOf('[Code]'));
  assert.doesNotMatch(code, /^\s*(FILE_ATTRIBUTE_DIRECTORY|FILE_ATTRIBUTE_REPARSE_POINT)\s*=/m,
    '不得重复声明 Inno Setup 6.7+ 内置的 FILE_ATTRIBUTE_* 常量，否则安装包编译直接失败');
  assert.match(code, /WD_FILE_ATTRIBUTE_DIRECTORY\s*=\s*\$10;/, '目录属性常量值保持 0x10');
  assert.match(code, /WD_FILE_ATTRIBUTE_REPARSE_POINT\s*=\s*\$400;/, '重解析点属性常量值保持 0x400');
});

test('apply-update.ps1 Setup 分支取消双备份，健康确认后释放回滚点', () => {
  const apply = read('scripts/apply-update.ps1');
  const setupBranch = sliceBetween(apply, '  if ($isSetupPackage) {', '  } elseif ($isRuntimePatch) {').replace(/#[^\n]*/g, '');
  assert.match(setupBranch, /Move-AppDirForBackup -SourceDir \$AppDir -BackupDir \$oldDir/, 'Setup 前同卷改名作唯一回滚点');
  assert.doesNotMatch(setupBranch, /robocopy/, 'Setup 分支不再整目录复制');
  assert.doesNotMatch(setupBranch, /setup-backup-/, 'Setup 分支不再制造第二个 .setup-backup-* 备份');
  const success = sliceBetween(apply, "if ($runningVersion -ne $sourceDaemonVersion) {", "  Set-ApplyStage 'done'");
  assert.match(success, /Remove-Item -LiteralPath \$oldDir -Recurse -Force/, '验证通过后清理 $oldDir');
  assert.doesNotMatch(success, /Move-Item -LiteralPath \$oldDir -Destination \$bakDir/, '不再改名 .old-<时间戳> 永久保留');
  assert.match(success, /Invoke-SetupBackupCleanup/, '顺带清理历史严格命名的累积回滚点');
  const cleanupFn = sliceBetween(apply, 'function Invoke-SetupBackupCleanup {', '$oldDir = "$AppDir.old"');
  assert.match(cleanupFn, /setup-backup-cleanup\.js/, '调用安全清理模块');
  assert.match(cleanupFn, /--profile/, '传递 profile 供身份校验');
  const helper = sliceBetween(apply, 'function Move-AppDirForBackup {', 'function Invoke-SetupBackupCleanup {');
  assert.match(helper, /Get-ApplyBusyProcessDiagnostics/, '占用失败仍保留诊断');
  assert.match(helper, /Stop-VerifiedNativeLauncher/, '占用失败仍精确终止自家启动器');
});

test('早退记为未改动、半份备份清理且 Setup 健康确认后回拷用户文件', () => {
  const apply = read('scripts/apply-update.ps1');
  const early = sliceBetween(apply, 'function Write-ApplyEarlyFailure {', 'function Get-ApplyErrorCode {');
  assert.doesNotMatch(early, /Write-ApplyRollbackReceipt/, '早退不写假 rollback 回执');
  assert.match(early, /-Unmodified \$true/, '早退错误回执标记未改动');
  assert.match(early, /-Outcome 'unmodified'/, '早退 final 写 unmodified 而非 restored');
  const lockWrite = sliceBetween(apply, 'function Write-ApplyMaintenanceLock {', 'function Get-ApplyBusyProcessDiagnostics {');
  assert.match(lockWrite, /\$existingPid -ne \$PID/, '旧锁 PID 存活即拒绝并发');
  const attempt = sliceBetween(apply, 'function Write-ApplyAttempt {', 'function Write-ApplyFailure {');
  assert.match(attempt, /Test-ApplyReceiptOwnedByLiveProcess/, '不覆盖在途实例的回执文件');
  const success = sliceBetween(apply, "if ($runningVersion -ne $sourceDaemonVersion) {", "  Set-ApplyStage 'done'");
  assert.match(success, /Restore-ApplyUserFilesFromBackup -BackupDir \$oldDir -TargetDir \$AppDir/, 'Setup 健康确认后回拷用户文件');
  assert.match(apply, /if \(-not \$backupMade -and \$backupDirCreated -and \(Test-Path -LiteralPath \$oldDir\)\)/, '失败时清理半份备份目录');
  const recover = sliceBetween(apply, 'function Invoke-ApplyRecoverOnly {', 'function Move-AppDirForBackup {');
  assert.match(recover, /planFromVersion/, '恢复按计划基线版本校验备份');
  const userFns = sliceBetween(apply, 'function Test-ApplyUserFile {', '$oldDir = "$AppDir.old"');
  assert.match(userFns, /ReparsePoint/, '回拷跳过重解析点');
  assert.match(userFns, /unins000\.exe/, '卸载器文件不算用户文件');
  assert.match(userFns, /if \(Test-Path -LiteralPath \$dest\) \{ continue \}/, '新包已有文件不覆盖');
  const launcher = read('scripts/win-launcher.js');
  assert.ok(launcher.includes("state.terminal === 'unmodified'") && launcher.includes("after.terminal === 'unmodified'"), '恢复等待识别 unmodified 终态');
});
