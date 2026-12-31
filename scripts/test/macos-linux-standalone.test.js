'use strict';

// macOS 与 Linux 独立应用窗口：启动入口 窗口身份 图标与分发校验。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

test('macOS 与 Linux 同样以独立应用窗口启动 不再依赖调试端口或页面注入', () => {
  const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');
  const win = require('../standalone-window.js');
  // Linux 应用窗口用按产品区分的 WM_CLASS 与桌面菜单项匹配 任务栏显示产品图标
  assert.equal(win.standaloneWindowWmClass('workbuddy-cn'), 'workdaddy-workbuddy-cn');
  assert.equal(win.standaloneWindowWmClass('codebuddy-intl'), 'workdaddy-codebuddy-intl');
  assert.equal(win.standaloneWindowWmClass(''), 'workdaddy');
  assert.equal(win.standaloneWindowWmClass('../../Bad Name'), 'workdaddy-badname');
  const linuxArgs = win.buildBrowserArgs({ port: 47832, profileDir: '/tmp/wdd', platform: 'linux', profileId: 'workbuddy-ai' });
  assert.ok(linuxArgs.includes('--app=http://127.0.0.1:47832/panel?window=1'));
  assert.ok(linuxArgs.includes('--class=workdaddy-workbuddy-ai'), 'Linux 应用窗口需带产品 WM_CLASS');
  const winArgs = win.buildBrowserArgs({ port: 47832, profileDir: 'C:\\tmp\\wdd', platform: 'win32', profileId: 'workbuddy-ai' });
  assert.ok(!winArgs.some((item) => item.startsWith('--class=')), 'Windows 不需要 --class');
  // macOS 与 Linux 都能发现常见的 Chromium 内核浏览器 以应用窗口模式打开面板
  const macCandidates = win.browserCandidates({}, 'darwin');
  for (const marker of ['Google Chrome', 'Microsoft Edge', 'Chromium', 'Brave Browser']) {
    assert.ok(macCandidates.some((item) => item.includes(marker)), `macOS 候选缺少 ${marker}`);
  }
  const linuxCandidates = win.browserCandidates({}, 'linux');
  for (const marker of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/microsoft-edge', '/snap/bin/chromium']) {
    assert.ok(linuxCandidates.some((item) => item.includes(marker)), `Linux 候选缺少 ${marker}`);
  }
  // 三端启动入口统一走 standalone-window.js 并传 profile 供 Linux 匹配窗口身份
  const entrypoints = [
    'macos-app-shell/launcher',
    'relaunch.sh',
    'relaunch-linux.sh',
    'install.sh',
    'install-linux.sh',
  ];
  for (const name of entrypoints) {
    const src = read(name);
    assert.match(src, /standalone-window\.js" --port "\$UI_PORT" --data-dir "\$DATA_DIR" --profile "\$PROFILE"/, `${name} 未以独立窗口方式启动面板`);
    assert.ok(!src.includes('--remote-debugging-port'), `${name} 不应再以调试端口重启宿主`);
  }
  // macOS / Linux 启动脚本不再分配或落盘 CDP 端口
  for (const name of ['relaunch.sh', 'relaunch-linux.sh', 'macos-app-shell/launcher']) {
    const src = read(name);
    assert.ok(!src.includes('resolve_cdp_port') && !src.includes('probe_cdp_port') && !src.includes('cdp-port.json'), `${name} 仍残留 CDP 端口探测`);
  }
  // Linux 桌面入口与发行包按产品声明窗口 WM_CLASS 并携带窗口图标
  const deb = read('build-linux-deb.sh');
  assert.ok(deb.includes('StartupWMClass=workdaddy-$profile'), 'Linux 桌面入口缺少窗口 WM_CLASS 声明');
  assert.ok(deb.includes('standalone-window.js') && deb.includes('scripts/WorkDaddy.ico'), 'Linux 发行包未校验独立窗口模块或窗口图标');
  assert.ok(deb.includes('cp release/WorkDaddy.ico "$COMMON_SCRIPTS/WorkDaddy.ico"') && deb.includes('cp scripts/WorkDaddy-1.2.23.ico "$COMMON_SCRIPTS/WorkDaddy.ico"'), 'Linux 发行包需复制窗口图标');
  assert.ok(!deb.includes('Local CDP integration'), 'Debian 包描述不应再写 CDP 集成');
  const mac = read('build-mac-dmg.sh');
  assert.ok(mac.includes('cp release/WorkDaddy.ico "$APP/Contents/Resources/scripts/WorkDaddy.ico"') && mac.includes('cp scripts/WorkDaddy-1.2.23.ico "$APP/Contents/Resources/scripts/WorkDaddy.ico"'), 'macOS 应用包需复制窗口图标');
  const desktop = read('install-desktop-linux.sh');
  assert.ok(desktop.includes('StartupWMClass=$wm') && desktop.includes('workdaddy-workbuddy-cn'), 'Linux 桌面快捷方式需声明窗口 WM_CLASS');
  const workflow = fs.readFileSync(path.join(ROOT, '..', '.github', 'workflows', 'release-windows.yml'), 'utf8');
  assert.ok(workflow.includes('缺少 standalone-window.js') && workflow.includes('缺少窗口图标'), 'macOS 发布校验需覆盖独立窗口模块与图标');
});

test('macOS 与 Linux 独立应用优先启动原生窗口壳 缺失或失败时回退浏览器应用窗口', () => {
  const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');
  const win = require('../standalone-window.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wdd-native-shell-'));
  try {
    const fakeShell = path.join(tmp, 'workdaddy-shell');
    fs.writeFileSync(fakeShell, '#!/bin/sh\nexit 0\n');
    try { fs.chmodSync(fakeShell, 0o755); } catch (_) {}
    // 仅 macOS 与 Linux 使用原生壳，Windows 继续由 windows-native 启动器负责
    assert.equal(win.findNativeShell({ platform: 'win32', nativeShellPath: fakeShell }), '');
    assert.equal(win.findNativeShell({ platform: 'darwin', nativeShellPath: fakeShell }), fakeShell);
    assert.equal(win.findNativeShell({ platform: 'linux', nativeShellPath: fakeShell }), fakeShell);
    assert.equal(win.findNativeShell({ platform: 'darwin', nativeShellPath: path.join(tmp, 'missing') }), '', '原生壳缺失时回退 Chromium 应用窗口');
    const args = win.buildNativeShellArgs({ profileId: 'codebuddy-cn', dataDir: '/tmp/wdd-data', port: 47834, iconPath: '/tmp/WorkDaddy.ico' });
    assert.deepEqual(args, ['--profile', 'codebuddy-cn', '--data-dir', '/tmp/wdd-data', '--port', '47834', '--icon', '/tmp/WorkDaddy.ico']);
    const dry = win.openStandaloneWindow({ port: 47832, dataDir: tmp, profileId: 'workbuddy-ai', platform: 'darwin', nativeShellPath: fakeShell, dryRun: true, iconPath: '' });
    assert.equal(dry.ok, true);
    assert.equal(dry.native, true);
    assert.equal(dry.executable, fakeShell);
    assert.ok(dry.args.includes('--profile') && dry.args.includes('workbuddy-ai'));
    assert.ok(dry.url.includes('http://127.0.0.1:47832/panel?window=1'));
    // 原生壳源码与共享状态机存在，页面桥接与 Windows 保持同名绑定
    const shellDir = path.join(ROOT, 'native-shell');
    for (const name of ['go.mod', 'main.go', 'shell.go', 'bridge.go', 'shell_test.go', 'shell_darwin.go', 'platform_darwin.m', 'shell_linux.go', 'platform_linux.c', 'build.sh']) {
      assert.ok(fs.existsSync(path.join(shellDir, name)), `缺少原生壳文件 ${name}`);
    }
    const core = fs.readFileSync(path.join(shellDir, 'shell.go'), 'utf8');
    for (const marker of ['PanelRectForRobot', 'RobotPosition', 'RobotAnchorFromWindow', 'RobotDockedRect', 'OwnerProfile', 'wddWindowAction']) {
      if (marker === 'wddWindowAction') continue;
      assert.ok(core.includes(marker), `原生壳共享逻辑缺少 ${marker}`);
    }
    const bridge = fs.readFileSync(path.join(shellDir, 'bridge.go'), 'utf8');
    for (const marker of ['wddWindowAction', 'wddSetRobotAutoDock', 'wddSetRobotStyle', 'wddRobotState', 'wddRobotPointerDown']) {
      assert.ok(bridge.includes(marker), `页面桥接缺少 ${marker}`);
    }
    // 打包脚本编译原生壳（失败时回退），CI 提供 Go 与 Linux GTK/WebKit 开发包
    const mac = read('build-mac-dmg.sh');
    const deb = read('build-linux-deb.sh');
    assert.ok(mac.includes('native-shell/build.sh') && mac.includes('scripts/workdaddy-shell'), 'macOS 打包需编译原生窗口壳');
    assert.ok(deb.includes('native-shell/build.sh') && deb.includes('COMMON_SCRIPTS/workdaddy-shell'), 'Linux 打包需编译原生窗口壳');
    const workflow = fs.readFileSync(path.join(ROOT, '..', '.github', 'workflows', 'release-windows.yml'), 'utf8');
    assert.ok(workflow.includes('libgtk-3-dev') && workflow.includes('libwebkit2gtk-4.1-dev'), 'Linux 构建需安装 GTK/WebKit 开发包');
    assert.match(deb, /SHELL_RECOMMENDS="libgtk-3-0"/, '原生壳运行库只能声明为 Recommends，缺库时回退浏览器窗口');
    assert.doesNotMatch(deb, /SHELL_RUNTIME_DEPS/, '原生壳运行库不能写成 Depends，否则 dpkg -i 覆盖更新会因缺库失败');
    assert.match(deb, /Recommends: \$SHELL_RECOMMENDS/, 'deb control 必须写入 Recommends 字段');
    assert.match(workflow, /apt-get install -y -qq "\$PWD\/artifacts\/WorkDaddy-CN_\$\{VERSION\}_amd64\.deb"/, 'Linux 冒烟必须走 apt 安装本地 deb 解析依赖');
    const linuxApply = read('apply-update-linux.sh');
    assert.match(linuxApply, /DEBIAN_FRONTEND=noninteractive "\$apt_bin" install -y "\$stage\/package\.deb"/, 'Linux 自动更新需优先 apt 安装以补齐依赖');
    assert.match(linuxApply, /"\$dpkg_bin" -i "\$stage\/package\.deb"/, 'apt 不可用或失败时需回退 dpkg 覆盖安装');
    assert.ok((workflow.match(/Setup Go for native shell/g) || []).length >= 2, 'macOS 与 Linux 构建任务需安装 Go');
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }
});
