function ConvertTo-WindowsCommandLineArgs {
  param([Parameter(Mandatory = $true)][string]$CommandLine)
  if ([string]::IsNullOrWhiteSpace($CommandLine) -or
      $CommandLine.IndexOfAny([char[]]@([char]0, [char]10, [char]13)) -ge 0) {
    throw '进程命令行为空或包含非法字符'
  }

  $arguments = [System.Collections.Generic.List[string]]::new()
  $index = 0
  while ($index -lt $CommandLine.Length) {
    while ($index -lt $CommandLine.Length -and [char]::IsWhiteSpace($CommandLine[$index])) { $index++ }
    if ($index -ge $CommandLine.Length) { break }
    $argument = New-Object Text.StringBuilder
    $inQuotes = $false
    $tokenStarted = $false
    while ($index -lt $CommandLine.Length) {
      $character = $CommandLine[$index]
      if (-not $inQuotes -and [char]::IsWhiteSpace($character)) { break }

      if ($character -eq [char]92) {
        $slashStart = $index
        while ($index -lt $CommandLine.Length -and $CommandLine[$index] -eq [char]92) { $index++ }
        $slashCount = $index - $slashStart
        if ($index -lt $CommandLine.Length -and $CommandLine[$index] -eq [char]34) {
          [void]$argument.Append(('\' * [int][Math]::Floor($slashCount / 2)))
          if (($slashCount % 2) -eq 1) {
            [void]$argument.Append([char]34)
          } else {
            $inQuotes = -not $inQuotes
          }
          $index++
        } else {
          [void]$argument.Append(('\' * $slashCount))
        }
        $tokenStarted = $true
        continue
      }

      if ($character -eq [char]34) {
        $inQuotes = -not $inQuotes
        $tokenStarted = $true
        $index++
        continue
      }
      [void]$argument.Append($character)
      $tokenStarted = $true
      $index++
    }
    if ($inQuotes) { throw '进程命令行包含未闭合引号' }
    if (-not $tokenStarted -or $argument.Length -eq 0) { throw '进程命令行包含空参数' }
    $arguments.Add($argument.ToString())
  }
  if ($arguments.Count -eq 0) { throw '进程命令行没有参数' }
  return $arguments.ToArray()
}

function Resolve-StrictWindowsPath {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [scriptblock]$PathResolver
  )
  if ([string]::IsNullOrWhiteSpace($Path) -or -not [IO.Path]::IsPathRooted($Path)) {
    throw "路径不是绝对路径: $Path"
  }
  $resolved = if ($PathResolver) {
    & $PathResolver $Path
  } else {
    (Resolve-Path -LiteralPath $Path -ErrorAction Stop).ProviderPath
  }
  if ([string]::IsNullOrWhiteSpace([string]$resolved) -or -not [IO.Path]::IsPathRooted([string]$resolved)) {
    throw "无法解析绝对路径: $Path"
  }
  return [IO.Path]::GetFullPath([string]$resolved).TrimEnd('\', '/')
}

function Test-SameWindowsPath {
  param(
    [Parameter(Mandatory = $true)][string]$Left,
    [Parameter(Mandatory = $true)][string]$Right,
    [scriptblock]$PathResolver
  )
  try {
    $leftPath = Resolve-StrictWindowsPath -Path $Left -PathResolver $PathResolver
    $rightPath = Resolve-StrictWindowsPath -Path $Right -PathResolver $PathResolver
    return [StringComparer]::OrdinalIgnoreCase.Equals($leftPath, $rightPath)
  } catch {
    return $false
  }
}

function Test-StrictCommandTokenPath {
  param(
    [Parameter(Mandatory = $true)][string]$Token,
    [Parameter(Mandatory = $true)][string]$ExpectedPath,
    [scriptblock]$PathResolver
  )
  if ([string]::IsNullOrEmpty($Token) -or $Token -cne $Token.Trim() -or
      $Token.IndexOfAny([char[]]@([char]0, [char]10, [char]13)) -ge 0) { return $false }
  return Test-SameWindowsPath -Left $Token -Right $ExpectedPath -PathResolver $PathResolver
}

# 进程所有者查询不能走 Invoke-CimMethod GetOwner：每个进程一次 DCOM 方法调用，
# 本机 13 个 WorkBuddy 进程实测要 13 到 19 秒，超过进程枚举 10 秒超时，导致客户端
# 安装目录解析失败、注入安装根退回默认路径，页面 URL 不在该目录下后被拒绝注入。
# 改为进程令牌查询，返回格式与原先的 Domain\User 一致。
if (-not ('WorkDaddyNativeProcessOwner' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;

public static class WorkDaddyNativeProcessOwner {
  private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  private const uint TOKEN_QUERY = 0x0008;
  private const int TokenUser = 1;

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr handle);
  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr buffer, int length, out int returned);

  public static string GetOwner(int pid) {
    IntPtr process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (process == IntPtr.Zero) {
      int error = Marshal.GetLastWin32Error();
      if (error == 87) throw new InvalidOperationException("WORKDADDY_PROCESS_GONE");
      throw new Win32Exception(error);
    }
    try {
      IntPtr token;
      if (!OpenProcessToken(process, TOKEN_QUERY, out token)) throw new Win32Exception(Marshal.GetLastWin32Error());
      try {
        int needed = 0;
        GetTokenInformation(token, TokenUser, IntPtr.Zero, 0, out needed);
        if (needed <= 0) throw new Win32Exception(Marshal.GetLastWin32Error());
        IntPtr buffer = Marshal.AllocHGlobal(needed);
        try {
          int returned;
          if (!GetTokenInformation(token, TokenUser, buffer, needed, out returned)) throw new Win32Exception(Marshal.GetLastWin32Error());
          IntPtr sid = Marshal.ReadIntPtr(buffer);
          return new SecurityIdentifier(sid).Translate(typeof(NTAccount)).Value;
        } finally {
          Marshal.FreeHGlobal(buffer);
        }
      } finally {
        CloseHandle(token);
      }
    } finally {
      CloseHandle(process);
    }
  }
}
'@
}

function ConvertTo-WorkDaddyProcessRecord {
  param([Parameter(Mandatory = $true)]$Process)
  $processId = 0
  if (-not [int]::TryParse([string]$Process.ProcessId, [ref]$processId) -or $processId -le 0 -or
      [string]::IsNullOrWhiteSpace([string]$Process.Name) -or
      [string]::IsNullOrWhiteSpace([string]$Process.ExecutablePath) -or
      [string]::IsNullOrWhiteSpace([string]$Process.CommandLine)) { throw 'CIM 进程身份字段不完整' }
  try {
    $owner = [WorkDaddyNativeProcessOwner]::GetOwner($processId)
  } catch {
    if (Test-CimProcessDisappearedError $_) { return $null }
    throw
  }
  if ([string]::IsNullOrWhiteSpace([string]$owner)) {
    throw "无法确认 PID $processId 的进程所有者"
  }
  $arguments = [string[]]@(ConvertTo-WindowsCommandLineArgs -CommandLine ([string]$Process.CommandLine))
  if ($arguments.Count -eq 0 -or @($arguments | Where-Object { $null -eq $_ }).Count -ne 0) {
    throw "PID $processId 的原生 Arguments 无效"
  }
  $currentOwner = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  return [pscustomobject]@{
    ProcessId = $processId
    ParentProcessId = [int]$Process.ParentProcessId
    Name = [string]$Process.Name
    ExecutablePath = Resolve-StrictWindowsPath -Path ([string]$Process.ExecutablePath)
    CommandLine = [string]$Process.CommandLine
    ArgumentsSource = 'CommandLineToArgvW'
    Arguments = $arguments
    Owner = $owner
    OwnerIsCurrent = [StringComparer]::OrdinalIgnoreCase.Equals($owner, $currentOwner)
  }
}

function Test-CimProcessDisappearedError {
  param([Parameter(Mandatory = $true)]$ErrorRecord)
  $text = ([string]$ErrorRecord.Exception + ' ' + [string]$ErrorRecord).Trim()
  if ($text -match '(?i)(0x80041002|ObjectNotFound|not found|不存在|WORKDADDY_PROCESS_GONE)') { return $true }
  # 中文 Windows 的 WMI ObjectNotFound 文本只有「找不到」，既没有 HRESULT 也没有
  # not found。按英文匹配会把它当成「进程行无法验证」，于是退出客户端、恢复备份
  # 永远失败关闭在「无法确认客户端进程状态」，而进程其实已经退掉。
  # 只认结尾的「找不到/未找到」：Resolve-Path 的「找不到路径 '...'。」不会命中。
  return $text -match '(找不到|未找到)\s*$'
}

function ConvertTo-WorkDaddyProcessRecordIfPresent {
  param([Parameter(Mandatory = $true)]$Process)
  try { return ConvertTo-WorkDaddyProcessRecord -Process $Process }
  catch {
    if (Test-CimProcessDisappearedError $_) { return $null }
    # 保留无法验证的匹配行作为错误标记，交给调用方标记枚举不完整；
    # 不能静默丢弃，否则会被误判为“没有进程在运行”。
    $processId = 0
    $parsedProcessId = 0
    if ([int]::TryParse([string]$Process.ProcessId, [ref]$parsedProcessId)) { $processId = $parsedProcessId }
    return [pscustomobject]@{
      WorkDaddyProcessError = [pscustomobject]@{
        Code = 'unreadable-process'
        Message = [string]$_.Exception.Message
        ProcessId = $processId
        Name = [string]$Process.Name
      }
    }
  }
}

function Test-ExactNodeEntryCommandLine {
  param(
    [Parameter(Mandatory = $true)][string]$CommandLine,
    [Parameter(Mandatory = $true)][string]$ExpectedScript,
    [string]$ExpectedNode = '',
    [scriptblock]$PathResolver
  )
  try {
    $arguments = @(ConvertTo-WindowsCommandLineArgs -CommandLine $CommandLine)
    if ($arguments.Count -lt 2) { return $false }
    if (-not [string]::IsNullOrWhiteSpace($ExpectedNode) -and
        -not (Test-StrictCommandTokenPath -Token $arguments[0] -ExpectedPath $ExpectedNode -PathResolver $PathResolver)) {
      return $false
    }
    $entryIndex = 1
    if ($arguments[$entryIndex] -ceq '--experimental-sqlite') { $entryIndex++ }
    if ($entryIndex -ge $arguments.Count) { return $false }
    if ($arguments.Count -ne ($entryIndex + 1)) { return $false }
    return Test-StrictCommandTokenPath -Token $arguments[$entryIndex] -ExpectedPath $ExpectedScript -PathResolver $PathResolver
  } catch {
    return $false
  }
}

function Test-ExactCmdLauncherCommandLine {
  param(
    [Parameter(Mandatory = $true)][string]$CommandLine,
    [Parameter(Mandatory = $true)][string]$ExpectedLauncher,
    [string]$ExpectedCmd = '',
    [scriptblock]$PathResolver
  )
  try {
    $arguments = @(ConvertTo-WindowsCommandLineArgs -CommandLine $CommandLine)
    if ($arguments.Count -lt 1 -or
        (-not [string]::IsNullOrWhiteSpace($ExpectedCmd) -and
         -not (Test-StrictCommandTokenPath -Token $arguments[0] -ExpectedPath $ExpectedCmd -PathResolver $PathResolver))) {
      return $false
    }
    if ($arguments.Count -eq 5 -and
        $arguments[1] -ieq '/d' -and $arguments[2] -ieq '/c' -and
        $arguments[3] -ieq 'call') {
      return Test-StrictCommandTokenPath -Token $arguments[4] -ExpectedPath $ExpectedLauncher -PathResolver $PathResolver
    }
    if ($arguments.Count -eq 3 -and $arguments[1] -ieq '/c') {
      return Test-StrictCommandTokenPath -Token $arguments[2] -ExpectedPath $ExpectedLauncher -PathResolver $PathResolver
    }
    return $false
  } catch {
    return $false
  }
}

function Get-StrictProcessRecord {
  param([Parameter(Mandatory = $true)][int]$ProcessId)
  if ($ProcessId -le 0) { throw "无效 PID: $ProcessId" }
  $rows = @(Get-CimInstance Win32_Process -Filter ("ProcessId = {0}" -f $ProcessId) -ErrorAction Stop)
  if ($rows.Count -eq 0) { return $null }
  if ($rows.Count -ne 1) { throw "PID $ProcessId 的 CIM 记录不唯一" }
  $record = ConvertTo-WorkDaddyProcessRecord -Process $rows[0]
  if ($null -eq $record) { return $null }
  if ([int]$record.ProcessId -ne $ProcessId) { throw "PID $ProcessId 的 CIM 记录不匹配" }
  return $record
}

function Assert-SameProcessOwner {
  param([Parameter(Mandatory = $true)]$Process)
  $currentOwner = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  if (-not [StringComparer]::OrdinalIgnoreCase.Equals([string]$Process.Owner, $currentOwner)) {
    throw "PID $($Process.ProcessId) 不属于当前用户"
  }
}

function Assert-NodeProcessIdentity {
  param(
    [Parameter(Mandatory = $true)]$Process,
    [Parameter(Mandatory = $true)][int]$ExpectedPid,
    [Parameter(Mandatory = $true)][string]$ExpectedScript
  )
  if ([int]$Process.ProcessId -ne $ExpectedPid -or [string]$Process.Name -ine 'node.exe') {
    throw "PID $ExpectedPid 不是目标 Node 进程"
  }
  Assert-SameProcessOwner -Process $Process
  $executable = Resolve-StrictWindowsPath -Path ([string]$Process.ExecutablePath)
  if ([IO.Path]::GetFileName($executable) -ine 'node.exe') {
    throw "PID $ExpectedPid 的可执行文件不是 node.exe"
  }
  if (-not (Test-ExactNodeEntryCommandLine -CommandLine ([string]$Process.CommandLine) -ExpectedScript $ExpectedScript -ExpectedNode $executable)) {
    throw "PID $ExpectedPid 的 Node 入口脚本不匹配"
  }
  return $Process
}

function Assert-CmdLauncherIdentity {
  param(
    [Parameter(Mandatory = $true)]$Process,
    [Parameter(Mandatory = $true)][string]$ExpectedLauncher
  )
  if ([string]$Process.Name -ine 'cmd.exe') { throw "PID $($Process.ProcessId) 不是 cmd.exe" }
  Assert-SameProcessOwner -Process $Process
  $systemCmd = Join-Path ([Environment]::SystemDirectory) 'cmd.exe'
  if (-not (Test-SameWindowsPath -Left ([string]$Process.ExecutablePath) -Right $systemCmd)) {
    throw "PID $($Process.ProcessId) 的 cmd.exe 路径不匹配"
  }
  if (-not (Test-ExactCmdLauncherCommandLine -CommandLine ([string]$Process.CommandLine) -ExpectedLauncher $ExpectedLauncher -ExpectedCmd $systemCmd)) {
    throw "PID $($Process.ProcessId) 的 launcher.cmd 入口不匹配"
  }
  return $Process
}

function Get-UniqueNodeProcessForScript {
  param(
    [Parameter(Mandatory = $true)][string]$ExpectedScript,
    [int]$ExpectedParentProcessId = 0
  )
  $matches = @(Get-VerifiedNodeProcessesForScript -ExpectedScript $ExpectedScript -ExpectedParentProcessId $ExpectedParentProcessId)
  if ($matches.Count -gt 1) { throw "目标 Node 入口存在多个进程: $ExpectedScript" }
  if ($matches.Count -eq 0) { return $null }
  return $matches[0]
}

function Get-VerifiedNodeProcessesForScript {
  param(
    [Parameter(Mandatory = $true)][string]$ExpectedScript,
    [int]$ExpectedParentProcessId = 0
  )
  $matches = @()
  $scriptName = [IO.Path]::GetFileName($ExpectedScript)
  if ([string]::IsNullOrWhiteSpace($scriptName) -or
      $scriptName.IndexOfAny([char[]]@([char]0, [char]10, [char]13, [char]39)) -ge 0) {
    throw '目标 Node 入口脚本名称无效'
  }
  $scriptName = $scriptName.Replace("'", "''")
  $currentSessionId = [int](Get-Process -Id $PID -ErrorAction Stop).SessionId
  # 先让 CIM 在服务端按可信脚本名筛选，避免同会话中无关的受保护 Node
  # 进程（命令行/路径不可读）阻断当前 profile 的精确身份验证。
  $commandHint = " AND CommandLine LIKE '%$scriptName%'"
  $filter = if ($ExpectedParentProcessId -gt 0) {
    "Name = 'node.exe' AND SessionId = $currentSessionId AND ParentProcessId = $ExpectedParentProcessId$commandHint"
  } else { "Name = 'node.exe' AND SessionId = $currentSessionId$commandHint" }
  $rows = @(Get-CimInstance Win32_Process -Filter $filter -ErrorAction Stop)
  foreach ($row in $rows) {
    if ([string]$row.Name -ine 'node.exe' -or
        [string]::IsNullOrWhiteSpace([string]$row.CommandLine)) {
      throw 'Node 进程身份字段不完整，无法证明目标进程不存在'
    }
    if (-not (Test-ExactNodeEntryCommandLine -CommandLine ([string]$row.CommandLine) -ExpectedScript $ExpectedScript)) {
      continue
    }
    $processId = 0
    if (-not [int]::TryParse([string]$row.ProcessId, [ref]$processId) -or $processId -le 0) {
      throw '目标 Node 进程 PID 无效'
    }
    $record = Get-StrictProcessRecord -ProcessId $processId
    if ($null -eq $record) { throw "目标 Node 进程 PID=$processId 在身份验证期间消失" }
    $matches += ,(Assert-NodeProcessIdentity -Process $record -ExpectedPid $processId -ExpectedScript $ExpectedScript)
  }
  return $matches
}

function Get-ListeningProcessIdsFromLines {
  param(
    [Parameter(Mandatory = $true)][int]$Port,
    [Parameter(Mandatory = $true)][AllowEmptyString()][string[]]$Lines
  )
  $ids = New-Object 'System.Collections.Generic.HashSet[int]'
  foreach ($line in $Lines) {
    $parts = ([string]$line).Trim() -split '\s+'
    if ($parts.Count -lt 5 -or $parts[3] -notmatch '^LISTENING$') { continue }
    if ($parts[1] -notmatch (':' + [regex]::Escape([string]$Port) + '$')) { continue }
    $parsed = 0
    if (-not [int]::TryParse($parts[$parts.Count - 1], [ref]$parsed) -or $parsed -le 0) {
      throw "端口 $Port 的监听 PID 无效"
    }
    [void]$ids.Add($parsed)
  }
  return @($ids)
}

function Get-UniqueListeningProcessId {
  param([Parameter(Mandatory = $true)][int]$Port)
  $netstat = Join-Path ([Environment]::SystemDirectory) 'netstat.exe'
  $lines = @(& $netstat -ano -p tcp 2>&1)
  if ($LASTEXITCODE -ne 0) { throw "无法查询端口 $Port 的监听进程" }
  $ids = @(Get-ListeningProcessIdsFromLines -Port $Port -Lines $lines)
  if ($ids.Count -gt 1) { throw "端口 $Port 的监听 PID 不唯一" }
  if ($ids.Count -eq 0) { return $null }
  return [int]$ids[0]
}

function Get-AuthenticatedWorkDaddyStatus {
  param(
    [Parameter(Mandatory = $true)][string]$DataDir,
    [Parameter(Mandatory = $true)][int]$Port,
    [Parameter(Mandatory = $true)][string]$ExpectedProfile,
    [Parameter(Mandatory = $true)][string]$ExpectedVersion,
    [switch]$AllowVersionMismatch
  )
  $tokenFile = Join-Path $DataDir '.api-token'
  if (-not (Test-Path -LiteralPath $tokenFile -PathType Leaf)) {
    throw '当前 profile 缺少本地 API 身份凭证'
  }
  $token = (Get-Content -LiteralPath $tokenFile -Raw -ErrorAction Stop).Trim()
  if ($token -notmatch '^[A-Fa-f0-9]{64}$') { throw '当前 profile 的本地 API 身份凭证无效' }
  try {
    $response = Invoke-WebRequest `
      -UseBasicParsing `
      -Uri ("http://127.0.0.1:$Port/api/status") `
      -Headers @{ 'X-WorkDaddy-Token' = $token } `
      -TimeoutSec 8 `
      -ErrorAction Stop
    $status = $response.Content | ConvertFrom-Json -ErrorAction Stop
  } catch {
    throw ('无法通过本地身份凭证确认正在运行的 WorkDaddy: ' + $_.Exception.Message)
  }
  $statusPid = 0
  if ($null -eq $status -or $status.ok -ne $true -or
      -not [int]::TryParse([string]$status.pid, [ref]$statusPid) -or $statusPid -le 0) {
    throw '本地 WorkDaddy 状态中的 PID 无效'
  }
  if ([string]$status.profile.id -cne $ExpectedProfile) { throw '本地 WorkDaddy profile 不匹配' }
  if (-not $AllowVersionMismatch -and [string]$status.version -cne $ExpectedVersion) {
    throw '本地 WorkDaddy version 不匹配'
  }
  if ([string]$status.privilege -cne 'elevated') { throw '本地 WorkDaddy 不是管理员权限进程' }
  if ([string]::IsNullOrWhiteSpace([string]$status.dataDir)) {
    throw '本地 WorkDaddy 未接受当前 profile 身份凭证'
  }
  $expectedDataDir = [IO.Path]::GetFullPath($DataDir).TrimEnd([IO.Path]::DirectorySeparatorChar)
  $actualDataDir = [IO.Path]::GetFullPath([string]$status.dataDir).TrimEnd([IO.Path]::DirectorySeparatorChar)
  if (-not [StringComparer]::OrdinalIgnoreCase.Equals($expectedDataDir, $actualDataDir)) {
    throw '本地 WorkDaddy 数据目录不匹配'
  }
  $listenerPid = Get-UniqueListeningProcessId -Port $Port
  if ($null -eq $listenerPid -or $listenerPid -ne $statusPid) {
    throw '本地 WorkDaddy 状态 PID 与监听 PID 不匹配'
  }
  return $status
}

function Stop-VerifiedProcess {
  param([Parameter(Mandatory = $true)]$Process)
  $targetPid = [int]$Process.ProcessId
  $current = Get-StrictProcessRecord -ProcessId $targetPid
  if ($null -eq $current) { return }
  if (-not [StringComparer]::OrdinalIgnoreCase.Equals([string]$current.Name, [string]$Process.Name) -or
      -not [StringComparer]::OrdinalIgnoreCase.Equals([string]$current.ExecutablePath, [string]$Process.ExecutablePath) -or
      -not [StringComparer]::OrdinalIgnoreCase.Equals([string]$current.Owner, [string]$Process.Owner) -or
      -not [StringComparer]::Ordinal.Equals([string]$current.CommandLine, [string]$Process.CommandLine)) {
    throw "PID $targetPid 在终止前发生身份变化"
  }
  Assert-SameProcessOwner -Process $current
  $taskkill = Join-Path ([Environment]::SystemDirectory) 'taskkill.exe'
  & $taskkill /F /PID $targetPid 2>$null | Out-Null
  $taskkillFailed = $LASTEXITCODE -ne 0
  $lastReadError = $null
  for ($attempt = 0; $attempt -lt 20; $attempt++) {
    try {
      if ($null -eq (Get-StrictProcessRecord -ProcessId $targetPid)) { return }
      $lastReadError = $null
    } catch {
      # A terminated process can remain in CIM briefly without path/command-line
      # fields. Retry within the bounded exit window instead of treating that
      # transient record as a new process or as proof of successful exit.
      $lastReadError = $_.Exception.Message
    }
    Start-Sleep -Milliseconds 200
  }
  if ($null -ne $lastReadError) {
    throw "无法确认已验证进程 PID=$targetPid 是否退出: $lastReadError"
  }
  if ($taskkillFailed) { throw "taskkill 无法结束已验证进程 PID=$targetPid" }
  throw "已验证进程 PID=$targetPid 未退出"
}

function Resolve-ExpectedNativeLauncher {
  param(
    [Parameter(Mandatory = $true)][string]$AppDir,
    [Parameter(Mandatory = $true)][string]$Profile
  )
  $fileBase = @{
    'workbuddy-cn' = 'WorkDaddy'
    'workbuddy-ai' = 'WorkDaddyAI'
    'codebuddy-cn' = 'CodeDaddyCN'
    'codebuddy-intl' = 'CodeDaddy'
  }[$Profile]
  if ([string]::IsNullOrWhiteSpace($fileBase)) { throw "不支持的 profile: $Profile" }
  $primary = Join-Path $AppDir ($fileBase + 'Launcher.exe')
  if (Test-Path -LiteralPath $primary -PathType Leaf) { return $primary }
  # 动态拼接旧名，避免打包脚本的品牌字符串替换把回退分支改写成产品专属名。
  $legacyName = 'WorkDaddy' + 'Launcher.exe'
  $legacy = Join-Path $AppDir $legacyName
  $profileIdFile = Join-Path $AppDir 'scripts\profile-id.txt'
  $profileId = if (Test-Path -LiteralPath $profileIdFile -PathType Leaf) {
    (Get-Content -LiteralPath $profileIdFile -Raw -ErrorAction Stop).Trim()
  } else { '' }
  if (Test-Path -LiteralPath $legacy -PathType Leaf) {
    if ([string]::IsNullOrWhiteSpace($profileId) -or $profileId -ieq $Profile) { return $legacy }
  }
  return $primary
}

function Assert-ExpectedNativeLauncherPath {
  param(
    [Parameter(Mandatory = $true)][string]$ExpectedLauncher,
    [Parameter(Mandatory = $true)][string]$AppDir
  )
  # 纯字符串路径比较：回滚时 $AppDir 可能已被移入 .old，不能要求文件当前存在。
  $allowedNames = @('WorkDaddy', 'WorkDaddyAI', 'CodeDaddyCN', 'CodeDaddy') | ForEach-Object { $_ + 'Launcher.exe' }
  $name = [IO.Path]::GetFileName($ExpectedLauncher)
  if ($name -notin $allowedNames) {
    throw "不允许的原生启动器镜像名: $name"
  }
  if (-not [IO.Path]::IsPathRooted($ExpectedLauncher)) {
    throw "原生启动器路径不是绝对路径: $ExpectedLauncher"
  }
  $parent = [IO.Path]::GetFullPath((Split-Path -Parent $ExpectedLauncher)).TrimEnd('\', '/')
  $app = [IO.Path]::GetFullPath($AppDir).TrimEnd('\', '/')
  if (-not [StringComparer]::OrdinalIgnoreCase.Equals($parent, $app)) {
    throw "原生启动器不在目标安装目录内: $ExpectedLauncher"
  }
  return $ExpectedLauncher
}

function Get-NativeLauncherHelperArguments {
  # 常驻原生启动器命令行只有 EXE 自身，偶尔带 --desktop-shell-relaunch 或 --profile/--app-dir；
  # 同镜像 helper 属于停止、安装或诊断流程，不能当作常驻宿主终止。
  return @(
    '--stop-lifecycle', '--self-test', '--check-workbuddy', '--list-workbuddy',
    '--check-elevated-session', '--terminate-workbuddy', '--desktop-token-status',
    '--elevated-session-consent', '--relaunch-workbuddy',
    '--accept-elevated-session', '--file-version', '--launch-context', '--target-info'
  )
}

function Test-NativeLauncherIdentity {
  param(
    [Parameter(Mandatory = $true)]$Process,
    [Parameter(Mandatory = $true)][string]$ExpectedLauncher
  )
  $helperArguments = Get-NativeLauncherHelperArguments
  $expectedName = [IO.Path]::GetFileName($ExpectedLauncher)
  if ([string]$Process.Name -ine $expectedName) { return $false }
  if (-not (Test-SameWindowsPath -Left ([string]$Process.ExecutablePath) -Right $ExpectedLauncher)) { return $false }
  $arguments = @($Process.Arguments)
  if ($arguments.Count -eq 0) { return $false }
  if (-not (Test-StrictCommandTokenPath -Token $arguments[0] -ExpectedPath $ExpectedLauncher)) { return $false }
  for ($index = 1; $index -lt $arguments.Count; $index++) {
    if ($helperArguments -contains [string]$arguments[$index]) { return $false }
  }
  # 路径与镜像都已精确匹配当前安装的启动器，属主不同必须失败关闭而不能静默忽略，
  # 否则残留的跨用户句柄会让整目录 Move-Item 持续失败。
  Assert-SameProcessOwner -Process $Process
  return $true
}

function Get-VerifiedNativeLaunchers {
  param([Parameter(Mandatory = $true)][string]$ExpectedLauncher)
  $name = [IO.Path]::GetFileName($ExpectedLauncher).Replace("'", "''")
  $sessionId = [int](Get-Process -Id $PID -ErrorAction Stop).SessionId
  $rows = @(Get-CimInstance Win32_Process `
    -Filter ("Name = '{0}' AND SessionId = {1}" -f $name, $sessionId) -ErrorAction Stop)
  $helperArguments = Get-NativeLauncherHelperArguments
  $matches = @()
  foreach ($row in $rows) {
    # 先按镜像路径与 helper 参数过滤，再读取属主，避免同会话其它用户或提权 helper 触发 GetOwner 拒绝访问。
    if (-not (Test-SameWindowsPath -Left ([string]$row.ExecutablePath) -Right $ExpectedLauncher)) { continue }
    $tokens = @(ConvertTo-WindowsCommandLineArgs -CommandLine ([string]$row.CommandLine))
    if ($tokens.Count -eq 0 -or ($tokens.Count -gt 1 -and ($helperArguments -contains [string]$tokens[1]))) { continue }
    $record = Get-StrictProcessRecord -ProcessId ([int]$row.ProcessId)
    if ($null -eq $record) { continue }   # 进程刚退出，非错误
    if (Test-NativeLauncherIdentity -Process $record -ExpectedLauncher $ExpectedLauncher) {
      $matches += ,$record
    }
  }
  return $matches
}

function Stop-VerifiedNativeLauncher {
  param([Parameter(Mandatory = $true)][string]$ExpectedLauncher)
  # 停止前先尽量温和关闭顶层窗口，失败不阻塞，随后仍由精确身份校验强制兜底。
  foreach ($windowProcess in @(Get-VerifiedNativeLaunchers -ExpectedLauncher $ExpectedLauncher)) {
    try {
      $nativeProcess = Get-Process -Id ([int]$windowProcess.ProcessId) -ErrorAction SilentlyContinue
      if ($nativeProcess) { [void]$nativeProcess.CloseMainWindow() }
    } catch {}
  }
  foreach ($p in @(Get-VerifiedNativeLaunchers -ExpectedLauncher $ExpectedLauncher)) {
    Stop-VerifiedProcess -Process $p
  }
  $left = @(Get-VerifiedNativeLaunchers -ExpectedLauncher $ExpectedLauncher)
  if ($left.Count -gt 0) { throw "原生启动器终止后复活: PID=$($left[0].ProcessId)" }
}

function Stop-VerifiedWorkDaddyLifecycle {
  param(
    [Parameter(Mandatory = $true)][string]$DataDir,
    [Parameter(Mandatory = $true)][int]$Port,
    [Parameter(Mandatory = $true)][string]$ExpectedWatchdogScript,
    [Parameter(Mandatory = $true)][string]$ExpectedDaemonScript,
    [string]$ExpectedNativeLauncher = ''
  )
  $scriptsDir = Split-Path -Parent $ExpectedDaemonScript
  $appDir = Split-Path -Parent $scriptsDir
  if (-not [string]::IsNullOrWhiteSpace($ExpectedNativeLauncher)) {
    [void](Assert-ExpectedNativeLauncherPath -ExpectedLauncher $ExpectedNativeLauncher -AppDir $appDir)
    # 必须先停常驻原生启动器：它在 daemon/watchdog 被杀后会重新拉起 win-launcher.js，
    # 且其自身镜像句柄会锁住安装目录，使整目录 Move-Item 必然失败。
    Stop-VerifiedNativeLauncher -ExpectedLauncher $ExpectedNativeLauncher
  }
  $expectedLauncherScript = Join-Path $scriptsDir 'win-launcher.js'
  # The launcher itself runs from the packaged Node runtime and can keep
  # runtime\node\node.exe locked while it waits for CDP or a retry window.
  # Stop only exact launcher entries under this profile's installation path.
  $launchers = @(Get-VerifiedNodeProcessesForScript -ExpectedScript $expectedLauncherScript)
  foreach ($launcher in $launchers) { Stop-VerifiedProcess -Process $launcher }

  $pidFile = Join-Path $DataDir 'watchdog.pid'
  $pidFileExists = Test-Path -LiteralPath $pidFile
  $watchdogPid = $null
  $staleWatchdogPidFile = $false
  if ($pidFileExists) {
    $pidText = (Get-Content -LiteralPath $pidFile -Raw -ErrorAction Stop).Trim()
    $parsedWatchdogPid = 0
    if ($pidText -notmatch '^[1-9][0-9]*$' -or
        -not [int]::TryParse($pidText, [ref]$parsedWatchdogPid) -or $parsedWatchdogPid -le 0) {
      throw 'watchdog.pid 内容无效'
    }
    $watchdogPid = $parsedWatchdogPid
  }

  # 有 PID 文件时先验证该精确进程。验证通过后只检查它的直接 daemon
  # 子进程，避免无关或其他会话中不可读取命令行的 Node 阻断当前 profile。
  # PID 文件缺失或 stale 时仍扫描完整 Node 列表，证明没有未跟踪实例。
  $watchdog = $null
  $pidFilePid = $watchdogPid
  if ($pidFileExists) {
    $pidCandidate = $null
    $pidProbeError = $null
    try {
      $pidCandidate = Get-StrictProcessRecord -ProcessId $watchdogPid
    } catch {
      # A stale PID can be reused by an unrelated/protected process whose CIM
      # identity is incomplete. Recover only when a separately enumerated,
      # exact watchdog proves the current profile still owns the lifecycle.
      $pidProbeError = $_
    }
    if ($null -ne $pidCandidate) {
      $watchdog = Assert-NodeProcessIdentity -Process $pidCandidate -ExpectedPid $watchdogPid -ExpectedScript $ExpectedWatchdogScript
    } else {
      $replacementWatchdog = Get-UniqueNodeProcessForScript -ExpectedScript $ExpectedWatchdogScript
      if ($null -ne $replacementWatchdog) {
        $currentPidText = (Get-Content -LiteralPath $pidFile -Raw -ErrorAction Stop).Trim()
        if ($currentPidText -cne [string]$pidFilePid) {
          throw 'watchdog.pid 在修复前发生变化'
        }
        [IO.File]::WriteAllText(
          $pidFile,
          [string]$replacementWatchdog.ProcessId,
          (New-Object Text.UTF8Encoding($false)))
        $watchdogPid = [int]$replacementWatchdog.ProcessId
        $watchdog = $replacementWatchdog
      } elseif ($null -ne $pidProbeError) {
        throw $pidProbeError
      }
      if ($null -ne $watchdog) {
        # The PID file was stale/reused; the exact replacement above is now
        # the only lifecycle candidate and has been persisted atomically enough
        # for the subsequent identity re-checks.
      } elseif ($null -eq $pidCandidate) {
        $staleWatchdogPidFile = $true
      }
    }
  } else {
    $watchdog = Get-UniqueNodeProcessForScript -ExpectedScript $ExpectedWatchdogScript
  }

  # Stop the verified watchdog before taking the daemon/listener snapshot. This
  # prevents its restart loop from changing the listener PID mid-validation.
  if ($null -ne $watchdog) { Stop-VerifiedProcess -Process $watchdog }

  $listenerPid = Get-UniqueListeningProcessId -Port $Port
  $daemon = if ($null -ne $watchdog) {
    Get-UniqueNodeProcessForScript -ExpectedScript $ExpectedDaemonScript -ExpectedParentProcessId ([int]$watchdog.ProcessId)
  } else {
    Get-UniqueNodeProcessForScript -ExpectedScript $ExpectedDaemonScript
  }
  if ($null -ne $listenerPid) {
    $listener = Get-StrictProcessRecord -ProcessId $listenerPid
    if ($null -eq $listener) { throw "端口 $Port 的监听 PID 在验证期间消失" }
    [void](Assert-NodeProcessIdentity -Process $listener -ExpectedPid $listenerPid -ExpectedScript $ExpectedDaemonScript)
    if ($null -eq $daemon -or [int]$daemon.ProcessId -ne $listenerPid) {
      throw "端口 $Port 的监听 PID 与枚举到的精确 daemon 进程不一致"
    }
  }

  # 所有候选先完成身份验证；外来监听进程不会导致任何 WorkDaddy 进程被提前终止。
  if ($null -ne $daemon) {
    $currentListenerPid = Get-UniqueListeningProcessId -Port $Port
    # watchdog 退出后 daemon 可能自行退出并先释放端口；只有被其他 PID
    # 接管才是身份变化。Stop-VerifiedProcess 会再次校验仍存活的 daemon。
    if ($null -ne $currentListenerPid -and $currentListenerPid -ne $listenerPid) {
      throw "端口 $Port 的监听 PID 在终止前发生变化"
    }
    Stop-VerifiedProcess -Process $daemon
  }
  if ($null -ne (Get-UniqueListeningProcessId -Port $Port)) {
    throw "端口 $Port 未释放"
  }
  if ($staleWatchdogPidFile -and (Test-Path -LiteralPath $pidFile)) {
    $currentPidText = (Get-Content -LiteralPath $pidFile -Raw -ErrorAction Stop).Trim()
    if ($currentPidText -cne [string]$watchdogPid) {
      throw 'watchdog.pid 在清理前发生变化'
    }
    if ($null -ne (Get-StrictProcessRecord -ProcessId $watchdogPid) -or
        $null -ne (Get-UniqueNodeProcessForScript -ExpectedScript $ExpectedWatchdogScript)) {
      throw 'watchdog.pid 在清理前不再能证明为 stale 状态'
    }
    Remove-Item -LiteralPath $pidFile -Force -ErrorAction Stop
  }
  [void](Wait-VerifiedFileUnlocked -Path (Join-Path $scriptsDir 'runtime\node\node.exe'))
  if (-not [string]::IsNullOrWhiteSpace($ExpectedNativeLauncher)) {
    [void](Wait-VerifiedFileUnlocked -Path $ExpectedNativeLauncher)
    # 等待并检查原生启动器是否被托盘或快捷方式重新拉起，避免进入 backup 后再锁住目录。
    Stop-VerifiedNativeLauncher -ExpectedLauncher $ExpectedNativeLauncher
    [void](Wait-VerifiedFileUnlocked -Path $ExpectedNativeLauncher)
  }
  if ($null -ne (Get-UniqueNodeProcessForScript -ExpectedScript $ExpectedWatchdogScript) -or
      $null -ne (Get-UniqueNodeProcessForScript -ExpectedScript $ExpectedDaemonScript)) {
    throw 'stop 阶段结束后 watchdog/daemon 再次启动，拒绝进入 backup'
  }
  if ($null -ne (Get-UniqueListeningProcessId -Port $Port)) {
    throw "stop 阶段结束后端口 $Port 被重新监听，拒绝进入 backup"
  }
}

function Assert-DaemonStatusIdentity {
  param(
    [Parameter(Mandatory = $true)]$Status,
    [Parameter(Mandatory = $true)][int]$Port,
    [Parameter(Mandatory = $true)][string]$ExpectedProfile,
    [Parameter(Mandatory = $true)][ValidateScript({ -not [string]::IsNullOrWhiteSpace($_) })][string]$ExpectedVersion,
    [Parameter(Mandatory = $true)][string]$ExpectedDaemonScript,
    [string]$ExpectedBuildId = '',
    [bool]$TokenAvailable = $true,
    [string]$TokenFile = '.api-token'
  )
  $statusPid = 0
  if ($null -eq $Status -or
      (($Status.pid -isnot [int]) -and ($Status.pid -isnot [long])) -or
      [int64]$Status.pid -le 0 -or [int64]$Status.pid -gt [int]::MaxValue) {
    if (-not $TokenAvailable) {
      throw "未读到 .api-token，无法验证 daemon 身份（$TokenFile）"
    }
    throw 'daemon 状态身份字段无效'
  }
  if ((@('standard', 'elevated') -notcontains [string]$Status.privilege) -or
      [string]$Status.profile.id -cne $ExpectedProfile) {
    throw 'daemon 状态身份字段无效'
  }
  $statusPid = [int]$Status.pid
  if ([string]$Status.version -cne $ExpectedVersion) {
    throw 'daemon version 不匹配'
  }
  if (-not [string]::IsNullOrWhiteSpace($ExpectedBuildId) -and [string]$Status.buildId -cne $ExpectedBuildId) {
    throw 'daemon buildId 不匹配'
  }
  $listenerPid = Get-UniqueListeningProcessId -Port $Port
  if ($null -eq $listenerPid -or $listenerPid -ne $statusPid) {
    throw 'daemon 状态 PID 与监听 PID 不一致'
  }
  $daemon = Get-StrictProcessRecord -ProcessId $listenerPid
  if ($null -eq $daemon) { throw 'daemon 监听进程在身份验证期间消失' }
  return Assert-NodeProcessIdentity -Process $daemon -ExpectedPid $listenerPid -ExpectedScript $ExpectedDaemonScript
}

function Test-ExclusiveFile {
  param([Parameter(Mandatory = $true)][string]$Path)
  if (-not (Test-Path -LiteralPath $Path)) { return $true }
  $stream = $null
  try {
    $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
    return $true
  } catch {
    return $false
  } finally {
    if ($stream) { $stream.Dispose() }
  }
}

function Wait-VerifiedFileUnlocked {
  param([Parameter(Mandatory = $true)][string]$Path)
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $true }
  for ($attempt = 0; $attempt -lt 30; $attempt++) {
    if (Test-ExclusiveFile -Path $Path) { return $true }
    Start-Sleep -Milliseconds 200
  }
  throw "文件锁未释放: $Path"
}

function Release-VerifiedLauncherLock {
  param([Parameter(Mandatory = $true)][string]$LauncherPath)
  if (Test-ExclusiveFile -Path $LauncherPath) { return $true }
  $matches = @()
  $systemCmd = Join-Path ([Environment]::SystemDirectory) 'cmd.exe'
  $rows = @(Get-CimInstance Win32_Process -Filter "Name = 'cmd.exe'" -ErrorAction Stop)
  foreach ($row in $rows) {
    if ([string]::IsNullOrWhiteSpace([string]$row.CommandLine)) {
      throw '存在无法验证命令行的 cmd.exe，拒绝释放 launcher 锁'
    }
    if (Test-ExactCmdLauncherCommandLine -CommandLine ([string]$row.CommandLine) -ExpectedLauncher $LauncherPath -ExpectedCmd $systemCmd) {
      $record = Get-StrictProcessRecord -ProcessId ([int]$row.ProcessId)
      if ($null -eq $record) { throw 'launcher cmd.exe 在身份验证期间消失' }
      $matches += ,(Assert-CmdLauncherIdentity -Process $record -ExpectedLauncher $LauncherPath)
    }
  }
  if ($matches.Count -eq 0) { throw '无法验证 launcher.cmd 文件锁的持有进程' }
  # Multiple clicks can leave several identical launcher.cmd instances alive
  # while an earlier hidden launch is waiting. Every member has already passed
  # exact command-line and current-owner checks, so release each verified lock.
  foreach ($match in $matches) {
    Stop-VerifiedProcess -Process $match
  }
  for ($attempt = 0; $attempt -lt 20; $attempt++) {
    if (Test-ExclusiveFile -Path $LauncherPath) { return $true }
    Start-Sleep -Milliseconds 200
  }
  throw "launcher.cmd 文件锁未释放: $LauncherPath"
}

function Test-OfficialStubHelperCommandLine {
  param([AllowNull()][string]$CommandLine)
  $text = [string]$CommandLine
  # 5.14.2 官方自更新会保留 --wb-activation-tray-host 托盘宿主与 wb-stub-heal-*.cjs
  # 自愈进程；它们不是用户主窗口，也不该触发「多个安装目录」误判或被当作待停主进程。
  return ($text -match '--wb-activation-tray-host' -or
    $text -match 'wb-stub-heal-[^"''\s]*\.cjs\b')
}

function Get-WorkBuddyProcessNamesForProfile {
  param([Parameter(Mandatory = $true)][string]$Profile)
  $nameMap = @{
    'workbuddy-cn' = @('WorkBuddy.exe', 'WorkBuddy-app.exe')
    'workbuddy-ai' = @('WorkBuddyAI.exe', 'WorkBuddyAI-app.exe', 'WorkBuddy-app.exe')
    'codebuddy-cn' = @('WorkBuddy Code CN.exe', 'CodeBuddy CN.exe', 'CodeBuddy.exe')
    'codebuddy-intl' = @('WorkBuddy Code.exe', 'CodeBuddy.exe')
  }
  if (-not $nameMap.ContainsKey($Profile)) { throw "不支持的 profile: $Profile" }
  return @($nameMap[$Profile])
}

function Get-WorkBuddyExclusiveBinaryNames {
  return @{
    'workbuddy-cn' = @('WorkBuddy.exe')
    'workbuddy-ai' = @('WorkBuddyAI.exe', 'WorkBuddyAI-app.exe')
    'codebuddy-cn' = @('WorkBuddy Code CN.exe', 'CodeBuddy CN.exe')
    'codebuddy-intl' = @('WorkBuddy Code.exe')
  }
}

function Get-WorkDaddyInstallRoot {
  param([Parameter(Mandatory = $true)][string]$BinaryPath)
  $full = [IO.Path]::GetFullPath($BinaryPath)
  $dir = [IO.Path]::GetDirectoryName($full)
  if ([string]::IsNullOrEmpty($dir)) { return $full }
  $dir = $dir.TrimEnd('\', '/')
  $parent = [IO.Path]::GetDirectoryName($dir)
  if ($parent) {
    $parentTrim = $parent.TrimEnd('\', '/')
    if ([IO.Path]::GetFileName($parentTrim) -ieq 'versions') {
      $root = [IO.Path]::GetDirectoryName($parentTrim)
      if ($root) { return $root.TrimEnd('\', '/') }
    }
  }
  return $dir
}

function Test-WorkBuddyProcessOwnedByInstall {
  param(
    [Parameter(Mandatory = $true)]$Process,
    [string]$AppDir = '',
    [string]$Profile = ''
  )
  $exeRaw = [string]$Process.ExecutablePath
  if ([string]::IsNullOrWhiteSpace($exeRaw) -or -not [IO.Path]::IsPathRooted($exeRaw)) { return $false }
  $exe = [IO.Path]::GetFullPath($exeRaw).TrimEnd('\', '/')
  if (-not [string]::IsNullOrWhiteSpace($AppDir)) {
    $appRoot = [IO.Path]::GetFullPath($AppDir).TrimEnd('\', '/')
    if ([StringComparer]::OrdinalIgnoreCase.Equals($exe, $appRoot) -or
        $exe.StartsWith($appRoot + '\', [StringComparison]::OrdinalIgnoreCase)) {
      return $true
    }
  }
  $installRoot = Get-WorkDaddyInstallRoot -BinaryPath $exe
  $exclusive = Get-WorkBuddyExclusiveBinaryNames
  $owners = 0
  $belongs = $false
  foreach ($profileKey in @($exclusive.Keys)) {
    $present = $false
    foreach ($binaryName in @($exclusive[$profileKey])) {
      $candidate = Join-Path $installRoot $binaryName
      if (Test-Path -LiteralPath $candidate -PathType Leaf) { $present = $true; break }
    }
    if ($present) {
      $owners++
      if ($profileKey -ieq $Profile) { $belongs = $true }
    }
  }
  if ($owners -gt 0) { return $belongs }
  if ([string]::IsNullOrWhiteSpace($Profile)) { return $false }
  # 安装根没有独占文件证据时只信任本产品独占的可执行文件名，共用实体名 WorkBuddy-app.exe 不误杀。
  $exeName = [IO.Path]::GetFileName($exe)
  if ($exclusive.ContainsKey($Profile)) {
    foreach ($ownName in @($exclusive[$Profile])) {
      if ([StringComparer]::OrdinalIgnoreCase.Equals($exeName, $ownName)) { return $true }
    }
  }
  return $false
}

function Get-VerifiedWorkBuddyProcessRecords {
  param(
    [Parameter(Mandatory = $true)][string]$ProcessName,
    [string]$AppDir = '',
    [string]$Profile = ''
  )
  if ($ProcessName -notmatch '^(?i:WorkBuddy Code CN|WorkBuddy Code|WorkBuddyAI-app|WorkBuddyAI|WorkBuddy-app|WorkBuddy|CodeBuddy CN|CodeBuddy)\.exe$') {
    throw "不允许的 WorkBuddy profile 进程名: $ProcessName"
  }
  $rows = @(Get-CimInstance Win32_Process -Filter ("Name = '{0}'" -f $ProcessName) -ErrorAction Stop)
  $records = @()
  foreach ($row in $rows) {
    $record = Get-StrictProcessRecord -ProcessId ([int]$row.ProcessId)
    if ($null -eq $record) { throw "WorkBuddy PID=$($row.ProcessId) 在身份验证期间消失" }
    if ([string]$record.Name -ine $ProcessName) { throw "WorkBuddy PID=$($record.ProcessId) 镜像名不匹配" }
    Assert-SameProcessOwner -Process $record
    if (Test-OfficialStubHelperCommandLine -CommandLine ([string]$record.CommandLine)) { continue }
    if (-not [string]::IsNullOrWhiteSpace($AppDir) -or -not [string]::IsNullOrWhiteSpace($Profile)) {
      if (-not (Test-WorkBuddyProcessOwnedByInstall -Process $record -AppDir $AppDir -Profile $Profile)) { continue }
    }
    $records += ,$record
  }
  return $records
}

function Stop-VerifiedWorkBuddyProcesses {
  param(
    [Parameter(Mandatory = $true)][string]$ProcessName,
    [string]$AppDir = '',
    [string]$Profile = ''
  )
  if ($ProcessName -notmatch '^(?i:WorkBuddy Code CN|WorkBuddy Code|WorkBuddyAI-app|WorkBuddyAI|WorkBuddy-app|WorkBuddy|CodeBuddy CN|CodeBuddy)\.exe$') {
    throw "不允许的 WorkBuddy profile 进程名: $ProcessName"
  }
  $records = @(Get-VerifiedWorkBuddyProcessRecords -ProcessName $ProcessName -AppDir $AppDir -Profile $Profile)
  if ($records.Count -eq 0) { return 0 }
  $paths = @($records | ForEach-Object { (Resolve-StrictWindowsPath -Path ([string]$_.ExecutablePath)).ToLowerInvariant() } | Sort-Object -Unique)
  if ($paths.Count -ne 1) {
    throw "检测到当前 profile 的多个 WorkBuddy 安装正在运行，拒绝自动停止"
  }
  foreach ($record in $records) {
    Stop-VerifiedProcess -Process $record
  }
  return $records.Count
}

function Stop-VerifiedWorkBuddyForUpdate {
  param(
    [Parameter(Mandatory = $true)][string]$AppDir,
    [Parameter(Mandatory = $true)][string]$Profile,
    [int]$GraceSeconds = 8
  )
  $processNames = @(Get-WorkBuddyProcessNamesForProfile -Profile $Profile)
  $records = @()
  foreach ($processName in $processNames) {
    $records += @(Get-VerifiedWorkBuddyProcessRecords -ProcessName $processName -AppDir $AppDir -Profile $Profile)
  }
  if ($records.Count -eq 0) { return 0 }
  $paths = @($records | ForEach-Object { (Resolve-StrictWindowsPath -Path ([string]$_.ExecutablePath)).ToLowerInvariant() } | Sort-Object -Unique)
  if ($paths.Count -ne 1) {
    throw "检测到当前 profile 的多个 WorkBuddy 安装正在运行，拒绝自动停止"
  }
  # 先对归属当前产品与安装根的宿主窗口发送关闭请求，关闭到托盘不算退出，仍以进程存活为准。
  foreach ($record in $records) {
    try {
      $hostProcess = Get-Process -Id ([int]$record.ProcessId) -ErrorAction Stop
      [void]$hostProcess.CloseMainWindow()
    } catch {}
  }
  $graceDeadline = (Get-Date).AddSeconds([Math]::Max(0, $GraceSeconds))
  while ($true) {
    $alive = @($records | Where-Object { $null -ne (Get-Process -Id ([int]$_.ProcessId) -ErrorAction SilentlyContinue) })
    if ($alive.Count -eq 0) { return $records.Count }
    if ((Get-Date) -ge $graceDeadline) { break }
    Start-Sleep -Milliseconds 250
  }
  $stopped = 0
  foreach ($processName in $processNames) {
    $stopped += [int](Stop-VerifiedWorkBuddyProcesses -ProcessName $processName -AppDir $AppDir -Profile $Profile)
  }
  return $stopped
}
