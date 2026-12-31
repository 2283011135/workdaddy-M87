# WorkDaddy Windows 自动更新替换脚本。
# 独立于 daemon 运行：停止 watchdog、替换安装目录、启动新版并验证 API；失败时保留日志并回滚。
[CmdletBinding()]
param(
  [Parameter(Mandatory = $false)][Alias('SrcZip')][string]$SrcPackage = '',
  [string]$AppDir = '',
  [string]$DataDir = '',
  [string]$Port = '47832',
  [string]$LogPath = '',
  [string]$AttemptId = 'unknown',
  [string]$DeadlineAt = '',
  [int]$AttemptTimeoutMs = 0,
  # 轻量运行时更新：只替换 scripts/ 下的应用运行文件，保留 runtime/node、启动器与用户数据。
  [switch]$RuntimePatch,
  [string]$ExpectedVersion = '',
  # 占位符：构建时按产品替换成对应 profile（build-win-zip.sh 只替换这一行）；
  # 源码直接运行时由下面的兜底逻辑当成 workbuddy-cn。
  [string]$Profile = '__WBS_DEFAULT_PROFILE__',
  # 增量更新：只应用 zip 内的 delta-manifest.json 声明文件与删除列表，不整包覆盖。
  [switch]$DeltaPatch,
  [string]$DeltaFromVersion = '',
  # 恢复模式：只按已有备份恢复旧版，不安装、不启动新版。
  [switch]$RecoverOnly
)

$WbsApplyCapabilities = 'deltaPatch,recoverOnly,receiptBeforeRestart'

# 日志函数必须定义在所有调用之前：PowerShell 的函数是「执行到定义语句才注册」，
# 早退路径（权限/脚本缺失/路径不符）里的 Write-ApplyLog 如果写在后面，
# 会报 CommandNotFoundException，daemon 依旧收不到 FAILED 回执。
function Write-ApplyLog {
  param([Parameter(Mandatory = $true)][string]$Message)
  $line = ("[apply] {0} {1}" -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:ssK'), $Message)
  Write-Host $line
  # 直接写文件而不是只靠 Transcript：隐藏窗口的 Write-Host 没有接收方，
  # 而 daemon 只解析 apply.log 的 FAILED/done 回执。统一写成 UTF-8 无 BOM，
  # 与 apply-update.vbs 保持一致，避免混写 BOM 让读取方解码出乱码。
  if ($script:LogPath) {
    try {
      $logDir = Split-Path -Parent $script:LogPath
      if ($logDir -and -not (Test-Path -LiteralPath $logDir)) {
        New-Item -ItemType Directory -Force -Path $logDir | Out-Null
      }
      [IO.File]::AppendAllText(
        $script:LogPath,
        $line + [Environment]::NewLine,
        (New-Object System.Text.UTF8Encoding($false))
      )
    } catch {}
  }
}

function Write-ApplyRollbackReceipt {
  param(
    [Parameter(Mandatory = $true)][string]$Mode,
    [bool]$RollbackSucceeded = $false,
    [bool]$FilesRestored = $false,
    [int]$CreatedRemoved = 0
  )
  if (-not $script:Attempt) { return }
  $now = [DateTimeOffset]::UtcNow.ToString('o')
  $receipt = [ordered]@{
    attemptId = $AttemptId
    kind = 'rollback'
    mode = $Mode
    rollbackSucceeded = [bool]$RollbackSucceeded
    filesRestored = [bool]$FilesRestored
    createdRemoved = [int]$CreatedRemoved
    ts = $now
    status = 'installing'
    stage = 'rollback'
    pid = $PID
    error = $null
    errorCode = $null
  }
  Write-ApplyLog ('ATTEMPT ' + (ConvertTo-Json -InputObject $receipt -Compress -Depth 4))
}

function Write-ApplyFinalReceipt {
  param(
    [Parameter(Mandatory = $true)][string]$Mode,
    [Parameter(Mandatory = $true)][ValidateSet('restored', 'manualRequired', 'unmodified')][string]$Outcome,
    [bool]$OldDaemonVerified = $false,
    [string]$ErrorCode = '',
    [string]$ErrorMessage = ''
  )
  if (-not $script:Attempt) { return }
  $now = [DateTimeOffset]::UtcNow.ToString('o')
  $restored = $Outcome -eq 'restored'
  $unmodified = $Outcome -eq 'unmodified'
  $receipt = [ordered]@{
    attemptId = $AttemptId
    kind = 'final'
    mode = $Mode
    outcome = $Outcome
    oldDaemonVerified = [bool]$OldDaemonVerified
    errorCode = if ($ErrorCode) { $ErrorCode } else { $null }
    ts = $now
    status = 'error'
    stage = 'rollback'
    pid = $PID
    manualRequired = ((-not $restored) -and (-not $unmodified))
    rollbackSucceeded = $restored
    error = if ($ErrorMessage) { $ErrorMessage } else { $null }
    finishedAt = $now
  }
  Write-ApplyLog ('ATTEMPT ' + (ConvertTo-Json -InputObject $receipt -Compress -Depth 4))
}

function Remove-Utf8Bom {
  param([Parameter(Mandatory = $true)][string]$Path)
  try {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return }
    $bytes = [IO.File]::ReadAllBytes($Path)
    if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) {
      $trimmed = New-Object byte[] ($bytes.Length - 3)
      [Array]::Copy($bytes, 3, $trimmed, 0, $trimmed.Length)
      [IO.File]::WriteAllBytes($Path, $trimmed)
    }
  } catch {}
}

function Stop-ApplyTranscript {
  if ($script:transcriptStarted) {
    try { Stop-Transcript | Out-Null } catch {}
    $script:transcriptStarted = $false
  }
}

# 与 update-service.js 的 UPDATE_STAGE_TIMEOUT_MS / UPDATE_ATTEMPT_TIMEOUT_MS 对齐。
# daemon 可传 -DeadlineAt 覆盖总截止时间；安装阶段不再独立写死 600 秒。
$script:StageTimeoutMs = @{
  precheck = 30000
  stop = 60000
  backup = 300000
  install = 600000
  extract = 180000
  copy = 300000
  restart = 60000
  verify = 60000
  rollback = 180000
  done = 0
}
$script:AttemptTimeoutMs = 1800000
$script:ReceiptPath = ''
$script:Attempt = $null
$script:MaintenanceLockPath = ''
$script:KeepMaintenanceLock = $false
# 回执协议里的 mode 与备份目录一致：delta/runtime/full。
$script:ApplyMode = if ($DeltaPatch) { 'delta' } elseif ($RuntimePatch) { 'runtime' } else { 'full' }
# 增量包安全上限：条目数 2000、总解压体积 200MB。
$script:DeltaMaxEntries = 2000
$script:DeltaMaxTotalBytes = [int64]209715200
# 阶段日志前缀保持字面量：daemon 与测试都按 "STAGE <stage> attempt=" 解析，
# 不能只输出格式化后的 "{0}"。新增阶段时必须同步补充此处。
$script:StageLogPrefix = @{
  precheck = 'STAGE precheck attempt='
  stop = 'STAGE stop attempt='
  backup = 'STAGE backup attempt='
  install = 'STAGE install attempt='
  extract = 'STAGE extract attempt='
  copy = 'STAGE copy attempt='
  restart = 'STAGE restart attempt='
  verify = 'STAGE verify attempt='
  rollback = 'STAGE rollback attempt='
  done = 'STAGE done attempt='
}

function Test-ApplyReceiptOwnedByLiveProcess {
  param([Parameter(Mandatory = $true)][string]$Path)
  # 共享回执文件属于仍在运行的另一 attempt 时不得覆盖，避免被拒实例顶掉在途实例的 attemptId/PID。
  try {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    $existing = Get-Content -LiteralPath $Path -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
    if ($null -eq $existing -or [string]$existing.attemptId -eq $AttemptId) { return $false }
    $ownerPid = 0
    [void][int]::TryParse([string]$existing.pid, [ref]$ownerPid)
    if ($ownerPid -le 0 -or $ownerPid -eq $PID) { return $false }
    return [bool](Test-ApplyMaintenancePidAlive -TargetPid $ownerPid)
  } catch {
    return $false
  }
}

function Write-ApplyAttempt {
  param(
    [string]$Status = 'installing',
    [string]$Error = '',
    [string]$ErrorCode = '',
    [bool]$Retryable = $true,
    [bool]$ManualRequired = $false,
    [bool]$RollbackSucceeded = $false
  )
  if (-not $script:Attempt) { return }
  $now = [DateTimeOffset]::UtcNow
  $progress = $null
  $progressKnown = $false
  if ($Status -eq 'done') { $progress = 100; $progressKnown = $true }
  if ($Status -eq 'done') { $Retryable = $false; $ManualRequired = $false }
  $receipt = [ordered]@{
    attemptId = $AttemptId
    status = $Status
    stage = $script:Attempt.stage
    stageStartedAt = $script:Attempt.stageStartedAt
    stageDeadlineAt = $script:Attempt.stageDeadlineAt
    deadlineAt = $script:Attempt.deadlineAt
    pid = $PID
    error = if ($Error) { $Error } else { $null }
    errorCode = if ($ErrorCode) { $ErrorCode } else { $null }
    retryable = $Retryable
    manualRequired = $ManualRequired
    progressKnown = $progressKnown
    progress = $progress
    rollbackSucceeded = $RollbackSucceeded
    finishedAt = if ($Status -eq 'done' -or $Status -eq 'error') { $now.ToString('o') } else { $null }
  }
  $script:Attempt = $receipt
  $json = ConvertTo-Json -InputObject $receipt -Compress -Depth 4
  Write-ApplyLog ('ATTEMPT ' + $json)
  if ($script:ReceiptPath -and -not (Test-ApplyReceiptOwnedByLiveProcess -Path $script:ReceiptPath)) {
    try {
      $receiptDir = Split-Path -Parent $script:ReceiptPath
      if ($receiptDir -and -not (Test-Path -LiteralPath $receiptDir)) {
        New-Item -ItemType Directory -Force -Path $receiptDir | Out-Null
      }
      $temporary = $script:ReceiptPath + '.tmp.' + $PID
      [IO.File]::WriteAllText($temporary, $json + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false)))
      Move-Item -LiteralPath $temporary -Destination $script:ReceiptPath -Force -ErrorAction Stop
    } catch {
      Write-ApplyLog "回执文件写入失败: $($_.Exception.Message)"
    }
  }
}

function Set-ApplyStage {
  param([Parameter(Mandatory = $true)][string]$Stage)
  if (-not $script:Attempt) { return }
  if (-not $script:StageTimeoutMs.ContainsKey($Stage)) { throw "未知更新阶段: $Stage" }
  $now = [DateTimeOffset]::UtcNow
  $attemptDeadline = [DateTimeOffset]::Parse($script:Attempt.deadlineAt)
  $stageDeadline = if ($Stage -eq 'rollback') {
    $now.AddMilliseconds([int]$script:StageTimeoutMs[$Stage])
  } else {
    $deadline = $now.AddMilliseconds([int]$script:StageTimeoutMs[$Stage])
    if ($deadline -gt $attemptDeadline) { $attemptDeadline } else { $deadline }
  }
  $script:Attempt.stage = $Stage
  $script:Attempt.stageStartedAt = $now.ToString('o')
  $script:Attempt.stageDeadlineAt = $stageDeadline.ToString('o')
  $stagePrefix = $script:StageLogPrefix[$Stage]
  if (-not $stagePrefix) { $stagePrefix = 'STAGE ' + $Stage + ' attempt=' }
  Write-ApplyLog ($stagePrefix + $AttemptId)
  if ($Stage -eq 'done') { Write-ApplyLog "done attempt=$AttemptId" }
  Write-ApplyAttempt -Status $(if ($Stage -eq 'done') { 'done' } else { 'installing' })
  if ($Stage -notin @('done', 'rollback') -and $stageDeadline -le [DateTimeOffset]::UtcNow) {
    throw "更新阶段 $Stage 已超过统一截止时间"
  }
}

function Write-ApplyFailure {
  param(
    [Parameter(Mandatory = $true)][string]$Stage,
    [Parameter(Mandatory = $true)][string]$Message,
    [string]$ErrorCode = 'unknown',
    [bool]$RollbackSucceeded = $false,
    [bool]$Unmodified = $false
  )
  if (-not $script:Attempt) { return }
  # 阶段名必须落在 update-service.js 的 UPDATE_STAGES 里：面板按枚举查文案与百分比，
  # 未知值（早退分支的 identity/boundary/profile 之类）会让安装面板出现空白阶段。
  # 早退统一归入 precheck，具体原因由 errorCode 区分。
  if (-not $script:StageTimeoutMs.ContainsKey($Stage)) { $Stage = 'precheck' }
  $retryableCodes = @('timeout', 'directory-busy', 'native-launcher-busy', 'maintenance-lock-active', 'spawn-error', 'install-failed')
  $retryable = $false
  $manualRequired = $true
  if ($Unmodified) {
    # 被拒或未改动：文件系统保持原样，没有需要恢复的文件，也不能报成 rollback-failed。
    $manualRequired = $false
    $retryable = $ErrorCode -in $retryableCodes
  } elseif ($ErrorCode -in $retryableCodes -and $RollbackSucceeded) {
    $retryable = $true
    $manualRequired = $false
  }
  if (-not $Unmodified -and -not $RollbackSucceeded -and $ErrorCode -in $retryableCodes) {
    $ErrorCode = 'rollback-failed'
  }
  $script:Attempt.stage = $Stage
  Write-ApplyLog ("FAILED attempt={0} stage={1} error={2}" -f $AttemptId, $Stage, $Message)
  Write-ApplyAttempt -Status 'error' -Error $Message -ErrorCode $ErrorCode -Retryable $retryable -ManualRequired $manualRequired -RollbackSucceeded $RollbackSucceeded
}

