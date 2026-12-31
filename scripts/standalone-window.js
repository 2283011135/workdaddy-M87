'use strict';

// 独立应用窗口：用系统自带的 Chromium 内核浏览器以应用窗口模式打开独立面板 默认窗口大小显示并置顶悬浮。
// 不依赖调试端口 不改官方客户端 窗口加载的仍是守护进程提供的同一份面板页面。

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const WINDOW_PROFILE_DIR_NAME = 'wdd-panel-window';
const WINDOW_WIDTH = 760;
const WINDOW_HEIGHT = 700;
const NATIVE_SHELL_NAME = 'workdaddy-shell';

function browserCandidates(env = process.env, platform = process.platform) {
  const list = [];
  if (env['ProgramFiles(x86)']) list.push(path.join(env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  if (env['ProgramFiles']) list.push(path.join(env['ProgramFiles'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  if (env['ProgramFiles']) list.push(path.join(env['ProgramFiles'], 'Google', 'Chrome', 'Application', 'chrome.exe'));
  if (env['ProgramFiles(x86)']) list.push(path.join(env['ProgramFiles(x86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'));
  if (env.LOCALAPPDATA) list.push(path.join(env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  if (env.LOCALAPPDATA) list.push(path.join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  // macOS 与 Linux 同样优先用 Chromium 应用窗口 找不到时退回系统默认浏览器。
  if (platform === 'darwin') {
    list.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Vivaldi.app/Contents/MacOS/Vivaldi'
    );
  } else if (platform === 'linux') {
    list.push(
      '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium', '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable',
      '/usr/bin/brave-browser', '/usr/bin/vivaldi-stable',
      '/snap/bin/chromium'
    );
  }
  return list;
}

function findBrowserExecutable(candidates) {
  const list = Array.isArray(candidates) ? candidates : browserCandidates();
  for (const file of list) {
    try {
      if (file && fs.existsSync(file)) return file;
    } catch (_) {}
  }
  return '';
}

function resolveIconPath(options = {}) {
  const candidates = [];
  // 自定义图标存在数据目录，整包更新覆盖不到它，窗口/任务栏图标优先用它
  const dataDir = String(options.dataDir || '');
  const iconBase = path.basename(String(options.iconPath || 'WorkDaddy.ico'));
  if (dataDir && iconBase) {
    const custom = path.join(dataDir, 'avatar-icon', iconBase);
    try {
      const buffer = fs.readFileSync(custom);
      if (require('./avatar-icon.js').isValidIco(buffer)) candidates.push(custom);
    } catch (_) {}
  }
  if (options.iconPath) candidates.push(String(options.iconPath));
  candidates.push(path.join(__dirname, 'WorkDaddy.ico'));
  for (const file of candidates) {
    try {
      if (file && fs.existsSync(file)) return file;
    } catch (_) {}
  }
  return '';
}

// 面板票据：/panel 内嵌 API token，只接受启动器带过来的票据；票据文件名由 daemon 写入数据目录。
function readPanelTicket(dataDir) {
  const baseDir = String(dataDir || '');
  if (!baseDir) return '';
  try {
    return String(fs.readFileSync(path.join(baseDir, '.panel-ticket'), 'utf8')).trim();
  } catch (_) {
    return '';
  }
}

function standaloneWindowUrl(port, ticket) {
  const base = `http://127.0.0.1:${port}/panel?window=1`;
  const value = String(ticket || '').trim();
  return value ? `${base}&ticket=${encodeURIComponent(value)}` : base;
}

function standaloneWindowWmClass(profileId) {
  const id = String(profileId || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
  return id ? `workdaddy-${id}` : 'workdaddy';
}

function buildBrowserArgs(options = {}) {
  const port = Number(options.port || 0);
  const profileDir = String(options.profileDir || '');
  const args = [
    `--app=${standaloneWindowUrl(port, options.ticket)}`,
    `--user-data-dir=${profileDir}`,
    `--window-size=${WINDOW_WIDTH},${WINDOW_HEIGHT}`,
    '--no-first-run',
    '--disable-extensions',
    '--disable-features=msEdgeSidebarV2',
  ];
  // Linux 应用窗口用独立 WM_CLASS 与桌面菜单项匹配 使任务栏显示产品图标而不是浏览器图标。
  if ((options.platform || process.platform) === 'linux') {
    args.push('--class=' + standaloneWindowWmClass(options.profileId));
  }
  return args;
}

// 窗口整理脚本：等待应用窗口出现后保持默认大小 置顶 并把窗口图标换成 WorkDaddy 自己的图标；
// 脚本保持运行直到窗口关闭，避免图标句柄被回收后任务栏又变回浏览器图标。
function topmostScriptSource(iconPath, port) {
  const iconLiteral = String(iconPath || '').replace(/'/g, "''");
  // 按本次启动的完整应用地址匹配窗口 避免多个产品/测试实例共用配置目录时改错窗口
  const urlMarker = Number(port) > 0
    ? `--app=http://127.0.0.1:${Number(port)}/panel?window=1`
    : WINDOW_PROFILE_DIR_NAME;
  return [
    "$ErrorActionPreference='SilentlyContinue'",
    'Add-Type -AssemblyName System.Drawing',
    'Add-Type @"',
    'using System; using System.Runtime.InteropServices;',
    'public class WddFloatWin { [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags); [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow); [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam); [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd); [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd); }',
    '"@',
    "$iconPath = '" + iconLiteral + "'",
    '$iconHandle = [IntPtr]::Zero',
    'if ($iconPath -and (Test-Path $iconPath)) { try { $script:iconObj = New-Object System.Drawing.Icon -ArgumentList $iconPath; $iconHandle = $script:iconObj.Handle } catch {} }',
    '$deadline = (Get-Date).AddSeconds(15)',
    '$win = [IntPtr]::Zero',
    '$hits = 0',
    'while ($true) {',
    '  if ($win -ne [IntPtr]::Zero -and -not [WddFloatWin]::IsWindow($win)) { break }',
    '  if ($win -eq [IntPtr]::Zero) {',
    "    $list = Get-CimInstance Win32_Process -Filter \"Name='msedge.exe' OR Name='chrome.exe'\" | Where-Object { $_.CommandLine -like '*" + urlMarker + "*' }",
    '    $best = $null',
    '    $bestTime = $null',
    '    foreach ($p in $list) {',
    '      $gp = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue',
    '      if ($gp -and $gp.MainWindowHandle -ne 0) {',
    '        $ct = $p.CreationDate',
    '        if ($null -eq $best -or $ct -gt $bestTime) { $best = $gp; $bestTime = $ct }',
    '      }',
    '    }',
    '    if ($best) { $win = $best.MainWindowHandle }',
    '    if ($win -eq [IntPtr]::Zero) {',
    '      if ((Get-Date) -gt $deadline) { break }',
    '      Start-Sleep -Milliseconds 400',
    '      continue',
    '    }',
    '  }',
    '  if ($hits -lt 8 -and [WddFloatWin]::IsIconic($win)) { [WddFloatWin]::ShowWindow($win, 9) | Out-Null }',
    '  if ($hits -lt 8 -and $iconHandle -ne [IntPtr]::Zero) {',
    '    [WddFloatWin]::SendMessage($win, 0x0080, [IntPtr]1, $iconHandle) | Out-Null',
    '    [WddFloatWin]::SendMessage($win, 0x0080, [IntPtr]0, $iconHandle) | Out-Null',
    '  }',
    '  [WddFloatWin]::SetWindowPos($win, [IntPtr](-1), 0, 0, 0, 0, 3) | Out-Null',
    '  $hits++',
    '  Start-Sleep -Milliseconds 1200',
    '}',
  ].join('\n');
}

function encodePowerShellCommand(script) {
  return Buffer.from(String(script || ''), 'utf16le').toString('base64');
}

// 原生窗口壳：macOS（Cocoa + WKWebView）与 Linux（GTK3 + WebKit2GTK）随包构建的独立应用窗口壳，
// 提供与 Windows 启动器一致的双窗口悬浮机器人与面板避让；缺失或无法启动时回退浏览器应用窗口。
function nativeShellCandidates(options = {}) {
  const list = [];
  if (options.nativeShellPath) list.push(String(options.nativeShellPath));
  list.push(path.join(__dirname, NATIVE_SHELL_NAME));
  list.push(path.join(__dirname, 'native-shell', NATIVE_SHELL_NAME));
  return list;
}

function findNativeShell(options = {}) {
  if (options.nativeShell === false) return '';
  const platform = options.platform || process.platform;
  if (platform === 'win32') return '';
  for (const file of nativeShellCandidates(options)) {
    try {
      if (!file || !fs.existsSync(file)) continue;
      fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch (_) {}
  }
  return '';
}

function buildNativeShellArgs(options = {}) {
  const args = [
    '--profile', String(options.profileId || 'workbuddy-cn'),
    '--data-dir', String(options.dataDir || ''),
    '--port', String(Number(options.port) || 0),
  ];
  if (options.iconPath) args.push('--icon', String(options.iconPath));
  return args;
}

// macOS 原生挂件：应用包内 WorkDaddyHUD.app 贴 WorkBuddy 窗口右上角滑出，无需独立浏览器窗口。
function resolveHudExecutable(options = {}) {
  const list = [];
  if (options.hudPath) list.push(String(options.hudPath));
  if (process.env.WORKDADDY_HUD_BIN) list.push(process.env.WORKDADDY_HUD_BIN);
  list.push(path.join(__dirname, '..', 'WorkDaddyHUD.app', 'Contents', 'MacOS', 'WorkDaddyHUD'));
  for (const file of list) {
    try {
      if (file && fs.existsSync(file)) return file;
    } catch (_) {}
  }
  return '';
}

function openStandaloneWindow(options = {}) {
  const port = Number(options.port || 0);
  if (!port) return { ok: false, error: '缺少本地端口' };
  const baseDir = String(options.dataDir || '');
  if (!baseDir) return { ok: false, error: '缺少数据目录' };
  const profileDir = path.join(baseDir, WINDOW_PROFILE_DIR_NAME);
  const exe = findBrowserExecutable(options.browserCandidates);
  const iconPath = resolveIconPath(options);
  const ticket = readPanelTicket(baseDir);
  const url = standaloneWindowUrl(port, ticket);
  // macOS 优先使用原生挂件浮窗，找不到 HUD 可执行文件时回退浏览器应用窗口。
  if ((options.platform || process.platform) === 'darwin') {
    const hud = resolveHudExecutable(options);
    if (hud) {
      try {
        const child = spawn(hud, ['--url', url, '--profile', String(options.profileId || ''), '--data-dir', baseDir], { detached: true, stdio: 'ignore' });
        child.unref();
        return { ok: true, hud: true, executable: hud, url };
      } catch (_) {}
    }
  }
  const nativeShell = findNativeShell(options);
  if (nativeShell) {
    const args = buildNativeShellArgs({ profileId: options.profileId, dataDir: baseDir, port, iconPath });
    if (options.dryRun) return { ok: true, native: true, executable: nativeShell, args, url };
    try {
      // 启动器脚本很快退出：原生壳以独立进程存活到用户关闭窗口，失败时回退浏览器应用窗口。
      const child = spawn(nativeShell, args, { detached: true, stdio: 'ignore' });
      let fallbacked = false;
      const fallbackToBrowser = () => {
        if (fallbacked) return null;
        fallbacked = true;
        // 原生壳损坏、架构不匹配、缺少系统库或启动参数失败时自动回退浏览器应用窗口
        try {
          return launchBrowserStandaloneWindow({ port, baseDir, profileDir, profileId: options.profileId, url, iconPath, exe, browserCandidates: options.browserCandidates });
        } catch (_) {
          return null;
        }
      };
      child.on('error', () => { fallbackToBrowser(); });
      child.on('exit', (code) => {
        // 正常关闭退出码为 0；spawn 成功后非零退出同样视为启动失败 只回退一次
        if (typeof code === 'number' && code !== 0) fallbackToBrowser();
      });
      child.unref();
      if (!child.pid) {
        const fallbackResult = fallbackToBrowser();
        if (fallbackResult) return fallbackResult;
      }
      return { ok: true, native: true, executable: nativeShell, url };
    } catch (_) {}
  }
  return launchBrowserStandaloneWindow({ port, baseDir, profileDir, profileId: options.profileId, url, iconPath, exe, browserCandidates: options.browserCandidates });
}

function launchBrowserStandaloneWindow(options = {}) {
  const { port, baseDir, profileDir, url, iconPath } = options;
  const exe = options.exe !== undefined ? options.exe : findBrowserExecutable(options.browserCandidates);
  const ticket = options.ticket !== undefined ? options.ticket : readPanelTicket(baseDir);
  if (!exe) {
    // 没有 Chromium 内核浏览器时退回系统默认浏览器打开独立面板
    try {
      if (process.platform === 'win32') {
        spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      } else if (process.platform === 'darwin') {
        spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
      } else {
        spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
      }
      return { ok: true, fallback: true };
    } catch (e) {
      return { ok: false, error: (e && e.message) || '打开窗口失败' };
    }
  }
  try {
    fs.mkdirSync(profileDir, { recursive: true });
  } catch (_) {}
  try {
    const child = spawn(exe, buildBrowserArgs({ port, profileDir, profileId: options.profileId, ticket }), { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
  } catch (e) {
    return { ok: false, error: (e && e.message) || '启动浏览器窗口失败' };
  }
  if (process.platform === 'win32') {
    try {
      const encoded = encodePowerShellCommand(topmostScriptSource(iconPath, port));
      // 不能用 detached：Windows 上分离会话里 PowerShell 会直接退出，导致置顶与图标脚本不生效
      const helper = spawn('powershell', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], { stdio: 'ignore', windowsHide: true });
      helper.on('error', () => {});
    } catch (_) {}
  }
  return { ok: true, executable: exe, url, iconPath };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const readArg = (name) => {
    const index = args.indexOf(name);
    return index >= 0 && args[index + 1] ? args[index + 1] : '';
  };
  const result = openStandaloneWindow({
    port: Number(readArg('--port') || 0),
    dataDir: readArg('--data-dir'),
    iconPath: readArg('--icon') || undefined,
    profileId: readArg('--profile') || undefined,
  });
  if (!result.ok) {
    console.error(result.error || '打开独立应用窗口失败');
    process.exit(1);
  }
}

module.exports = {
  WINDOW_PROFILE_DIR_NAME,
  WINDOW_WIDTH,
  WINDOW_HEIGHT,
  browserCandidates,
  findBrowserExecutable,
  resolveIconPath,
  resolveHudExecutable,
  readPanelTicket,
  standaloneWindowUrl,
  standaloneWindowWmClass,
  buildBrowserArgs,
  topmostScriptSource,
  encodePowerShellCommand,
  NATIVE_SHELL_NAME,
  nativeShellCandidates,
  findNativeShell,
  buildNativeShellArgs,
  openStandaloneWindow,
  launchBrowserStandaloneWindow,
};