function Write-ApplyEarlyFailure {
  param(
    [Parameter(Mandatory = $true)][string]$Message,
    [string]$ErrorCode = 'unknown'
  )
  # 早退发生在停止进程与替换任何文件之前：本次尝试没有回滚，不写 rollback 回执，
  # final outcome 记为 unmodified（被拒/未改动无需恢复），不谎报 restored 或 manualRequired。
  if (-not $script:Attempt) { return }
  Write-ApplyFailure -Stage 'precheck' -Message $Message -ErrorCode $ErrorCode -Unmodified $true
  Write-ApplyFinalReceipt -Mode ([string]$script:ApplyMode) -Outcome 'unmodified' -OldDaemonVerified $false -ErrorCode $ErrorCode -ErrorMessage $Message
}

function Get-ApplyErrorCode {
  param([Parameter(Mandatory = $true)][string]$Message)
  if ($Message -match '(?i)超时|未就绪|deadline|timeout') { return 'timeout' }
  if ($Message -match '(?i)维护锁|maintenance-lock') { return 'maintenance-lock-active' }
  if ($Message -match '(?i)原生启动器|native-launcher') { return 'native-launcher-busy' }
  if ($Message -match '(?i)占用|正在使用|locked|Move-Item|robocopy') { return 'directory-busy' }
  if ($Message -match '(?i)权限|拒绝访问|access.*denied|permission') { return 'permission-denied' }
  if ($Message -match '(?i)SHA|校验|版本.*不一致|缺少|损坏') { return 'integrity-error' }
  return 'install-failed'
}

function Test-ApplyMaintenancePidAlive {
  param([int]$TargetPid)
  if ($TargetPid -le 0) { return $false }
  try { return $null -ne (Get-Process -Id $TargetPid -ErrorAction Stop) } catch { return $false }
}

function Write-ApplyMaintenanceLock {
  $lockPath = Join-Path $LogDir '.maintenance-lock'
  $deadline = if ($script:Attempt -and $script:Attempt.deadlineAt) {
    [string]$script:Attempt.deadlineAt
  } else {
    [DateTimeOffset]::UtcNow.AddMinutes(30).ToString('o')
  }
  $lock = [ordered]@{
    attemptId = $AttemptId
    pid = $PID
    stage = 'stop'
    profile = $Profile
    createdAt = [DateTimeOffset]::UtcNow.ToString('o')
    deadlineAt = $deadline
  }
  $json = ConvertTo-Json -InputObject $lock -Compress -Depth 4
  $bytes = (New-Object Text.UTF8Encoding($false)).GetBytes($json)
  try {
    $stream = [IO.File]::Open($lockPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
  } catch {
    $existing = $null
    try { $existing = Get-Content -LiteralPath $lockPath -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop } catch {}
    $existingPid = 0
    if ($null -ne $existing) { [void][int]::TryParse([string]$existing.pid, [ref]$existingPid) }
    # 只要已有锁的 PID 仍存活且不是当前进程就拒绝，同 attemptId 的第二个恢复/安装进程也不得覆盖。
    if ($existingPid -gt 0 -and $existingPid -ne $PID -and (Test-ApplyMaintenancePidAlive -TargetPid $existingPid)) {
      throw "更新维护锁已由另一安装流程持有 pid=$existingPid"
    }
    [IO.File]::WriteAllText($lockPath, $json, (New-Object Text.UTF8Encoding($false)))
  }
  $script:MaintenanceLockPath = $lockPath
  Write-ApplyLog "维护锁已写入 $lockPath pid=$PID attempt=$AttemptId"
}

function Remove-ApplyMaintenanceLock {
  if ([string]::IsNullOrWhiteSpace($script:MaintenanceLockPath)) { return }
  $path = $script:MaintenanceLockPath
  try {
    if (Test-Path -LiteralPath $path -PathType Leaf) {
      $existing = $null
      try { $existing = Get-Content -LiteralPath $path -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop } catch {}
      if ($null -eq $existing -or [string]$existing.attemptId -eq $AttemptId -or
          [string]::IsNullOrWhiteSpace([string]$existing.attemptId)) {
        Remove-Item -LiteralPath $path -Force -ErrorAction Stop
        Write-ApplyLog "维护锁已释放 $path"
      }
    }
    # 只有删除成功后才清空路径，失败时保留路径让 catch/finally 继续重试。
    $script:MaintenanceLockPath = ''
  } catch {
    Write-ApplyLog "维护锁释放失败: $($_.Exception.Message)"
  }
}

function Get-ApplyBusyProcessDiagnostics {
  param([Parameter(Mandatory = $true)][string]$TargetDir)
  $sessionId = [int](Get-Process -Id $PID -ErrorAction Stop).SessionId
  $needle = [IO.Path]::GetFullPath($TargetDir).TrimEnd('\', '/')
  $prefix = $needle + '\'
  $results = @()
  try {
    $rows = @(Get-CimInstance Win32_Process -Filter "SessionId = $sessionId" -ErrorAction Stop)
    foreach ($row in $rows) {
      if ([int]$row.ProcessId -eq $PID) { continue }
      $exe = [string]$row.ExecutablePath
      $cmd = [string]$row.CommandLine
      # 按目录边界匹配 避免把 WorkDaddy AI 等同前缀安装目录与自身诊断进程误报为占用
      $hitExe = -not [string]::IsNullOrWhiteSpace($exe) -and
        ([StringComparer]::OrdinalIgnoreCase.Equals($exe.TrimEnd('\', '/'), $needle) -or
         $exe.IndexOf($prefix, [StringComparison]::OrdinalIgnoreCase) -ge 0)
      $hitCmd = -not [string]::IsNullOrWhiteSpace($cmd) -and $cmd.IndexOf($prefix, [StringComparison]::OrdinalIgnoreCase) -ge 0
      if ($hitExe -or $hitCmd) {
        $results += [ordered]@{
          pid = [int]$row.ProcessId
          name = [string]$row.Name
          exe = $exe
          commandLine = if ($cmd.Length -gt 400) { $cmd.Substring(0, 400) } else { $cmd }
        }
      }
    }
  } catch {}
  return $results
}

# 日志必须在任何校验之前就可用：daemon 只认 apply.log 里的 FAILED/done 回执，
# 早退（权限不足、脚本缺失、路径不符）如果不写日志，面板只能干等到超时。
$script:LogPath = $LogPath
$transcriptStarted = $false
if ([string]::IsNullOrWhiteSpace($script:LogPath)) {
  $probeProfile = if ([string]::IsNullOrWhiteSpace($Profile) -or $Profile -eq '__WBS_DEFAULT_PROFILE__') { 'workbuddy-cn' } else { $Profile }
  $probeRoot = if (-not [string]::IsNullOrWhiteSpace($DataDir)) { $DataDir } elseif ($env:WBSWITCH_DATA_DIR) { $env:WBSWITCH_DATA_DIR } else {
    $appDataRoot = Join-Path $env:APPDATA 'WorkDaddy'
    if ($probeProfile -eq 'workbuddy-cn') { $appDataRoot } else { Join-Path $appDataRoot ('profiles\' + $probeProfile) }
  }
  $script:LogPath = Join-Path (Join-Path $probeRoot 'update') 'apply.log'
}
Remove-Utf8Bom -Path $script:LogPath
$receiptDirectory = Split-Path -Parent $script:LogPath
if ([string]::IsNullOrWhiteSpace($receiptDirectory)) { $receiptDirectory = $env:TEMP }
$script:ReceiptPath = Join-Path $receiptDirectory 'apply-attempt.json'
if ($AttemptTimeoutMs -gt 0) { $script:AttemptTimeoutMs = $AttemptTimeoutMs }
$attemptStartedAt = [DateTimeOffset]::UtcNow
$attemptDeadline = $attemptStartedAt.AddMilliseconds($script:AttemptTimeoutMs)
$parsedDeadline = [DateTimeOffset]::MinValue
if (-not [string]::IsNullOrWhiteSpace($DeadlineAt) -and
    [DateTimeOffset]::TryParse($DeadlineAt, [ref]$parsedDeadline)) {
  $attemptDeadline = $parsedDeadline.ToUniversalTime()
} elseif (-not [string]::IsNullOrWhiteSpace($DeadlineAt)) {
  Write-ApplyLog "无效 DeadlineAt=$DeadlineAt，使用默认总截止时间"
}
$stageDeadline = $attemptStartedAt.AddMilliseconds([int]$script:StageTimeoutMs.precheck)
if ($stageDeadline -gt $attemptDeadline) { $stageDeadline = $attemptDeadline }
$script:Attempt = [ordered]@{
  attemptId = $AttemptId
  status = 'installing'
  stage = 'precheck'
  stageStartedAt = $attemptStartedAt.ToString('o')
  stageDeadlineAt = $stageDeadline.ToString('o')
  deadlineAt = $attemptDeadline.ToString('o')
  pid = $PID
  error = $null
  errorCode = $null
  retryable = $true
  manualRequired = $false
  progressKnown = $false
  progress = $null
  rollbackSucceeded = $false
  finishedAt = $null
}
Write-ApplyAttempt
# 把工作目录挪出安装目录：daemon 以 <AppDir>\scripts 为 cwd 拉起 wscript，
# 继承下来的 CWD 会让安装目录「正在使用中」，便携版 Move-Item 直接抛错。
try { Set-Location -LiteralPath $env:TEMP } catch {}
try { [Environment]::CurrentDirectory = $env:TEMP } catch {}

try {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  $isElevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  $env:WBSWITCH_PRIVILEGE_MODE = if ($isElevated) { 'elevated' } else { 'standard' }
} catch {
  Write-ApplyEarlyFailure -ErrorCode 'identity-unavailable' -Message '无法确认当前 PowerShell 的 Windows 权限模式'
  [Console]::Error.WriteLine('无法确认当前 PowerShell 的 Windows 权限模式；更新已停止。')
  exit 5
}

$ErrorActionPreference = 'Stop'
try { . (Join-Path $PSScriptRoot 'windows-process-boundary.ps1') } catch {
  Write-ApplyEarlyFailure -ErrorCode 'boundary-unavailable' -Message "无法加载 Windows 进程身份边界: $($_.Exception.Message)"
  [Console]::Error.WriteLine('无法加载 Windows 进程身份边界；更新已停止。')
  exit 5
}
if ([string]::IsNullOrWhiteSpace($Profile) -or $Profile -eq '__WBS_DEFAULT_PROFILE__') { $Profile = 'workbuddy-cn' }
if ($Profile -notin @('workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl')) {
  Write-ApplyEarlyFailure -ErrorCode 'unknown-profile' -Message "Unknown client profile $Profile"
  exit 1
}
$productName = (@{'workbuddy-cn'='WorkDaddy'; 'workbuddy-ai'='WorkDaddy AI'; 'codebuddy-cn'='CodeDaddy CN'; 'codebuddy-intl'='CodeDaddy'})[$Profile]
if ([string]::IsNullOrWhiteSpace($AppDir)) { $AppDir = Join-Path $env:LOCALAPPDATA (Join-Path 'Programs' $productName) }
if (-not (Test-SameWindowsPath -Left $PSScriptRoot -Right (Join-Path $AppDir 'scripts'))) {
  Write-ApplyEarlyFailure -ErrorCode 'permission-denied' -Message "更新脚本位置与目标安装目录不一致 script=$PSScriptRoot appDir=$AppDir"
  exit 1
}
$dataRoot = if ($env:WBSWITCH_DATA_DIR) { $env:WBSWITCH_DATA_DIR } else { Join-Path $env:APPDATA 'WorkDaddy' }
if ([string]::IsNullOrWhiteSpace($DataDir)) {
  $DataDir = if ($env:WBSWITCH_DATA_DIR) { $dataRoot } elseif ($Profile -eq 'workbuddy-cn') { $dataRoot } else { Join-Path $dataRoot ('profiles\' + $Profile) }
}
$LogDir = Join-Path $DataDir 'update'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
if ([string]::IsNullOrWhiteSpace($LogPath)) { $LogPath = Join-Path $LogDir 'apply.log' }
$script:LogPath = $LogPath
Remove-Utf8Bom -Path $script:LogPath
if (-not (Test-Path -LiteralPath $script:LogPath -PathType Leaf)) {
  try { [IO.File]::WriteAllText($script:LogPath, '', (New-Object System.Text.UTF8Encoding($false))) } catch {}
}
$transcriptStarted = $false
try {
  Start-Transcript -Path $LogPath -Append -Force | Out-Null
  $transcriptStarted = $true
} catch {
  # Transcript is diagnostic only; continue with Write-Host if the file cannot be opened.
}
# 必须在停止任何进程之前写入维护锁：Go 启动器、win-launcher、watchdog 在更新期间
# 一律拒绝重新拉起后台进程，避免锁住安装目录。锁在 restart/回滚拉起新版前释放。
try {
  Write-ApplyMaintenanceLock
} catch {
  $lockError = $_.Exception.Message
  Write-ApplyEarlyFailure -ErrorCode 'maintenance-lock-active' -Message $lockError
  Stop-ApplyTranscript
  exit 1
}

function Stop-WatchdogAndPort {
  Stop-VerifiedWorkDaddyLifecycle `
    -DataDir $DataDir `
    -Port ([int]$Port) `
    -ExpectedWatchdogScript (Join-Path $AppDir 'scripts\watchdog.js') `
    -ExpectedDaemonScript (Join-Path $AppDir 'scripts\daemon.js') `
    -ExpectedNativeLauncher (Resolve-ExpectedNativeLauncher -AppDir $AppDir -Profile $Profile)
}

function Stop-WorkBuddyForUpdate {
  # 先对归属当前产品与安装根的宿主窗口温和关闭，超过 8 秒再强制结束剩余归属进程。
  $stopped = Stop-VerifiedWorkBuddyForUpdate -AppDir $AppDir -Profile $Profile -GraceSeconds 8
  if ($stopped -gt 0) { Write-ApplyLog "已停止 WorkBuddy 宿主进程数=$stopped，释放安装目录文件锁" }
}

function Get-ApplyNativeLauncherPath {
  param([Parameter(Mandatory = $true)][string]$TargetDir)
  if (-not (Get-Command Resolve-ExpectedNativeLauncher -ErrorAction SilentlyContinue)) { return '' }
  try {
    $candidate = Resolve-ExpectedNativeLauncher -AppDir $TargetDir -Profile $Profile
    if (-not [string]::IsNullOrWhiteSpace($candidate) -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
      return $candidate
    }
  } catch {}
  return ''
}

function Start-ApplyLauncher {
  param([Parameter(Mandatory = $true)][string]$TargetDir)
  # 优先原生启动器 exe 恢复托盘与独立应用窗口，缺失时才退回 launcher.cmd 或 launcher-hidden.vbs。
  $nativeLauncher = Get-ApplyNativeLauncherPath -TargetDir $TargetDir
  if ($nativeLauncher) {
    $startedNative = Start-Process -FilePath $nativeLauncher -WorkingDirectory $env:TEMP -PassThru -ErrorAction Stop
    Write-ApplyLog "已启动原生启动器 $nativeLauncher pid=$($startedNative.Id)"
    return $startedNative
  }
  $launcherHiddenVbs = Join-Path $TargetDir 'scripts\launcher-hidden.vbs'
  $launcherCmd = Join-Path $TargetDir 'scripts\launcher.cmd'
  if (Test-Path -LiteralPath $launcherHiddenVbs) {
    return Start-Process -FilePath (Join-Path $env:WINDIR 'System32\wscript.exe') -ArgumentList ('//nologo "' + $launcherHiddenVbs + '"') -WorkingDirectory $env:TEMP -PassThru -ErrorAction Stop
  }
  if (Test-Path -LiteralPath $launcherCmd) {
    return Start-Process -FilePath $launcherCmd -WorkingDirectory $env:TEMP -PassThru -ErrorAction Stop
  }
  throw '安装目录没有可用的启动器'
}

function Read-ApplyApiToken {
  param([Parameter(Mandatory = $true)][string]$Path)
  try {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return '' }
    $raw = [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8)
    return $raw.Trim()
  } catch {
    return ''
  }
}

function Wait-ApplyDaemonReady {
  param(
    [Parameter(Mandatory = $true)][string]$ExpectedVersion,
    [string]$ExpectedBuildId = '',
    [Parameter(Mandatory = $true)][DateTimeOffset]$Deadline,
    [string]$Label = '新版 daemon'
  )
  $profilePorts = @{
    'workbuddy-cn' = @(47832, 17832, 27832, 37832)
    'workbuddy-ai' = @(47833, 17833, 27833, 37833)
    'codebuddy-cn' = @(47834, 17834, 27834, 37834)
    'codebuddy-intl' = @(47835, 17835, 27835, 37835)
  }
  # 保留候选优先级：调用方端口、ui-port.json 中的实际端口、profile 端口族。
  $candidatePorts = @()
  foreach ($candidate in (@([int]$Port) + @($profilePorts[$Profile]))) {
    if ($candidate -ge 1024 -and $candidate -le 65535 -and $candidatePorts -notcontains $candidate) {
      $candidatePorts += $candidate
    }
  }
  $uiPortStatePath = Join-Path $DataDir 'ui-port.json'
  if (Test-Path -LiteralPath $uiPortStatePath -PathType Leaf) {
    try {
      $uiPortState = Get-Content -LiteralPath $uiPortStatePath -Raw | ConvertFrom-Json
      if ($uiPortState.profileId -eq $Profile -and [int]$uiPortState.port -ge 1024 -and [int]$uiPortState.port -le 65535) {
        $persistedPort = [int]$uiPortState.port
        $candidatePorts = @($persistedPort) + @($candidatePorts | Where-Object { $_ -ne $persistedPort })
      }
    } catch {
      Write-ApplyLog "ui-port.json 无法解析，使用默认候选端口: $($_.Exception.Message)"
    }
  }
  # /api/status 的公开分支不返回 pid / cdp 端口，安装期的身份核对必须带 token
  # 走鉴权分支，否则 Assert-DaemonStatusIdentity 会一直判定未就绪直到超时回滚。
  # token 在每次轮询时重读：新 daemon 首次启动可能稍后才写出 .api-token。
  $statusTokenFile = Join-Path $DataDir '.api-token'
  $statusToken = ''
  $lastProbeError = ''
  $retryDelayMs = 500
  # 新 daemon 启动期事件循环可能被同步初始化阻塞数秒，2 秒超时会误判为 daemon 没起来。
  $probeMaxTimeoutSec = 8
  while ([DateTimeOffset]::UtcNow -lt $Deadline) {
    $freshToken = Read-ApplyApiToken -Path $statusTokenFile
    if ($freshToken) { $statusToken = $freshToken }
    $tokenAvailable = -not [string]::IsNullOrWhiteSpace($statusToken)
    $statusHeaders = @{}
    if ($tokenAvailable) { $statusHeaders['X-WorkDaddy-Token'] = $statusToken }
    foreach ($probePort in $candidatePorts) {
      $remainingMs = [int][Math]::Floor(($Deadline - [DateTimeOffset]::UtcNow).TotalMilliseconds)
      if ($remainingMs -le 0) { break }
      try {
        $probeTimeoutSec = [int][Math]::Min($probeMaxTimeoutSec, [Math]::Max(1, [Math]::Ceiling($remainingMs / 1000)))
        $status = Invoke-RestMethod `
          -Uri ("http://127.0.0.1:{0}/api/status" -f $probePort) `
          -Method Get `
          -Headers $statusHeaders `
          -TimeoutSec $probeTimeoutSec `
          -UseBasicParsing `
          -ErrorAction Stop
        [void](Assert-DaemonStatusIdentity `
          -Status $status `
          -Port ([int]$probePort) `
          -ExpectedProfile $Profile `
          -ExpectedVersion $ExpectedVersion `
          -ExpectedDaemonScript (Join-Path $AppDir 'scripts\daemon.js') `
          -ExpectedBuildId $ExpectedBuildId `
          -TokenAvailable $tokenAvailable `
          -TokenFile $statusTokenFile)
        if ($status.version) {
          Write-ApplyLog "$Label 已就绪 version=$($status.version) port=$probePort"
          return $status
        }
      } catch {
        $lastProbeError = $_.Exception.Message
      }
    }
    $remaining = [int][Math]::Floor(($Deadline - [DateTimeOffset]::UtcNow).TotalMilliseconds)
    if ($remaining -le 0) { break }
    Start-Sleep -Milliseconds ([int][Math]::Min($retryDelayMs, $remaining))
    $retryDelayMs = [Math]::Min(2000, $retryDelayMs * 2)
  }
  throw "$Label 在统一截止时间前未就绪（最后错误：$lastProbeError）"
}

function Invoke-ApplySetupInstaller {
  param(
    [Parameter(Mandatory = $true)][string]$Package,
    [Parameter(Mandatory = $true)][string]$TargetDir,
    [Parameter(Mandatory = $true)][string]$LogDir
  )
  $setupLog = Join-Path $LogDir 'setup-install.log'
  $installerArgs = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR="' + $TargetDir + '" /LOG="' + $setupLog + '"'
  $installStageSeconds = [int]($script:StageTimeoutMs.install / 1000)
  for ($installAttempt = 1; $installAttempt -le 2; $installAttempt++) {
    try { if (Test-Path -LiteralPath $setupLog) { Remove-Item -LiteralPath $setupLog -Force -ErrorAction SilentlyContinue } } catch {}
    $installer = Start-Process -FilePath $Package -ArgumentList $installerArgs `
      -WorkingDirectory (Split-Path $Package) -PassThru -WindowStyle Hidden -ErrorAction Stop
    $installDeadline = [DateTimeOffset]::Parse($script:Attempt.stageDeadlineAt)
    $installWaitMs = [int][Math]::Floor(($installDeadline - [DateTimeOffset]::UtcNow).TotalMilliseconds)
    if ($installWaitMs -le 0) { throw 'Setup.exe 启动前安装阶段已超过统一截止时间' }
    if (-not $installer.WaitForExit($installWaitMs)) {
      try { Stop-Process -Id $installer.Id -Force -ErrorAction SilentlyContinue } catch {}
      throw ('Setup.exe 超过统一阶段截止时间（' + $installStageSeconds + ' 秒）未结束，已终止')
    }
    $exitCode = $installer.ExitCode
    Write-ApplyLog "Setup.exe 已退出 attempt=$installAttempt code=$exitCode log=$setupLog"
    if ($exitCode -eq 0) { return }
    if ($exitCode -eq 1 -and $installAttempt -lt 2) {
      # 静默安装不带 /SUPPRESSMSGBOXES 的交互重试会卡住隐藏窗口；先等待残留
      # 安装器/文件锁释放，并再次清理可能自动重启的客户端，再延迟重试一次。
      Write-ApplyLog 'Setup.exe 静默安装返回 code=1，延迟并清理残留客户端后重试一次'
      Start-Sleep -Milliseconds 2000
      Stop-WorkBuddyForUpdate
      Start-Sleep -Milliseconds 1000
      continue
    }
    $manualHint = if ($Package) { ' 请手动运行安装包: ' + $Package } else { '' }
    throw ("Setup.exe 安装失败 (code=" + $exitCode + ")" + $manualHint)
  }
}

function Rollback-App {
  param([string]$OldDir, [string]$TargetDir)
  Write-ApplyLog "开始回滚旧版本"
  $filesRestored = $false
  $receiptWritten = $false
  $rollbackMode = if ($script:ApplyMode) { [string]$script:ApplyMode } else { 'full' }
  try {
    Stop-WatchdogAndPort
    Stop-WorkBuddyForUpdate
    # 先确认旧版本备份完整，再删新版本目录；否则备份缺失时会把安装目录删空，违反禁止半删除目录。
    $oldDaemon = Join-Path $OldDir 'scripts\daemon.js'
    if (-not (Test-Path -LiteralPath $oldDaemon -PathType Leaf)) { throw '旧版本备份不存在，无法回滚' }
    if (Test-Path -LiteralPath $TargetDir) {
      # 新版 launcher 可能刚被拉起，cmd/node 退出与句柄释放有延迟；一次删除
      # 失败就放弃回滚会把安装目录留在「部分文件已被删」的不可用状态。
      $removed = $false
      for ($i = 0; $i -lt 20; $i++) {
        try {
          Remove-Item -LiteralPath $TargetDir -Recurse -Force -ErrorAction Stop
          $removed = $true
          break
        } catch {
          Start-Sleep -Milliseconds 500
        }
      }
      if (-not $removed) { throw "无法删除新版本安装目录: $TargetDir" }
    }
    Move-Item -LiteralPath $OldDir -Destination $TargetDir -Force -ErrorAction Stop
    $daemonText = Get-Content -LiteralPath (Join-Path $TargetDir 'scripts\daemon.js') -Raw
    $versionMatch = [regex]::Match($daemonText, "const DAEMON_VERSION = '([^']+)'")
    $buildMatch = [regex]::Match($daemonText, "const DAEMON_BUILD_ID = '([^']+)'")
    if (-not $versionMatch.Success) { throw '旧版本 daemon.js 缺少 DAEMON_VERSION，无法验证回滚' }
    $oldVersion = $versionMatch.Groups[1].Value
    $oldBuildId = if ($buildMatch.Success) { $buildMatch.Groups[1].Value } else { '' }
    $filesRestored = $true
    # 文件系统恢复完成后先写 rollback 回执，再释放维护锁并拉起旧版启动器。
    Write-ApplyRollbackReceipt -Mode $rollbackMode -RollbackSucceeded $true -FilesRestored $true -CreatedRemoved 0
    $receiptWritten = $true
    # 目录已恢复为旧版 在拉起旧版启动器前释放维护锁
    Remove-ApplyMaintenanceLock
    [void](Start-ApplyLauncher -TargetDir $TargetDir)
    $rollbackDeadline = [DateTimeOffset]::Parse($script:Attempt.stageDeadlineAt)
    [void](Wait-ApplyDaemonReady -ExpectedVersion $oldVersion -ExpectedBuildId $oldBuildId -Deadline $rollbackDeadline -Label '旧版 daemon')
    return $true
  } catch {
    if (-not $filesRestored -and -not $receiptWritten) {
      try { Write-ApplyRollbackReceipt -Mode $rollbackMode -RollbackSucceeded $false -FilesRestored $false -CreatedRemoved 0 } catch {}
    }
    Write-ApplyLog "回滚失败: $($_.Exception.Message)"
    return $false
  }
}

function Rollback-RuntimePatch {
  param([string]$BackupDir, [string]$TargetDir, [string]$OldVersion, [string]$OldBuildId, [string]$Mode = 'runtime')
  Write-ApplyLog "开始回滚 $Mode 更新"
  $filesRestored = $false
  $createdRemoved = 0
  $receiptWritten = $false
  try {
    Stop-WatchdogAndPort
    $scriptsTarget = Join-Path $TargetDir 'scripts'
    $backupScripts = Join-Path $BackupDir 'scripts'
    if (Test-Path -LiteralPath $backupScripts) {
      # 统一取规范后的根目录：调用方可能传入 8.3 短路径或含 . / .. 的路径，
      # 子项 FullName 是规范长路径，直接按原字符串长度截断会得到错误的相对路径。
      $backupScriptsRoot = (Get-Item -LiteralPath $backupScripts -ErrorAction Stop).FullName.TrimEnd('\')
      $backupPrefix = $backupScriptsRoot + '\'
      Get-ChildItem -LiteralPath $backupScriptsRoot -Recurse -File | ForEach-Object {
        $fullPath = $_.FullName
        if (-not $fullPath.StartsWith($backupPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
          throw "回滚备份路径解析失败: $fullPath"
        }
        $rel = $fullPath.Substring($backupPrefix.Length)
        $dest = Join-Path $scriptsTarget $rel
        $destDir = Split-Path -Parent $dest
        if ($destDir -and -not (Test-Path -LiteralPath $destDir)) {
          New-Item -ItemType Directory -Force -Path $destDir | Out-Null
        }
        # 刚替换/回滚时文件句柄释放可能有几秒延迟：每个文件独立重试，避免一个瞬时锁
        # 让整次回滚半途而废。被清理工具备份进 $oldDir\scripts 的旧残留文件也会在这里一并恢复。
        $restored = $false
        for ($restoreTry = 0; $restoreTry -lt 8; $restoreTry++) {
          try {
            Copy-Item -LiteralPath $_.FullName -Destination $dest -Force -ErrorAction Stop
            $restored = $true
            break
          } catch {
            Start-Sleep -Milliseconds (300 * ($restoreTry + 1))
          }
        }
        if (-not $restored) { throw "回滚恢复文件失败: $rel" }
      }
    }
    $createdFile = Join-Path $BackupDir 'created-files.txt'
    if (Test-Path -LiteralPath $createdFile -PathType Leaf) {
      foreach ($line in @(Get-Content -LiteralPath $createdFile -Encoding UTF8)) {
        $rel = ([string]$line).Trim()
        if ([string]::IsNullOrWhiteSpace($rel) -or $rel -match '(^|[\\/])\.\.([\\/]|$)' -or [IO.Path]::IsPathRooted($rel)) { continue }
        $dest = Join-Path $scriptsTarget ($rel -replace '/', '\')
        if (Test-Path -LiteralPath $dest -PathType Leaf) {
          try {
            Remove-Item -LiteralPath $dest -Force -ErrorAction Stop
            $createdRemoved++
          } catch {
            Write-ApplyLog "回滚删除新增文件失败: $rel"
          }
        }
      }
    }
    $filesRestored = $true
    # 文件恢复与新建文件清理完成后先写 rollback 回执，再释放维护锁并拉起旧版启动器。
    Write-ApplyRollbackReceipt -Mode $Mode -RollbackSucceeded $true -FilesRestored $true -CreatedRemoved $createdRemoved
    $receiptWritten = $true
    # 目录已恢复为旧版 在拉起旧版启动器前释放维护锁
    Remove-ApplyMaintenanceLock
    [void](Start-ApplyLauncher -TargetDir $TargetDir)
    if ([string]::IsNullOrWhiteSpace($OldVersion)) { throw '无法确认旧版 daemon 版本，回滚未验证' }
    $rollbackDeadline = [DateTimeOffset]::Parse($script:Attempt.stageDeadlineAt)
    [void](Wait-ApplyDaemonReady -ExpectedVersion $OldVersion -ExpectedBuildId $OldBuildId -Deadline $rollbackDeadline -Label '旧版 daemon')
    return $true
  } catch {
    if (-not $filesRestored -and -not $receiptWritten) {
      try { Write-ApplyRollbackReceipt -Mode $Mode -RollbackSucceeded $false -FilesRestored $false -CreatedRemoved $createdRemoved } catch {}
    }
    Write-ApplyLog "$Mode 更新回滚失败: $($_.Exception.Message)"
    return $false
  }
}

function Rollback-DeltaPatch {
  param([string]$BackupDir, [string]$TargetDir, [string]$OldVersion, [string]$OldBuildId)
  return Rollback-RuntimePatch -BackupDir $BackupDir -TargetDir $TargetDir -OldVersion $OldVersion -OldBuildId $OldBuildId -Mode 'delta'
}

# 清理「不在新包 package-manifest.json 里的旧包文件」（#138）。
# 逻辑集中在 scripts/package-cleanup.js（先备份再删、只删旧清单与新清单的差集、排除 runtime/ 与根目录
# 启动/更新脚本）；清理失败只记日志绝不 throw，避免一个残留文件把整次更新拖进回滚。
function Invoke-PackageScriptCleanup {
  param(
    [Parameter(Mandatory = $true)][string]$Mode,
    [string]$PreviousManifestPath = '',
    [string]$BackupScriptsDir = '',
    [switch]$NoBackup,
    [switch]$Force,
    [switch]$Strict
  )
  try {
    $nodeExe = Join-Path $AppDir 'scripts\runtime\node\node.exe'
    $cleanupJs = Join-Path $AppDir 'scripts\package-cleanup.js'
    if (-not (Test-Path -LiteralPath $nodeExe -PathType Leaf) -or -not (Test-Path -LiteralPath $cleanupJs -PathType Leaf)) {
      Write-ApplyLog '旧脚本清理跳过：内置 node 或 package-cleanup.js 不存在'
      if ($Strict) { throw '旧脚本清理缺少内置 node 或 package-cleanup.js' }
      return
    }
    $cleanupArgs = @($cleanupJs, '--app-dir', $AppDir, '--data-dir', $DataDir, '--mode', $Mode)
    if ($PreviousManifestPath -and (Test-Path -LiteralPath $PreviousManifestPath -PathType Leaf)) {
      $cleanupArgs += @('--previous-manifest', $PreviousManifestPath)
    }
    if ($BackupScriptsDir) { $cleanupArgs += @('--backup-scripts-dir', $BackupScriptsDir) }
    if ($NoBackup) { $cleanupArgs += '--no-backup' }
    if ($Force) { $cleanupArgs += '--force' }
    if ($Strict) { $cleanupArgs += '--strict' }
    $output = & $nodeExe $cleanupJs @cleanupArgs
    $exitCode = $LASTEXITCODE
    foreach ($line in @($output)) { if ($line) { Write-ApplyLog ([string]$line) } }
    if ($exitCode -ne 0) {
      Write-ApplyLog "旧脚本清理返回非零退出码 code=$exitCode"
      if ($Strict) { throw "旧脚本清理失败 code=$exitCode" }
      Write-ApplyLog '旧脚本清理失败但当前调用未要求严格模式 继续更新'
    }
  } catch {
    if ($Strict) { throw }
    Write-ApplyLog "旧脚本清理异常已忽略（不影响更新）: $($_.Exception.Message)"
  }
}

function Test-ApplySafeScriptRelativePath {
  param([Parameter(Mandatory = $true)][AllowEmptyString()][string]$Path)
  if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
  if ($Path -match '[^ -~]') { return $false }
  if ($Path.IndexOf('\') -ge 0) { return $false }
  if ($Path.IndexOf(':') -ge 0) { return $false }
  if (-not $Path.StartsWith('scripts/', [StringComparison]::Ordinal)) { return $false }
  $segments = @($Path.Split('/'))
  foreach ($segment in $segments) {
    if ([string]::IsNullOrEmpty($segment) -or $segment -eq '.' -or $segment -eq '..') { return $false }
    if ($segment.EndsWith('.') -or $segment.EndsWith(' ')) { return $false }
    if ($segment -match '(?i)^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$') { return $false }
  }
  if ($Path -match '(?i)^scripts/runtime(/|$)') { return $false }
  if ($Path -match '(?i)^scripts/[^/]+\.(exe|dll|ps1|cmd|vbs|ico)$') { return $false }
  if ($segments.Count -eq 2 -and $segments[1] -match '(?i)^(apply-update|launcher)') { return $false }
  return $true
}

function Test-ApplyProtectedRemovedPath {
  param([Parameter(Mandatory = $true)][AllowEmptyString()][string]$Path)
  if (-not (Test-ApplySafeScriptRelativePath -Path $Path)) { return $true }
  if ($Path -match '(?i)^scripts/runtime(/|$)') { return $true }
  if ($Path -match '(?i)^scripts/win(/|$)') { return $true }
  if ($Path -match '(?i)^scripts/[^/]+\.(exe|dll|ps1|cmd|vbs|ico)$') { return $true }
  if ($Path -match '(?i)^scripts/(apply-update[^/]*|windows-process-boundary\.ps1|package-cleanup\.js|package-manifest\.json|profile-id\.txt|daemon\.js|inject\.js|win-launcher\.js|watchdog\.js|launcher[^/]*)$') { return $true }
  return $false
}

function Get-ApplyZipEntrySha256 {
  param([Parameter(Mandatory = $true)]$Entry)
  $sha256 = [Security.Cryptography.SHA256]::Create()
  try {
    $stream = $Entry.Open()
    try { $hashBytes = $sha256.ComputeHash($stream) } finally { $stream.Dispose() }
    return (([BitConverter]::ToString($hashBytes)) -replace '-', '').ToLowerInvariant()
  } finally {
    $sha256.Dispose()
  }
}

function Expand-ApplyZipArchive {
  param(
    [Parameter(Mandatory = $true)][string]$ZipPath,
    [Parameter(Mandatory = $true)][string]$DestinationDir
  )
  # 不用 Expand-Archive：部分 Windows PowerShell 5.1 环境的 Archive 模块会调用三参
  # ExtractToDirectory 重载，旧 .NET Framework 没有该重载会直接抛错；手工逐条目校验解压。
  Add-Type -AssemblyName System.IO.Compression.FileSystem | Out-Null
  New-Item -ItemType Directory -Force -Path $DestinationDir | Out-Null
  $destRoot = [IO.Path]::GetFullPath($DestinationDir).TrimEnd('\') + '\'
  $archive = [IO.Compression.ZipFile]::OpenRead($ZipPath)
  try {
    foreach ($entry in $archive.Entries) {
      $name = ([string]$entry.FullName) -replace '\\', '/'
      if ([string]::IsNullOrWhiteSpace($name)) { continue }
      if ($name.StartsWith('/') -or $name.IndexOf(':') -ge 0) { throw "更新包包含非法路径条目: $name" }
      $trimmed = $name.TrimEnd('/')
      $segments = @($trimmed.Split('/'))
      foreach ($segment in $segments) {
        if ([string]::IsNullOrEmpty($segment) -or $segment -eq '.' -or $segment -eq '..') { throw "更新包包含非法路径条目: $name" }
        if ($segment.EndsWith('.') -or $segment.EndsWith(' ')) { throw "更新包包含非法路径条目: $name" }
        if ($segment -match '(?i)^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$') { throw "更新包包含非法路径条目: $name" }
      }
      $targetPath = [IO.Path]::GetFullPath((Join-Path $DestinationDir ($trimmed -replace '/', '\')))
      if (-not $targetPath.StartsWith($destRoot, [StringComparison]::OrdinalIgnoreCase)) { throw "更新包包含非法路径条目: $name" }
      if ($name.EndsWith('/')) {
        New-Item -ItemType Directory -Force -Path $targetPath | Out-Null
        continue
      }
      $parent = Split-Path -Parent $targetPath
      if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
      [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $targetPath, $true)
    }
  } finally {
    $archive.Dispose()
  }
}

function Test-DeltaPatchPackage {
  param(
    [Parameter(Mandatory = $true)][string]$PackagePath,
    [Parameter(Mandatory = $true)][string]$AppDir,
    [Parameter(Mandatory = $true)][string]$Profile,
    [Parameter(Mandatory = $true)][string]$DeltaFromVersion,
    [Parameter(Mandatory = $true)][string]$ExpectedVersion,
    [Parameter(Mandatory = $true)][string]$ExtractDir
  )
  $maxEntries = [int]$script:DeltaMaxEntries
  $maxTotalBytes = [int64]$script:DeltaMaxTotalBytes
  Write-ApplyLog "增量更新预检 package=$PackagePath from=$DeltaFromVersion to=$ExpectedVersion 条目上限=$maxEntries 总解压上限=$maxTotalBytes"
  $installedDaemonPath = Join-Path $AppDir 'scripts\daemon.js'
  if (-not (Test-Path -LiteralPath $installedDaemonPath -PathType Leaf)) {
    throw "安装目录缺少 scripts/daemon.js 无法应用增量更新 $AppDir"
  }
  $installedDaemonText = Get-Content -LiteralPath $installedDaemonPath -Raw
  $installedVersionMatch = [regex]::Match($installedDaemonText, "const DAEMON_VERSION = '([^']+)'")
  $installedVersion = if ($installedVersionMatch.Success) { $installedVersionMatch.Groups[1].Value } else { '' }
  if ($installedVersion -ne $DeltaFromVersion) {
    throw "增量更新基线版本 $DeltaFromVersion 与当前安装版本 $installedVersion 不一致"
  }
  $installedProfilePath = Join-Path $AppDir 'scripts\profile-id.txt'
  if (Test-Path -LiteralPath $installedProfilePath -PathType Leaf) {
    $installedProfile = (Get-Content -LiteralPath $installedProfilePath -Raw -Encoding UTF8).Trim()
    if ($installedProfile -ne $Profile) {
      throw "增量更新安装目录 profile-id $installedProfile 与目标 $Profile 不一致"
    }
  }
  $packageName = [IO.Path]::GetFileNameWithoutExtension($PackagePath)
  $packageVersionMatch = [regex]::Match($packageName, '([0-9]+\.[0-9]+\.[0-9]+(?:\.[0-9]+)?)')
  if ($packageVersionMatch.Success -and $packageVersionMatch.Groups[1].Value -ne $ExpectedVersion) {
    throw "增量更新包文件名版本 $($packageVersionMatch.Groups[1].Value) 与预期版本 $ExpectedVersion 不一致"
  }
  $declared = New-Object 'System.Collections.Generic.Dictionary[string,string]' ([StringComparer]::OrdinalIgnoreCase)
  $removedPaths = @()
  $scriptEntries = @{}
  Add-Type -AssemblyName System.IO.Compression.FileSystem | Out-Null
  $zip = [IO.Compression.ZipFile]::OpenRead($PackagePath)
  try {
    $seenNames = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    $manifestEntry = $null
    $entryCount = 0
    [int64]$totalBytes = 0
    foreach ($entry in $zip.Entries) {
      $rawName = [string]$entry.FullName
      if ([string]::IsNullOrWhiteSpace($rawName)) { continue }
      if ($rawName.IndexOf('\') -ge 0 -or $rawName.IndexOf(':') -ge 0 -or $rawName -match '[^ -~]') {
        throw "增量更新包包含非法路径条目: $rawName"
      }
      if ($rawName.EndsWith('/')) {
        $dirName = $rawName.TrimEnd('/')
        if ([string]::IsNullOrEmpty($dirName)) { continue }
        if ($dirName -cne 'scripts' -and -not $dirName.StartsWith('scripts/', [StringComparison]::Ordinal)) {
          throw "增量更新包包含非法路径条目: $rawName"
        }
        $dirSegments = @($dirName.Split('/'))
        foreach ($segment in $dirSegments) {
          if ([string]::IsNullOrEmpty($segment) -or $segment -eq '.' -or $segment -eq '..') { throw "增量更新包包含非法路径条目: $rawName" }
        }
        continue
      }
      $entryCount++
      if ($entryCount -gt $maxEntries) { throw "增量更新包条目数量超过上限 $maxEntries" }
      $name = $rawName
      if ($name.StartsWith('/') -or $name -match '^[A-Za-z]:' -or $name -match ':') {
        throw "增量更新包包含非法路径条目: $name"
      }
      if (-not $seenNames.Add($name)) { throw "增量更新包包含大小写不敏感重复条目: $name" }
      if ($name -ceq 'delta-manifest.json') {
        if ($null -ne $manifestEntry) { throw '增量更新包包含重复的 delta-manifest.json' }
        $manifestEntry = $entry
      } elseif ($name.StartsWith('scripts/', [StringComparison]::Ordinal)) {
        if (-not (Test-ApplySafeScriptRelativePath -Path $name)) { throw "增量更新包包含非法路径条目: $name" }
        $scriptEntries[$name.ToLowerInvariant()] = $entry
      } else {
        throw "增量更新包包含非法路径条目: $name"
      }
      $totalBytes += [int64]$entry.Length
      if ($totalBytes -gt $maxTotalBytes) { throw "增量更新包解压体积超过上限 $maxTotalBytes" }
    }
    if ($null -eq $manifestEntry) { throw '增量更新包缺少 delta-manifest.json' }
    $manifestReader = New-Object IO.StreamReader($manifestEntry.Open(), [Text.Encoding]::UTF8)
    try { $manifestText = $manifestReader.ReadToEnd() } finally { $manifestReader.Dispose() }
    $manifest = $null
    try { $manifest = $manifestText | ConvertFrom-Json -ErrorAction Stop } catch { throw '增量更新包 delta-manifest.json 无法解析' }
    if ($null -eq $manifest) { throw '增量更新包 delta-manifest.json 内容为空' }
    if ([string]$manifest.schema -ne '1') { throw "增量更新清单 schema 必须为 1 实际为 $($manifest.schema)" }
    if ([string]$manifest.from -cne $DeltaFromVersion) { throw "增量更新清单 from $($manifest.from) 与基线版本 $DeltaFromVersion 不一致" }
    if ([string]$manifest.to -cne $ExpectedVersion) { throw "增量更新清单 to $($manifest.to) 与预期版本 $ExpectedVersion 不一致" }
    if ([string]$manifest.profile -cne $Profile) { throw "增量更新清单 profile $($manifest.profile) 与目标 $Profile 不一致" }
    if ($null -eq $manifest.files) { throw '增量更新清单缺少 files' }
    $manifestFiles = @($manifest.files)
    if ($manifestFiles.Count -eq 0) { throw '增量更新清单 files 为空' }
    foreach ($item in $manifestFiles) {
      if ($null -eq $item) { throw '增量更新清单 files 包含空项' }
      $itemPath = [string]$item.path
      $itemSha = [string]$item.sha256
      if ($itemSha -notmatch '^[A-Fa-f0-9]{64}$') { throw "增量更新清单 sha256 非法 $itemPath" }
      if (-not (Test-ApplySafeScriptRelativePath -Path $itemPath)) { throw "增量更新清单包含非法或保留路径 $itemPath" }
      if ($declared.ContainsKey($itemPath)) { throw "增量更新清单包含重复路径 $itemPath" }
      $declared[$itemPath] = $itemSha.ToLowerInvariant()
    }
    if (-not $declared.ContainsKey('scripts/daemon.js')) { throw '增量更新清单必须包含 scripts/daemon.js' }
    foreach ($declaredPath in @($declared.Keys)) {
      if (-not $scriptEntries.ContainsKey($declaredPath.ToLowerInvariant())) {
        throw "增量更新包缺少清单声明的文件 $declaredPath"
      }
    }
    foreach ($entryKey in @($scriptEntries.Keys)) {
      if (-not $declared.ContainsKey($entryKey)) {
        throw "增量更新包包含清单未声明的文件 $entryKey"
      }
    }
    foreach ($declaredPath in @($declared.Keys)) {
      $entry = $scriptEntries[$declaredPath.ToLowerInvariant()]
      $actualSha = Get-ApplyZipEntrySha256 -Entry $entry
      if ($actualSha -ne $declared[$declaredPath]) {
        throw "增量更新包文件 sha256 与清单不一致 $declaredPath"
      }
    }
    $removedProperty = $manifest.PSObject.Properties['removed']
    if ($null -ne $removedProperty -and $null -ne $manifest.removed) {
      if ($manifest.removed -isnot [System.Array]) { throw '增量更新清单 removed 必须为数组' }
      $removedSeen = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
      foreach ($removedItem in @($manifest.removed)) {
        $removedPath = [string]$removedItem
        if ([string]::IsNullOrWhiteSpace($removedPath) -or -not (Test-ApplySafeScriptRelativePath -Path $removedPath)) {
          throw "增量更新清单 removed 路径非法 $removedPath"
        }
        if (Test-ApplyProtectedRemovedPath -Path $removedPath) {
          throw "增量更新清单 removed 不能删除受保护路径 $removedPath"
        }
        if (-not $removedSeen.Add($removedPath)) { throw "增量更新清单 removed 包含重复路径 $removedPath" }
        if ($declared.ContainsKey($removedPath)) { throw "增量更新清单 removed 与 files 冲突 $removedPath" }
        $removedPaths += $removedPath
      }
    }
    $declaredFiles = @($declared.Keys)
  } finally {
    $zip.Dispose()
  }
  New-Item -ItemType Directory -Force -Path $ExtractDir | Out-Null
  Expand-ApplyZipArchive -ZipPath $PackagePath -DestinationDir $ExtractDir
  foreach ($relWithPrefix in $declaredFiles) {
    $extractedFile = Join-Path $ExtractDir ($relWithPrefix -replace '/', '\')
    if (-not (Test-Path -LiteralPath $extractedFile -PathType Leaf)) {
      throw "增量更新包解压后缺少文件 $relWithPrefix"
    }
  }
  $extractedDaemonPath = Join-Path $ExtractDir 'scripts\daemon.js'
  $extractedDaemonText = Get-Content -LiteralPath $extractedDaemonPath -Raw
  $sourceVersionMatch = [regex]::Match($extractedDaemonText, "const DAEMON_VERSION = '([^']+)'")
  $sourceBuildMatch = [regex]::Match($extractedDaemonText, "const DAEMON_BUILD_ID = '([^']+)'")
  $sourceDaemonVersion = if ($sourceVersionMatch.Success) { $sourceVersionMatch.Groups[1].Value } else { '' }
  $sourceBuildId = if ($sourceBuildMatch.Success) { $sourceBuildMatch.Groups[1].Value } else { '' }
  if ([string]::IsNullOrWhiteSpace($sourceDaemonVersion)) { throw '增量更新包 daemon.js 缺少 DAEMON_VERSION' }
  if ($sourceDaemonVersion -ne $ExpectedVersion) {
    throw "增量更新包内部 daemon 版本 $sourceDaemonVersion 与预期版本 $ExpectedVersion 不一致"
  }
  if ([string]::IsNullOrWhiteSpace($sourceBuildId)) { throw '增量更新包 daemon.js 缺少 DAEMON_BUILD_ID' }
  $sourceProfilePath = Join-Path $ExtractDir 'scripts\profile-id.txt'
  if (Test-Path -LiteralPath $sourceProfilePath -PathType Leaf) {
    $sourceProfile = (Get-Content -LiteralPath $sourceProfilePath -Raw -Encoding UTF8).Trim()
    if ($sourceProfile -ne $Profile) {
      throw "增量更新包 profile-id $sourceProfile 与目标 $Profile 不一致"
    }
  }
  Write-ApplyLog "增量更新包预检通过 files=$($declaredFiles.Count) removed=$($removedPaths.Count) daemonVersion=$sourceDaemonVersion buildId=$sourceBuildId"
  return [pscustomobject]@{
    Files = @($declaredFiles)
    Removed = @($removedPaths)
    SourceDaemonVersion = $sourceDaemonVersion
    SourceBuildId = $sourceBuildId
  }
}

function Invoke-ApplyRecoverOnly {
  $candidates = @(
    @{ Mode = 'delta'; Path = "$AppDir.old-delta" },
    @{ Mode = 'runtime'; Path = "$AppDir.old-runtime" },
    @{ Mode = 'full'; Path = "$AppDir.old" }
  )
  $planFromVersion = ''
  try {
    $planPath = Join-Path $LogDir 'update-plan.json'
    if (Test-Path -LiteralPath $planPath -PathType Leaf) {
      $recoveryPlan = Get-Content -LiteralPath $planPath -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
      if ($null -ne $recoveryPlan) { $planFromVersion = [string]$recoveryPlan.fromVersion }
    }
  } catch {}
  $mode = ''
  $backupDir = ''
  foreach ($candidate in $candidates) {
    if (-not (Test-Path -LiteralPath $candidate.Path -PathType Container)) { continue }
    $candidateDaemon = Join-Path $candidate.Path 'scripts\daemon.js'
    if (-not (Test-Path -LiteralPath $candidateDaemon -PathType Leaf)) {
      Write-ApplyLog "恢复模式跳过不完整备份 $($candidate.Path)"
      continue
    }
    if (-not [string]::IsNullOrWhiteSpace($planFromVersion)) {
      $candidateText = Get-Content -LiteralPath $candidateDaemon -Raw
      $candidateMatch = [regex]::Match($candidateText, "const DAEMON_VERSION = '([^']+)'")
      $candidateVersion = if ($candidateMatch.Success) { $candidateMatch.Groups[1].Value } else { '' }
      if ($candidateVersion -ne $planFromVersion) {
        Write-ApplyLog "恢复模式跳过版本不符的备份 $($candidate.Path) version=$candidateVersion planFrom=$planFromVersion"
        continue
      }
    }
    $mode = $candidate.Mode
    $backupDir = $candidate.Path
    break
  }
  if (-not $mode) {
    Write-ApplyLog '恢复模式未发现可恢复备份 需要手动恢复安装目录'
    Write-ApplyFinalReceipt -Mode ([string]$script:ApplyMode) -Outcome 'manualRequired' -OldDaemonVerified $false -ErrorCode 'recovery-backup-missing' -ErrorMessage '未发现可恢复备份'
    $script:KeepMaintenanceLock = $true
    return $false
  }
  $script:ApplyMode = $mode
  Set-ApplyStage 'rollback'
  $oldVersion = ''
  $oldBuildId = ''
  $backupDaemonPath = Join-Path $backupDir 'scripts\daemon.js'
  if (Test-Path -LiteralPath $backupDaemonPath -PathType Leaf) {
    $backupDaemonText = Get-Content -LiteralPath $backupDaemonPath -Raw
    $backupVersionMatch = [regex]::Match($backupDaemonText, "const DAEMON_VERSION = '([^']+)'")
    $backupBuildMatch = [regex]::Match($backupDaemonText, "const DAEMON_BUILD_ID = '([^']+)'")
    if ($backupVersionMatch.Success) { $oldVersion = $backupVersionMatch.Groups[1].Value }
    if ($backupBuildMatch.Success) { $oldBuildId = $backupBuildMatch.Groups[1].Value }
  }
  Write-ApplyLog "恢复模式检测到备份 mode=$mode backup=$backupDir oldVersion=$oldVersion"
  $restored = $false
  if ($mode -eq 'delta') {
    $restored = Rollback-DeltaPatch -BackupDir $backupDir -TargetDir $AppDir -OldVersion $oldVersion -OldBuildId $oldBuildId
  } elseif ($mode -eq 'runtime') {
    $restored = Rollback-RuntimePatch -BackupDir $backupDir -TargetDir $AppDir -OldVersion $oldVersion -OldBuildId $oldBuildId
  } else {
    $restored = Rollback-App -OldDir $backupDir -TargetDir $AppDir
  }
  if ($restored) {
    if ($mode -ne 'full' -and (Test-Path -LiteralPath $backupDir)) {
      try {
        Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction Stop
        Write-ApplyLog "已清理恢复备份 $backupDir"
      } catch {
        Write-ApplyLog "清理恢复备份失败 $backupDir $($_.Exception.Message)"
      }
    }
    Remove-ApplyMaintenanceLock
    Write-ApplyFinalReceipt -Mode $mode -Outcome 'restored' -OldDaemonVerified $true -ErrorCode 'recovered' -ErrorMessage ''
    return $true
  }
  $script:KeepMaintenanceLock = $true
  try {
    $recoverLockPath = Join-Path $LogDir '.maintenance-lock'
    if (-not (Test-Path -LiteralPath $recoverLockPath)) { Write-ApplyMaintenanceLock }
  } catch {
    Write-ApplyLog "恢复失败后重建维护锁失败 $($_.Exception.Message)"
  }
  Write-ApplyLog '恢复失败 已保留备份与维护锁 需要手动恢复安装目录'
  Write-ApplyFinalReceipt -Mode $mode -Outcome 'manualRequired' -OldDaemonVerified $false -ErrorCode 'recovery-failed' -ErrorMessage '恢复失败 已保留备份与维护锁'
  return $false
}

function Move-AppDirForBackup {
  param(
    [Parameter(Mandatory = $true)][string]$SourceDir,
    [Parameter(Mandatory = $true)][string]$BackupDir,
    [Parameter(Mandatory = $true)][string]$ProfileId,
    [Parameter(Mandatory = $true)][string]$LogDirPath,
    [Parameter(Mandatory = $true)][string]$AttemptIdValue
  )
  # 同卷改名作唯一回滚点 0 字节额外占用 客户端刚退出时句柄可能还没释放
  $moved = $false
  $lastMoveError = ''
  for ($i = 0; $i -lt 3; $i++) {
    try {
      Move-Item -LiteralPath $SourceDir -Destination $BackupDir -Force -ErrorAction Stop
      $moved = $true
      break
    } catch {
      $lastMoveError = $_.Exception.Message
      Start-Sleep -Milliseconds 500
    }
  }
  if (-not $moved) {
    $diagnostics = @(Get-ApplyBusyProcessDiagnostics -TargetDir $SourceDir)
    $nativeLauncher = Resolve-ExpectedNativeLauncher -AppDir $SourceDir -Profile $ProfileId
    $nativeName = [IO.Path]::GetFileName($nativeLauncher)
    $busyNative = @($diagnostics | Where-Object {
      $_.name -ieq $nativeName -and
      [StringComparer]::OrdinalIgnoreCase.Equals([IO.Path]::GetFullPath([string]$_.exe), [IO.Path]::GetFullPath($nativeLauncher))
    })
    # 自家原生启动器在 stop 之后复活：精确终止一次再重试，避免整目录改名持续失败。
    if ($busyNative.Count -gt 0) {
      Write-ApplyLog "backup 检测到原生启动器占用 pid=$(($busyNative | ForEach-Object { $_.pid }) -join ',')"
      try {
        Stop-VerifiedNativeLauncher -ExpectedLauncher $nativeLauncher
        Move-Item -LiteralPath $SourceDir -Destination $BackupDir -Force -ErrorAction Stop
        $moved = $true
      } catch {
        $lastMoveError = $_.Exception.Message
      }
    }
    if (-not $moved) {
      $diagPath = Join-Path $LogDirPath 'apply-attempt.json.diagnostics'
      $diag = [ordered]@{
        attemptId = $AttemptIdValue
        stage = 'backup'
        targetDir = $SourceDir
        error = $lastMoveError
        processes = $diagnostics
      }
      try {
        [IO.File]::WriteAllText($diagPath, (ConvertTo-Json -InputObject $diag -Compress -Depth 4), (New-Object Text.UTF8Encoding($false)))
      } catch {}
      Write-ApplyLog "backup 占用诊断: $($lastMoveError) 进程数=$($diagnostics.Count) 详见 $diagPath"
      foreach ($item in $diagnostics) {
        Write-ApplyLog "占用进程 pid=$($item.pid) name=$($item.name) command=$($item.commandLine)"
      }
      if ($busyNative.Count -gt 0) {
        throw "原生启动器仍占用安装目录 请完全退出客户端后重试: $SourceDir"
      }
      throw "无法移动安装目录（可能仍被进程占用）: $SourceDir"
    }
  }
  return $true
}

function Invoke-SetupBackupCleanup {
  param([string]$ActiveBackupDir = '')
  try {
    $nodeExe = Join-Path $AppDir 'scripts\runtime\node\node.exe'
    $cleanupJs = Join-Path $AppDir 'scripts\setup-backup-cleanup.js'
    if (-not (Test-Path -LiteralPath $nodeExe -PathType Leaf) -or -not (Test-Path -LiteralPath $cleanupJs -PathType Leaf)) {
      Write-ApplyLog '回滚点清理跳过：内置 node 或 setup-backup-cleanup.js 不存在'
      return
    }
    $cleanupArgs = @($cleanupJs, '--app-dir', $AppDir, '--data-dir', $DataDir, '--profile', $Profile)
    if ($ActiveBackupDir) { $cleanupArgs += @('--active-backup-dir', $ActiveBackupDir) }
    $output = & $nodeExe $cleanupJs @cleanupArgs
    foreach ($line in @($output)) { if ($line) { Write-ApplyLog ([string]$line) } }
    if ($LASTEXITCODE -ne 0) { Write-ApplyLog "回滚点清理返回非零退出码 code=$LASTEXITCODE 已保留失败目录" }
  } catch {
    Write-ApplyLog "回滚点清理异常已忽略（不影响更新）: $($_.Exception.Message)"
  }
}

function Test-ApplyUserFile {
  param([Parameter(Mandatory = $true)][string]$RelPath)
  # 与 workdaddy.iss 的 IsInstallerManagedFile 对齐：scripts\ 之外、且不属于 Inno 卸载器的文件才算用户文件。
  if ($RelPath -ieq 'scripts' -or $RelPath.StartsWith('scripts\', [StringComparison]::OrdinalIgnoreCase)) { return $false }
  if ($RelPath -ieq 'unins000.exe' -or $RelPath -ieq 'unins000.dat') { return $false }
  if ($RelPath -ieq ('卸载 ' + $productName + '.exe') -or $RelPath -ieq ('卸载 ' + $productName + '.dat')) { return $false }
  return $true
}

function Add-ApplyUserFile {
  param(
    [Parameter(Mandatory = $true)][string]$RootPath,
    [Parameter(Mandatory = $true)][AllowEmptyString()][string]$RelativeDir,
    [Parameter(Mandatory = $true)][AllowEmptyCollection()][System.Collections.Generic.List[string]]$Files
  )
  # 手工递归并跳过重解析点/符号链接，避免 junction 循环或把链接目标当成用户文件。
  $searchPath = if ($RelativeDir) { Join-Path $RootPath $RelativeDir } else { $RootPath }
  foreach ($item in @(Get-ChildItem -LiteralPath $searchPath -Force -ErrorAction Stop)) {
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
    $rel = if ($RelativeDir) { $RelativeDir + '\' + $item.Name } else { $item.Name }
    if ($item.PSIsContainer) {
      Add-ApplyUserFile -RootPath $RootPath -RelativeDir $rel -Files $Files
    } elseif (Test-ApplyUserFile -RelPath $rel) {
      $Files.Add($rel)
    }
  }
}

function Restore-ApplyUserFilesFromBackup {
  param(
    [Parameter(Mandatory = $true)][string]$BackupDir,
    [Parameter(Mandatory = $true)][string]$TargetDir
  )
  # 完整 Setup 更新先把 {app} 改名为回滚点，Setup 看不到旧目录所以不会自行回拷用户文件；
  # 这里在健康校验通过后、删除回滚点前，把旧目录中不属于安装包管理的用户文件补回新目录。
  $backupRoot = Get-Item -LiteralPath $BackupDir -Force -ErrorAction Stop
  if (($backupRoot.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw "回滚点是重解析点 拒绝回拷: $BackupDir" }
  $targetRoot = Get-Item -LiteralPath $TargetDir -Force -ErrorAction Stop
  $targetPrefix = $targetRoot.FullName.TrimEnd('\') + '\'
  $files = New-Object 'System.Collections.Generic.List[string]'
  Add-ApplyUserFile -RootPath $backupRoot.FullName -RelativeDir '' -Files $files
  $restored = 0
  $failed = 0
  foreach ($rel in $files) {
    $source = Join-Path $backupRoot.FullName $rel
    $dest = Join-Path $targetRoot.FullName $rel
    $destFull = [IO.Path]::GetFullPath($dest)
    if (-not $destFull.StartsWith($targetPrefix, [StringComparison]::OrdinalIgnoreCase)) {
      $failed += 1
      Write-ApplyLog "用户文件回拷路径越界 $rel"
      continue
    }
    if (Test-Path -LiteralPath $dest) { continue }
    $parent = Split-Path -Parent $dest
    try {
      if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
      Copy-Item -LiteralPath $source -Destination $dest -Force -ErrorAction Stop
      $restored += 1
    } catch {
      $failed += 1
      Write-ApplyLog "用户文件回拷失败 $rel : $($_.Exception.Message)"
    }
  }
  Write-ApplyLog "用户文件回拷完成 restored=$restored failed=$failed backup=$BackupDir"
  return ($failed -eq 0)
}

$oldDir = "$AppDir.old"
$tmpDir = Join-Path $env:TEMP ("workdaddy-update-" + [guid]::NewGuid().ToString('N'))
$backupMade = $false
$backupDirCreated = $false
$lifecycleValidated = $false
$isSetupPackage = $false
$isRuntimePatch = [bool]$RuntimePatch
$isDeltaPatch = [bool]$DeltaPatch
$isRecoverOnly = [bool]$RecoverOnly
$deltaPrecheck = $null
# 轻量更新与增量更新的备份只包含被替换的 scripts 文件，必须与完整安装目录备份分开存放，
# 否则失败重试或成功后的改名清理会把上一次完整更新的唯一回退副本挤掉。
if ($isRuntimePatch) { $oldDir = "$AppDir.old-runtime" }
if ($isDeltaPatch) { $oldDir = "$AppDir.old-delta" }
try {
  Write-ApplyLog "start attempt=$AttemptId src=$SrcPackage dst=$AppDir port=$Port pid=$PID mode=$($script:ApplyMode) recoverOnly=$isRecoverOnly"
  if ($isDeltaPatch -and $isRuntimePatch) { throw '增量更新模式不能与轻量更新模式同时使用' }
  if ($isRecoverOnly -and ($isDeltaPatch -or $isRuntimePatch)) { throw '恢复模式不能与安装模式同时使用' }
  if ($isRecoverOnly) {
    $recoverySucceeded = Invoke-ApplyRecoverOnly
    Stop-ApplyTranscript
    if ($recoverySucceeded) { exit 0 }
    exit 1
  }
  $previousDaemonVersion = ''
  $previousBuildId = ''
  $previousDaemonPath = Join-Path $AppDir 'scripts\daemon.js'
  if (Test-Path -LiteralPath $previousDaemonPath -PathType Leaf) {
    try {
      $previousDaemonText = Get-Content -LiteralPath $previousDaemonPath -Raw
      $previousVersionMatch = [regex]::Match($previousDaemonText, "const DAEMON_VERSION = '([^']+)'")
      $previousBuildMatch = [regex]::Match($previousDaemonText, "const DAEMON_BUILD_ID = '([^']+)'")
      if ($previousVersionMatch.Success) { $previousDaemonVersion = $previousVersionMatch.Groups[1].Value }
      if ($previousBuildMatch.Success) { $previousBuildId = $previousBuildMatch.Groups[1].Value }
    } catch {}
  }
  if ([string]::IsNullOrWhiteSpace($SrcPackage)) { throw '更新包路径为空' }
  if (-not (Test-Path -LiteralPath $SrcPackage -PathType Leaf)) { throw "更新包不存在: $SrcPackage" }
  $isSetupPackage = ([IO.Path]::GetExtension($SrcPackage) -ieq '.exe')
  if ($isRuntimePatch -and $isSetupPackage) { throw '轻量更新模式只支持 zip 运行时包，不能用于 Setup.exe' }
  if ($isDeltaPatch -and $isSetupPackage) { throw '增量更新模式只支持 zip 增量包，不能用于 Setup.exe' }
  if ($isDeltaPatch) {
    if ([string]::IsNullOrWhiteSpace($ExpectedVersion)) { throw '增量更新缺少预期版本号' }
    if ([string]::IsNullOrWhiteSpace($DeltaFromVersion)) { throw '增量更新缺少基线版本号' }
    $deltaPrecheck = Test-DeltaPatchPackage -PackagePath $SrcPackage -AppDir $AppDir -Profile $Profile -DeltaFromVersion $DeltaFromVersion -ExpectedVersion $ExpectedVersion -ExtractDir $tmpDir
  }
  Set-ApplyStage 'stop'
  Stop-WatchdogAndPort
  # 轻量更新与增量更新只重启 WorkDaddy 自身服务，不打断正在使用的 WorkBuddy 客户端。
  if (-not $isDeltaPatch) {
    if (-not $isRuntimePatch) { Stop-WorkBuddyForUpdate }
  }
  $lifecycleValidated = $true

  foreach ($launcherPath in @((Join-Path $AppDir 'scripts\launcher.cmd'), (Join-Path $oldDir 'scripts\launcher.cmd'))) {
    if (-not (Release-VerifiedLauncherLock -LauncherPath $launcherPath)) { throw "无法释放 launcher.cmd 文件锁: $launcherPath" }
  }

  $packageName = [IO.Path]::GetFileNameWithoutExtension($SrcPackage)
  $packageVersionMatch = [regex]::Match($packageName, '([0-9]+\.[0-9]+\.[0-9]+(?:\.[0-9]+)?)')
  $packageVersion = if ($packageVersionMatch.Success) { $packageVersionMatch.Groups[1].Value } else { '' }
  if ($isSetupPackage) {
    if ([string]::IsNullOrWhiteSpace($packageVersion)) { throw "安装器文件名缺少版本号: $packageName" }
    Write-ApplyLog "artifact inspect setup=$packageName packageVersion=$packageVersion"
    # 安装器必须显式指定 /DIR：否则它会装回自己上次记住的目录，$AppDir 里仍是旧版，
    # 后面的版本校验必然失败（用户表现就是「更新永远装不上」）。
    if (Test-Path -LiteralPath $AppDir) {
      Set-ApplyStage 'backup'
      if (Test-Path -LiteralPath $oldDir) { Remove-Item -LiteralPath $oldDir -Recurse -Force -ErrorAction SilentlyContinue }
      # 先同卷改名 $AppDir 到唯一回滚点，Setup 看到 {app} 不存在会装进全新目录，
      # 不再 robocopy 整目录复制，也不会再生成 .setup-backup-<时间戳> 双份备份。
      $backupDirCreated = $true
      [void](Move-AppDirForBackup -SourceDir $AppDir -BackupDir $oldDir -ProfileId $Profile -LogDirPath $LogDir -AttemptIdValue $AttemptId)
      $backupMade = $true
      Write-ApplyLog "已创建同卷回滚点 $oldDir"
    }
    Set-ApplyStage 'install'
    Invoke-ApplySetupInstaller -Package $SrcPackage -TargetDir $AppDir -LogDir $LogDir
    # Setup 装进全新目录；$oldDir 保留旧版完整清单，供清理器删除新版多余脚本，
    # 失败时 Rollback-App 把 $oldDir 改回 $AppDir 即完成秒级回滚。
    Invoke-PackageScriptCleanup -Mode 'full' -PreviousManifestPath (Join-Path $oldDir 'scripts\package-manifest.json') -NoBackup -Force -Strict
    Set-ApplyStage 'copy'
    $sourceDaemonVersion = $packageVersion
    $sourceBuildId = ''
  } elseif ($isRuntimePatch) {
    Set-ApplyStage 'precheck'
    if ([string]::IsNullOrWhiteSpace($ExpectedVersion)) { throw '轻量更新缺少预期版本号' }
    if (-not (Test-Path -LiteralPath (Join-Path $AppDir 'scripts\daemon.js') -PathType Leaf)) {
      throw "安装目录缺少 scripts\daemon.js 无法应用轻量更新: $AppDir"
    }
    $targetScripts = Join-Path $AppDir 'scripts'
    $targetScriptsFull = [IO.Path]::GetFullPath($targetScripts).TrimEnd('\') + '\'
    if (Test-Path -LiteralPath $oldDir) { Remove-Item -LiteralPath $oldDir -Recurse -Force -ErrorAction SilentlyContinue }
    New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
    Set-ApplyStage 'extract'
    Add-Type -AssemblyName System.IO.Compression.FileSystem | Out-Null
    $zip = [IO.Compression.ZipFile]::OpenRead($SrcPackage)
    try {
      $runtimeEntries = @()
      foreach ($entry in $zip.Entries) {
        $entryName = ([string]$entry.FullName) -replace '\\', '/'
        if ([string]::IsNullOrWhiteSpace($entryName) -or $entryName.EndsWith('/')) { continue }
        if ($entryName -match '[^ -~]' -or $entryName -match ':' -or $entryName -notmatch '^scripts/') {
          throw "轻量更新包包含非法路径条目: $entryName"
        }
        # Windows 会吃掉路径分段末尾的点和空格（runtime. 等于 runtime），
        # 必须在按分段校验前逐段拒绝，否则可以伪装成 runtime./apply-update.ps1 绕过保留名单。
        $segments = @($entryName.Split('/'))
        foreach ($segment in $segments) {
          if ([string]::IsNullOrEmpty($segment) -or $segment -eq '.' -or $segment -eq '..') {
            throw "轻量更新包包含非法路径条目: $entryName"
          }
          if ($segment.EndsWith('.') -or $segment.EndsWith(' ')) {
            throw "轻量更新包包含非法路径条目: $entryName"
          }
          if ($segment -match '(?i)^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$') {
            throw "轻量更新包包含非法路径条目: $entryName"
          }
        }
        if ($entryName -match '(?i)^scripts/runtime(/|$)') { throw "轻量更新包不能覆盖内置运行时: $entryName" }
        if ($entryName -match '(?i)^scripts/[^/]+\.(exe|ps1|cmd|vbs|ico)$') {
          throw "轻量更新包包含保留文件: $entryName"
        }
        $runtimeEntries += $entryName
      }
      if ($runtimeEntries -notcontains 'scripts/daemon.js' -or $runtimeEntries -notcontains 'scripts/inject.js') {
        throw '轻量更新包缺少 daemon.js 或 inject.js'
      }
    } finally {
      $zip.Dispose()
    }
    Expand-ApplyZipArchive -ZipPath $SrcPackage -DestinationDir $tmpDir
    $srcRoot = $tmpDir
    $sourceDaemonText = Get-Content -LiteralPath (Join-Path $srcRoot 'scripts\daemon.js') -Raw
    $sourceDaemonMatch = [regex]::Match($sourceDaemonText, "const DAEMON_VERSION = '([^']+)'")
    $sourceDaemonVersion = if ($sourceDaemonMatch.Success) { $sourceDaemonMatch.Groups[1].Value } else { '' }
    $sourceBuildMatch = [regex]::Match($sourceDaemonText, "const DAEMON_BUILD_ID = '([^']+)'")
    $sourceBuildId = if ($sourceBuildMatch.Success) { $sourceBuildMatch.Groups[1].Value } else { '' }
    $sourceProfilePath = Join-Path $srcRoot 'scripts\profile-id.txt'
    $sourceProfile = if (Test-Path -LiteralPath $sourceProfilePath -PathType Leaf) { (Get-Content -LiteralPath $sourceProfilePath -Raw -Encoding UTF8).Trim() } else { '' }
    Write-ApplyLog "artifact inspect runtime package=$packageName packageVersion=$packageVersion daemonVersion=$sourceDaemonVersion expected=$ExpectedVersion"
    if ([string]::IsNullOrWhiteSpace($sourceDaemonVersion)) { throw '轻量更新包 daemon.js 缺少 DAEMON_VERSION' }
    if ([string]::IsNullOrWhiteSpace($sourceBuildId)) { throw '轻量更新包 daemon.js 缺少 DAEMON_BUILD_ID' }
    if ($sourceProfile -ne $Profile) {
      throw "轻量更新包 profile-id $sourceProfile 与目标 $Profile 不一致"
    }
    if ($sourceDaemonVersion -ne $ExpectedVersion) {
      throw "轻量更新包内部 daemon 版本 $sourceDaemonVersion 与预期版本 $ExpectedVersion 不一致"
    }
    if (-not [string]::IsNullOrWhiteSpace($packageVersion) -and $sourceDaemonVersion -ne $packageVersion) {
      throw "轻量更新包内部 daemon 版本 $sourceDaemonVersion 与文件目标版本 $packageVersion 不一致"
    }
    Set-ApplyStage 'backup'
    New-Item -ItemType Directory -Force -Path $oldDir | Out-Null
    $backupDirCreated = $true
    # 旧 package-manifest.json 会在替换时被新包覆盖；先另存到 $oldDir 根下（不在 scripts/ 下，
    # 因此回滚恢复时不会被拷回 AppDir），供清理器准确知道上一个版本管理过哪些文件。
    $previousManifestTarget = Join-Path $targetScripts 'package-manifest.json'
    $savedPreviousManifest = Join-Path $oldDir 'previous-package-manifest.json'
    if (Test-Path -LiteralPath $previousManifestTarget -PathType Leaf) {
      Copy-Item -LiteralPath $previousManifestTarget -Destination $savedPreviousManifest -Force -ErrorAction SilentlyContinue
    }
    $createdFiles = New-Object System.Collections.Generic.List[string]
    $copyFiles = @()
    foreach ($relWithPrefix in $runtimeEntries) {
      $rel = $relWithPrefix.Substring('scripts/'.Length)
      $srcFile = Join-Path (Join-Path $srcRoot 'scripts') ($rel -replace '/', '\')
      if (-not (Test-Path -LiteralPath $srcFile -PathType Leaf)) { continue }
      $targetFile = Join-Path $targetScripts ($rel -replace '/', '\')
      $resolvedTarget = [IO.Path]::GetFullPath($targetFile)
      if (-not $resolvedTarget.StartsWith($targetScriptsFull, [StringComparison]::OrdinalIgnoreCase)) {
        throw "轻量更新包目标路径越界: $relWithPrefix"
      }
      if (Test-Path -LiteralPath $targetFile -PathType Leaf) {
        $backupFile = Join-Path (Join-Path $oldDir 'scripts') ($rel -replace '/', '\')
        $backupParent = Split-Path -Parent $backupFile
        if ($backupParent -and -not (Test-Path -LiteralPath $backupParent)) {
          New-Item -ItemType Directory -Force -Path $backupParent | Out-Null
        }
        Copy-Item -LiteralPath $targetFile -Destination $backupFile -Force -ErrorAction Stop
      } elseif (-not (Test-Path -LiteralPath $targetFile)) {
        $createdFiles.Add($rel)
      }
      $copyFiles += [pscustomobject]@{ Source = $srcFile; Target = $targetFile }
    }
    $createdList = Join-Path $oldDir 'created-files.txt'
    [IO.File]::WriteAllLines($createdList, [string[]]$createdFiles, (New-Object System.Text.UTF8Encoding($false)))
    $backupMade = $true
    Write-ApplyLog "轻量更新已备份被替换文件 files=$($copyFiles.Count) created=$($createdFiles.Count) backup=$oldDir"
    Set-ApplyStage 'copy'
    foreach ($item in $copyFiles) {
      $targetParent = Split-Path -Parent $item.Target
      if ($targetParent -and -not (Test-Path -LiteralPath $targetParent)) {
        New-Item -ItemType Directory -Force -Path $targetParent | Out-Null
      }
      $copied = $false
      for ($i = 0; $i -lt 10; $i++) {
        try {
          Copy-Item -LiteralPath $item.Source -Destination $item.Target -Force -ErrorAction Stop
          $copied = $true
          break
        } catch {
          Start-Sleep -Milliseconds 300
        }
      }
      if (-not $copied) { throw "轻量更新写入文件失败: $($item.Target)" }
    }
    Write-ApplyLog "轻量更新已替换 scripts 文件数=$($copyFiles.Count)"
    # 删除前被清文件会备份到 $oldDir\scripts\<相对路径>；若后续重启/版本验证失败，
    # Rollback-RuntimePatch 会把 $oldDir\scripts 下所有文件拷回安装目录，自动把旧脚本恢复。
    Invoke-PackageScriptCleanup -Mode 'runtime' -PreviousManifestPath $savedPreviousManifest -BackupScriptsDir (Join-Path $oldDir 'scripts') -Force -Strict
  } elseif ($isDeltaPatch) {
    $sourceDaemonVersion = [string]$deltaPrecheck.SourceDaemonVersion
    $sourceBuildId = [string]$deltaPrecheck.SourceBuildId
    Set-ApplyStage 'backup'
    if (Test-Path -LiteralPath $oldDir) { Remove-Item -LiteralPath $oldDir -Recurse -Force -ErrorAction Stop }
    New-Item -ItemType Directory -Force -Path $oldDir | Out-Null
    $backupDirCreated = $true
    $targetScripts = Join-Path $AppDir 'scripts'
    $targetScriptsFull = [IO.Path]::GetFullPath($targetScripts).TrimEnd('\') + '\'
    $createdFiles = New-Object System.Collections.Generic.List[string]
    $deltaCopyItems = @()
    foreach ($relWithPrefix in @($deltaPrecheck.Files)) {
      $rel = $relWithPrefix.Substring('scripts/'.Length)
      $srcFile = Join-Path (Join-Path $tmpDir 'scripts') ($rel -replace '/', '\')
      if (-not (Test-Path -LiteralPath $srcFile -PathType Leaf)) { throw "增量更新包解压后缺少文件 $relWithPrefix" }
      $targetFile = Join-Path $targetScripts ($rel -replace '/', '\')
      $resolvedTarget = [IO.Path]::GetFullPath($targetFile)
      if (-not $resolvedTarget.StartsWith($targetScriptsFull, [StringComparison]::OrdinalIgnoreCase)) {
        throw "增量更新目标路径越界 $relWithPrefix"
      }
      if (Test-Path -LiteralPath $targetFile -PathType Leaf) {
        $backupFile = Join-Path (Join-Path $oldDir 'scripts') ($rel -replace '/', '\')
        $backupParent = Split-Path -Parent $backupFile
        if ($backupParent -and -not (Test-Path -LiteralPath $backupParent)) {
          New-Item -ItemType Directory -Force -Path $backupParent | Out-Null
        }
        Copy-Item -LiteralPath $targetFile -Destination $backupFile -Force -ErrorAction Stop
      } elseif (-not (Test-Path -LiteralPath $targetFile)) {
        $createdFiles.Add($rel)
      }
      $deltaCopyItems += [pscustomobject]@{ Source = $srcFile; Target = $targetFile }
    }
    foreach ($removedWithPrefix in @($deltaPrecheck.Removed)) {
      $removedRel = $removedWithPrefix.Substring('scripts/'.Length)
      $removedTarget = Join-Path $targetScripts ($removedRel -replace '/', '\')
      $resolvedRemoved = [IO.Path]::GetFullPath($removedTarget)
      if (-not $resolvedRemoved.StartsWith($targetScriptsFull, [StringComparison]::OrdinalIgnoreCase)) {
        throw "增量更新删除路径越界 $removedWithPrefix"
      }
      if (Test-Path -LiteralPath $removedTarget -PathType Leaf) {
        $removedBackup = Join-Path (Join-Path $oldDir 'scripts') ($removedRel -replace '/', '\')
        $removedBackupParent = Split-Path -Parent $removedBackup
        if ($removedBackupParent -and -not (Test-Path -LiteralPath $removedBackupParent)) {
          New-Item -ItemType Directory -Force -Path $removedBackupParent | Out-Null
        }
        Copy-Item -LiteralPath $removedTarget -Destination $removedBackup -Force -ErrorAction Stop
      }
    }
    $createdList = Join-Path $oldDir 'created-files.txt'
    [IO.File]::WriteAllLines($createdList, [string[]]$createdFiles, (New-Object System.Text.UTF8Encoding($false)))
    $backupMade = $true
    Write-ApplyLog "增量更新已备份被替换与删除文件 files=$($deltaCopyItems.Count) removed=$(@($deltaPrecheck.Removed).Count) created=$($createdFiles.Count) backup=$oldDir"
    Set-ApplyStage 'copy'
    foreach ($item in $deltaCopyItems) {
      $targetParent = Split-Path -Parent $item.Target
      if ($targetParent -and -not (Test-Path -LiteralPath $targetParent)) {
        New-Item -ItemType Directory -Force -Path $targetParent | Out-Null
      }
      $copied = $false
      for ($deltaCopyTry = 0; $deltaCopyTry -lt 10; $deltaCopyTry++) {
        try {
          Copy-Item -LiteralPath $item.Source -Destination $item.Target -Force -ErrorAction Stop
          $copied = $true
          break
        } catch {
          Start-Sleep -Milliseconds 300
        }
      }
      if (-not $copied) { throw "增量更新写入文件失败 $($item.Target)" }
    }
    foreach ($removedWithPrefix in @($deltaPrecheck.Removed)) {
      $removedRel = $removedWithPrefix.Substring('scripts/'.Length)
      $removedTarget = Join-Path $targetScripts ($removedRel -replace '/', '\')
      if (-not (Test-Path -LiteralPath $removedTarget)) { continue }
      $removedOk = $false
      for ($deltaRemoveTry = 0; $deltaRemoveTry -lt 10; $deltaRemoveTry++) {
        try {
          Remove-Item -LiteralPath $removedTarget -Force -ErrorAction Stop
          $removedOk = $true
          break
        } catch {
          Start-Sleep -Milliseconds 300
        }
      }
      if (-not $removedOk) { throw "增量更新删除文件失败 $removedTarget" }
    }
    Write-ApplyLog "增量更新已替换文件数=$($deltaCopyItems.Count) 删除文件数=$(@($deltaPrecheck.Removed).Count)"
  } else {
    Set-ApplyStage 'backup'
  # 上一次留下的 .old 可能才是唯一完整的一份（上次在 Move 之后崩溃），
  # 删之前必须先确认当前目录自身是好的。
  if (Test-Path -LiteralPath $oldDir) {
    $oldHasScripts = Test-Path -LiteralPath (Join-Path $oldDir 'scripts\daemon.js')
    $curHasScripts = Test-Path -LiteralPath (Join-Path $AppDir 'scripts\daemon.js')
    if ($oldHasScripts -and -not $curHasScripts) {
      $keepDir = "$AppDir.old-" + (Get-Date -Format 'yyyyMMddHHmmss')
      Move-Item -LiteralPath $oldDir -Destination $keepDir -Force -ErrorAction Stop
      Write-ApplyLog "保留上一次更新的完整备份 $keepDir"
    } else {
      Remove-Item -LiteralPath $oldDir -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
  if (Test-Path -LiteralPath $AppDir) {
    $backupDirCreated = $true
    [void](Move-AppDirForBackup -SourceDir $AppDir -BackupDir $oldDir -ProfileId $Profile -LogDirPath $LogDir -AttemptIdValue $AttemptId)
    $backupMade = $true
  }
  New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
  Set-ApplyStage 'extract'
  # 解包前先校验条目：绝对路径、上级目录（..）和盘符一律拒绝，避免被替换的
  # 更新包借解包写出目标目录之外（zip-slip）。
  Add-Type -AssemblyName System.IO.Compression.FileSystem | Out-Null
  $zip = [IO.Compression.ZipFile]::OpenRead($SrcPackage)
  try {
    foreach ($entry in $zip.Entries) {
      $entryName = [string]$entry.FullName
      if ([string]::IsNullOrWhiteSpace($entryName)) { continue }
      if ($entryName -match '^[\\/]' -or $entryName -match '(^|[\\/])\.\.([\\/]|$)' -or $entryName -match ':') {
        throw "更新包包含非法路径条目: $entryName"
      }
    }
  } finally {
    $zip.Dispose()
  }
  Expand-ApplyZipArchive -ZipPath $SrcPackage -DestinationDir $tmpDir
  $srcRoot = $tmpDir
  if (-not (Test-Path (Join-Path $tmpDir 'scripts\daemon.js'))) {
    $hit = Get-ChildItem -LiteralPath $tmpDir -Recurse -Filter 'daemon.js' -File | Select-Object -First 1
    if ($hit) { $srcRoot = Split-Path $hit.FullName -Parent | Split-Path -Parent }
  }
  foreach ($required in @('scripts\daemon.js', 'scripts\launcher.cmd', 'scripts\win-launcher.js')) {
    if (-not (Test-Path (Join-Path $srcRoot $required) -PathType Leaf)) { throw "更新包缺少 $required" }
  }
  $sourceDaemonText = Get-Content -LiteralPath (Join-Path $srcRoot 'scripts\daemon.js') -Raw
  $sourceDaemonMatch = [regex]::Match($sourceDaemonText, "const DAEMON_VERSION = '([^']+)'")
  $sourceDaemonVersion = if ($sourceDaemonMatch.Success) { $sourceDaemonMatch.Groups[1].Value } else { '' }
  $sourceBuildMatch = [regex]::Match($sourceDaemonText, "const DAEMON_BUILD_ID = '([^']+)'")
  $sourceBuildId = if ($sourceBuildMatch.Success) { $sourceBuildMatch.Groups[1].Value } else { '' }
  $packageName = [IO.Path]::GetFileNameWithoutExtension($SrcPackage)
  $packageVersionMatch = [regex]::Match($packageName, '([0-9]+\.[0-9]+\.[0-9]+(?:\.[0-9]+)?)')
  $packageVersion = if ($packageVersionMatch.Success) { $packageVersionMatch.Groups[1].Value } else { '' }
  Write-ApplyLog "artifact inspect package=$packageName packageVersion=$packageVersion daemonVersion=$sourceDaemonVersion"
  if ([string]::IsNullOrWhiteSpace($sourceDaemonVersion)) { throw '更新包 daemon.js 缺少 DAEMON_VERSION' }
  if ([string]::IsNullOrWhiteSpace($sourceBuildId)) { throw '更新包 daemon.js 缺少 DAEMON_BUILD_ID' }
  if (-not [string]::IsNullOrWhiteSpace($packageVersion) -and $sourceDaemonVersion -ne $packageVersion) {
    throw "更新包内部 daemon 版本 $sourceDaemonVersion 与文件目标版本 $packageVersion 不一致"
  }

  New-Item -ItemType Directory -Force -Path $AppDir | Out-Null
  # 绝对不用 /MIR：镜像会删掉「包内没有」的文件——用户的 .git 仓库、.workbuddy
  # 记忆目录、docs、自己下载的安装包全都属于这一类，一次便携更新就会全没了。
  # /E 只覆盖包内文件，目录里的其它内容原样保留。
  Set-ApplyStage 'copy'
  & robocopy $srcRoot $AppDir /E /NFL /NDL /NJH /NJS /NP | Out-Null
  $rc = $LASTEXITCODE
  Write-ApplyLog "robocopy code=$rc"
  if ($rc -ge 8) { throw "robocopy 复制失败 (code=$rc)" }
  }

  # 新版 launcher/watchdog 必须能正常启动，维护锁在此处释放，早于 restart 拉起进程。
  Remove-ApplyMaintenanceLock
  Set-ApplyStage 'restart'
  $started = Start-ApplyLauncher -TargetDir $AppDir
  Write-ApplyLog "已启动新版 launcher pid=$($started.Id)，等待 daemon"
  Set-ApplyStage 'verify'
  $verifyDeadline = [DateTimeOffset]::Parse($script:Attempt.stageDeadlineAt)
  $status = Wait-ApplyDaemonReady -ExpectedVersion $sourceDaemonVersion -ExpectedBuildId $sourceBuildId -Deadline $verifyDeadline
  $runningVersion = [string]$status.version
  Write-ApplyLog "running daemon version=$runningVersion expected=$sourceDaemonVersion"
  if ($runningVersion -ne $sourceDaemonVersion) {
    throw "新版 daemon 实际版本 $runningVersion 与包内 daemon 版本 $sourceDaemonVersion 不一致"
  }

  # 新版 daemon 健康确认后才释放回滚点：不再把完整备份改名 .old-<yyyyMMddHHmmss>
  # 永久保留，避免每次升级累积整目录副本；清理失败则保留目录供人工恢复。
  # 完整 Setup 更新先把旧目录整体改名为回滚点，Setup 看不到旧 {app} 不会触发 iss 的回拷；
  # 这里在删除回滚点前把旧目录里的用户自有文件补回新目录，回拷失败则保留回滚点避免丢数据。
  $userFilesRestored = $true
  if ($isSetupPackage -and (Test-Path -LiteralPath $oldDir)) {
    try {
      $userFilesRestored = [bool](Restore-ApplyUserFilesFromBackup -BackupDir $oldDir -TargetDir $AppDir)
    } catch {
      $userFilesRestored = $false
      Write-ApplyLog "用户文件回拷异常 保留回滚点: $($_.Exception.Message)"
    }
  }
  $fullBackupPattern = '^' + [regex]::Escape((Split-Path $AppDir -Leaf)) + '\.old-\d{14}$'
  if (Test-Path -LiteralPath $oldDir) {
    if ($oldDir -match $fullBackupPattern) {
      Write-ApplyLog "拒绝删除归档时间戳整目录备份 $oldDir"
    } elseif (-not $userFilesRestored) {
      Write-ApplyLog "用户文件回拷未完成 保留回滚点 $oldDir"
    } else {
      $removed = $false
      for ($i = 0; $i -lt 3; $i++) {
        try {
          Remove-Item -LiteralPath $oldDir -Recurse -Force -ErrorAction Stop
          $removed = $true
          break
        } catch {
          Start-Sleep -Milliseconds 300
        }
      }
      if ($removed) { Write-ApplyLog "健康确认后已清理回滚点 $oldDir" }
      else { Write-ApplyLog "清理回滚点失败（保留 $oldDir）" }
    }
  }
  Invoke-SetupBackupCleanup
  Set-ApplyStage 'done'
  Stop-ApplyTranscript
  exit 0
} catch {
  # 回滚期间保持维护锁，避免托盘/快捷方式在替换目录时重新拉起进程占用文件句柄。
  $failureStage = if ($script:Attempt) { $script:Attempt.stage } else { 'precheck' }
  $failureMessage = $_.Exception.Message
  $errorCode = Get-ApplyErrorCode -Message $failureMessage
  $recoverySucceeded = $false
  $rollbackMode = [string]$script:ApplyMode
  try {
    if ($backupMade -and $isDeltaPatch) {
      Set-ApplyStage 'rollback'
      $recoverySucceeded = Rollback-DeltaPatch -BackupDir $oldDir -TargetDir $AppDir -OldVersion $previousDaemonVersion -OldBuildId $previousBuildId
    } elseif ($backupMade -and $isRuntimePatch) {
      Set-ApplyStage 'rollback'
      $recoverySucceeded = Rollback-RuntimePatch -BackupDir $oldDir -TargetDir $AppDir -OldVersion $previousDaemonVersion -OldBuildId $previousBuildId
    } elseif ($backupMade) {
      Set-ApplyStage 'rollback'
      $recoverySucceeded = Rollback-App -OldDir $oldDir -TargetDir $AppDir
    } else {
      Set-ApplyStage 'rollback'
      # 还没有进入备份阶段：文件系统保持原样，写入 rollback 回执后再恢复并验证旧 daemon。
      Write-ApplyRollbackReceipt -Mode $rollbackMode -RollbackSucceeded $true -FilesRestored $true -CreatedRemoved 0
      try {
        if ([string]::IsNullOrWhiteSpace($previousDaemonVersion)) { throw '无法确认旧版 daemon 版本，回滚未验证' }
        if ($lifecycleValidated) {
          Remove-ApplyMaintenanceLock
          [void](Start-ApplyLauncher -TargetDir $AppDir)
          $rollbackDeadline = [DateTimeOffset]::Parse($script:Attempt.stageDeadlineAt)
          [void](Wait-ApplyDaemonReady -ExpectedVersion $previousDaemonVersion -ExpectedBuildId $previousBuildId -Deadline $rollbackDeadline -Label '旧版 daemon')
          $recoverySucceeded = $true
        } else {
          # 失败发生在停止旧服务之前：先用短宽限确认仍在运行的旧 daemon，未确认再尝试拉起旧启动器。
          $probeDeadline = [DateTimeOffset]::UtcNow.AddSeconds(2)
          $oldProbeVerified = $false
          try {
            [void](Wait-ApplyDaemonReady -ExpectedVersion $previousDaemonVersion -ExpectedBuildId $previousBuildId -Deadline $probeDeadline -Label '旧版 daemon')
            $oldProbeVerified = $true
          } catch {
            Write-ApplyLog "旧 daemon 短探活未确认 $($_.Exception.Message)"
          }
          if ($oldProbeVerified) {
            $recoverySucceeded = $true
          } else {
            Remove-ApplyMaintenanceLock
            [void](Start-ApplyLauncher -TargetDir $AppDir)
            $rollbackDeadline = [DateTimeOffset]::Parse($script:Attempt.stageDeadlineAt)
            [void](Wait-ApplyDaemonReady -ExpectedVersion $previousDaemonVersion -ExpectedBuildId $previousBuildId -Deadline $rollbackDeadline -Label '旧版 daemon')
            $recoverySucceeded = $true
          }
        }
      } catch {
        Write-ApplyLog "回滚后启动或验证失败: $($_.Exception.Message)"
      }
    }
  } catch {
    Write-ApplyLog "回滚流程异常: $($_.Exception.Message)"
    $recoverySucceeded = $false
  }
  $outcome = if ($recoverySucceeded) { 'restored' } else { 'manualRequired' }
  # 备份阶段中途失败（$backupMade 仍为 false）留下的只会是半份备份目录，不是可用回滚点；
  # 任何失败/恢复路径都清掉它，避免后续 RecoverOnly 误选。
  if (-not $backupMade -and $backupDirCreated -and (Test-Path -LiteralPath $oldDir)) {
    try {
      Remove-Item -LiteralPath $oldDir -Recurse -Force -ErrorAction Stop
      Write-ApplyLog "已清理未完成的备份目录 $oldDir"
    } catch {
      Write-ApplyLog "清理未完成备份目录失败 $oldDir $($_.Exception.Message)"
    }
  }
  if ($outcome -eq 'restored') {
    if ($backupMade -and ($isDeltaPatch -or $isRuntimePatch) -and (Test-Path -LiteralPath $oldDir)) {
      try {
        Remove-Item -LiteralPath $oldDir -Recurse -Force -ErrorAction Stop
        Write-ApplyLog "已清理回滚备份 $oldDir"
      } catch {
        Write-ApplyLog "清理回滚备份失败 $oldDir $($_.Exception.Message)"
      }
    }
    Remove-ApplyMaintenanceLock
  } else {
    $script:KeepMaintenanceLock = $true
    try {
      $keepLockPath = Join-Path $LogDir '.maintenance-lock'
      if (-not (Test-Path -LiteralPath $keepLockPath)) { Write-ApplyMaintenanceLock }
    } catch {
      Write-ApplyLog "重建维护锁失败 $($_.Exception.Message)"
    }
    Write-ApplyLog "回滚未完成 已保留备份与维护锁 需要手动恢复安装目录 $AppDir"
  }
  Write-ApplyFailure -Stage $failureStage -Message $failureMessage -ErrorCode $errorCode -RollbackSucceeded ($outcome -eq 'restored')
  Write-ApplyFinalReceipt -Mode $rollbackMode -Outcome $outcome -OldDaemonVerified ($outcome -eq 'restored') -ErrorCode $errorCode -ErrorMessage $failureMessage
  Stop-ApplyTranscript
  exit 1
} finally {
  if (-not $script:KeepMaintenanceLock) {
    Remove-ApplyMaintenanceLock
  }
  # 临时解包目录不论走到哪一步都要清掉（进程被外部结束时 finally 不执行，
  # daemon 侧还有 removeStaleUpdatePartials 兜底）。
  try { if (Test-Path -LiteralPath $tmpDir) { Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue } } catch {}
  if ($lifecycleValidated) {
    try { Remove-Item -LiteralPath (Join-Path $LogDir 'pending.json') -Force -ErrorAction SilentlyContinue } catch {}
  }
}
