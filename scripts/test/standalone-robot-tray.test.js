'use strict';

// 独立应用悬浮机器人小窗、宿主前台显隐、双窗口原生模型与系统托盘：页面外形与交互、启动器窗口几何、前台事件钩子与托盘行为。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { renderStandaloneApp, renderStandaloneRobot } = require('../standalone-app.js');

const ROOT = path.resolve(__dirname, '..');
const GO_WINDOW = fs.readFileSync(path.join(ROOT, 'windows-native', 'window.go'), 'utf8').replace(/\r\n/g, '\n');
const VENDOR = fs.readFileSync(path.join(ROOT, 'windows-native', 'vendor', 'github.com', 'jchv', 'go-webview2', 'webview.go'), 'utf8').replace(/\r\n/g, '\n');
const INJECT = fs.readFileSync(path.join(ROOT, 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
const PAGE = renderStandaloneApp({
  script: 'window.__panelMarker = 1;',
  appName: 'WorkDaddy',
  version: '5.2.0.23',
  profileName: 'WorkBuddy',
});
const ROBOT_PAGE = renderStandaloneRobot({ appName: 'WorkDaddy', profileName: 'WorkBuddy' });

function windowBlock(from, to) {
  const start = GO_WINDOW.indexOf(from);
  assert.ok(start >= 0, `找不到 ${from}`);
  const end = to ? GO_WINDOW.indexOf(to, start) : GO_WINDOW.length;
  assert.ok(end >= 0, `找不到 ${to}`);
  return GO_WINDOW.slice(start, end);
}

test('悬浮机器人小窗页面保留旧版机器人外观 默认白色可切黑白 设置切换同步给启动器', () => {
  // 与旧版 .wbs-fab 相同的 DOM 结构：身体内竖向双眼 身体上方天线与顶部圆点
  assert.ok(INJECT.includes('<span class="wbs-fab-antenna" aria-hidden="true"></span>') && INJECT.includes('<span class="wbs-fab-antenna-dot" aria-hidden="true"></span>'));
  assert.ok(ROBOT_PAGE.includes('id="wdd-robot"') && ROBOT_PAGE.includes('role="button"') && ROBOT_PAGE.includes('可拖动'));
  assert.ok(ROBOT_PAGE.includes('class="wdd-robot-pet"') && ROBOT_PAGE.includes('class="wdd-robot-antenna"') && ROBOT_PAGE.includes('class="wdd-robot-dot"') && ROBOT_PAGE.includes('class="wdd-robot-body"'));
  // 按旧版 .wbs-fab 原样：82x64 身体圆角 22 天线 6x16 圆点 10x10 眼睛 12x18 圆角 6 间距 14
  // 整体 scale(0.5) + transform-origin 0 0 + will-change transform，滤镜挂在身体本体上
  assert.ok(ROBOT_PAGE.includes('#wdd-robot .wdd-robot-pet{position:absolute;left:9px;top:16px;width:82px;height:64px;transform:scale(0.5);transform-origin:0 0;will-change:transform;cursor:grab;transition:transform .22s cubic-bezier(.22,1,.36,1)}'));
  assert.ok(ROBOT_PAGE.includes('#wdd-robot .wdd-robot-click{position:relative;transition:transform .22s cubic-bezier(.22,1,.36,1)}'));
  assert.ok(ROBOT_PAGE.includes('#wdd-robot .wdd-robot-body{position:relative;left:0;top:0;transform:none;cursor:pointer;border:0;background:var(--wdd-robot-shell);box-shadow:inset 0 2px 0 var(--wdd-robot-rim),0 8px 10px rgba(0,0,0,.12);border-radius:22px;display:flex;align-items:center;justify-content:center;width:82px;height:64px;box-sizing:content-box;padding:0;margin:0;outline:none;transition:box-shadow .2s;pointer-events:auto}'));
  assert.ok(ROBOT_PAGE.includes('#wdd-robot .wdd-robot-antenna{position:absolute;left:50%;top:-14px;width:6px;height:16px;transform:translateX(-50%);border-radius:6px;background:var(--wdd-robot-shell);pointer-events:none}'));
  assert.ok(ROBOT_PAGE.includes('#wdd-robot .wdd-robot-dot{position:absolute;left:50%;top:-18px;width:10px;height:10px;transform:translateX(-50%);border-radius:50%;background:var(--wdd-robot-shell);pointer-events:none;z-index:4}'));
  assert.ok(ROBOT_PAGE.includes('html:not([data-wbs-robot-style="black"]) #wdd-robot .wdd-robot-body{box-shadow:none;filter:drop-shadow(0 0 1px rgba(0,0,0,.08)) drop-shadow(0 0 7px rgba(0,0,0,.16))}'), '白色沿用旧版柔和投影');
  assert.ok(ROBOT_PAGE.includes('#wdd-robot .wdd-robot-speak{position:relative;z-index:2;font-size:13px}') && ROBOT_PAGE.includes('#wdd-robot .wdd-robot-wrap{display:flex;align-items:center;justify-content:center;gap:14px;height:18px}'));
  assert.ok(ROBOT_PAGE.includes('#wdd-robot .wdd-robot-eye{display:block;width:12px;height:18px;border-radius:6px;background:var(--wdd-robot-eye);scale:1;animation:wdd-robot-blink 7s infinite;transition:scale .18s ease}'));
  assert.ok(ROBOT_PAGE.includes('@keyframes wdd-robot-blink{0%,43%,47%,100%{transform:scaleY(1)}45%{transform:scaleY(.15)}}') && ROBOT_PAGE.includes('#wdd-robot:hover .wdd-robot-eye{scale:1.18}'));
  // 默认白色（白壳黑眼）；黑色由 data-wbs-robot-style=black 切换（黑壳白眼）
  assert.ok(ROBOT_PAGE.includes('--wdd-robot-shell:#fff;--wdd-robot-eye:#111;--wdd-robot-rim:rgba(0,0,0,.14)'));
  assert.ok(ROBOT_PAGE.includes('html[data-wbs-robot-style="black"] #wdd-robot{--wdd-robot-shell:#111;--wdd-robot-eye:#fff;--wdd-robot-rim:rgba(255,255,255,.14)}'));
  assert.ok(!ROBOT_PAGE.includes('inset 0 0 0 1px rgba(0,0,0,.12)') && !ROBOT_PAGE.includes('inset 0 0 0 1px rgba(0,0,0,.1)'), '去掉旧版没有的内描边 边缘交给页面抗锯齿');
  // 机器人小窗背景全透明 页面轮询启动器状态同步外观与贴边收起
  assert.ok(ROBOT_PAGE.includes('background:transparent !important') && ROBOT_PAGE.includes('data-wdd-robot-page="1"'));
  assert.ok(ROBOT_PAGE.includes('window.wddRobotState') && ROBOT_PAGE.includes('setInterval(poll, 400)'));
  assert.ok(ROBOT_PAGE.includes("window.__wddApplyRobotState = apply;"));
  assert.ok(ROBOT_PAGE.includes("html.setAttribute('data-wbs-robot-style', style);"));
  assert.ok(ROBOT_PAGE.includes("html.setAttribute('data-wdd-docked', '1');") && ROBOT_PAGE.includes("html.setAttribute('data-wdd-dock-side', side);"));
  // 贴边收起样式：只显示贴着宿主边缘的窄条
  assert.ok(ROBOT_PAGE.includes('class="wdd-robot-tab"') && ROBOT_PAGE.includes('html[data-wdd-docked="1"] #wdd-robot .wdd-robot-click{opacity:0;pointer-events:none;') && ROBOT_PAGE.includes('html[data-wdd-docked="1"][data-wdd-dock-side="right"] #wdd-robot .wdd-robot-tab{display:block;right:0;left:auto}') && ROBOT_PAGE.includes('html[data-wdd-docked="1"][data-wdd-dock-side="left"] #wdd-robot .wdd-robot-tab{display:block;left:0;right:auto}'), '收起后只留窄条 并按贴边侧显示');
  // 独立应用设置里保留悬浮机器人外观卡：默认白色 只提供白色与黑色 外观切换同步给启动器
  assert.ok(INJECT.includes("defaultStyle: WDD_STANDALONE ? 'white' : 'black'"), '独立应用默认白色机器人外观');
  assert.ok(INJECT.includes("allowedStyles: WDD_STANDALONE ? ['white', 'black'] : (CAPS.glassRobot === false ? ['white', 'black'] : undefined)"), '独立应用只提供白色与黑色外观');
  assert.ok(INJECT.includes('applyToDocument: WDD_STANDALONE') && INJECT.includes("if (options.applyToDocument && document.documentElement) document.documentElement.setAttribute('data-wbs-robot-style', current)"), '外观写到文档根节点供页面样式读取');
  assert.ok(INJECT.includes("if (ready && typeof WDD_STANDALONE !== 'undefined' && WDD_STANDALONE && window.wddSetRobotStyle) {") && INJECT.includes('var synced = window.wddSetRobotStyle(current);'), '外观切换同步给启动器的悬浮机器人小窗');
  assert.ok(INJECT.includes("if (r && (r.style === 'black' || r.style === 'white') && typeof window.wddSetRobotStyle === 'function') {") && INJECT.includes('var synced = window.wddSetRobotStyle(r.style);'), '启动时把启动器保存的外观同步给设置面板');
  assert.ok(INJECT.includes('var hasGlassRobot = CAPS.glassRobot !== false;') && INJECT.includes("(hasGlassRobot && !WDD_STANDALONE ? '<label class=\"wbs-theme-opt wbs-robot-option\" title=\"毛玻璃底与镂空眼睛\""), '独立应用不提供毛玻璃机器人外观');
  assert.ok(INJECT.includes('<label class="wbs-ask-label" for="wbs-fab-auto-dock">自动贴边<span class="wbs-ask-hint">闲置 5 秒后收起 鼠标靠近即展开</span></label>') && INJECT.includes('<label class="wbs-switch"><input type="checkbox" id="wbs-fab-auto-dock"><span class="wbs-switch-slider"></span></label>'), '独立应用显示自动贴边开关并沿用已有切换开关样式');
  assert.ok(INJECT.includes("if (WDD_STANDALONE && typeof window.wddWindowAction === 'function' && typeof window.wddSetRobotAutoDock === 'function') {") && INJECT.includes('var dockResult = window.wddSetRobotAutoDock(this.checked);'), '独立应用的自动贴边开关写入启动器');
  assert.ok(INJECT.includes("window.wddWindowAction('state').then(function (r) {") && INJECT.includes("if (r && typeof r.autoDock === 'boolean') dockSwitch.checked = r.autoDock;"), '开关初始状态取启动器保存的值');
  assert.ok(INJECT.includes("themePane.querySelectorAll('#wbs-text-shadow-card, .wbs-usage-card, .wbs-message-usage-card')") && !INJECT.includes("'.wbs-fab-settings, #wbs-text-shadow-card"), '独立应用保留悬浮机器人外观设置卡');
  // 启动器侧绑定与状态载荷
  assert.ok(GO_WINDOW.includes('_ = robotWV.Bind("wddRobotState", standaloneRobotState)') && GO_WINDOW.includes('_ = panelWV.Bind("wddSetRobotStyle", standaloneSetRobotStyle)'), '机器人小窗与面板各自绑定对应函数');
  assert.ok(GO_WINDOW.includes('func standaloneSetRobotStyle(') && GO_WINDOW.includes('standaloneRobotStyle = style') && GO_WINDOW.includes('standalonePushRobotState()'), '外观切换同步到机器人小窗');
  assert.ok(GO_WINDOW.includes('return map[string]interface{}{"style": style, "docked": standaloneRobotDocked, "side": side}'), '机器人状态载荷包含外观 贴边与贴边侧');
});

test('面板标题栏只有最小化与关闭 页面触发后机器人拖动与面板拖动缩放沿用系统原生循环', () => {
  // 标题栏按钮只有最小化与关闭 不再提供最大化
  assert.ok(PAGE.includes('id="wdd-tb-min"') && PAGE.includes("minBtn.addEventListener('click'") && PAGE.includes("call('minimize')"));
  assert.ok(PAGE.includes('id="wdd-tb-close"') && PAGE.includes("call('close')") && !PAGE.includes('wdd-tb-collapse') && !PAGE.includes("call('hide-to-tray')"));
  assert.ok(!PAGE.includes('wdd-tb-max') && !PAGE.includes('maximize-toggle') && !PAGE.includes('__wddSetWindowMaximized') && !PAGE.includes('title="最大化"') && !PAGE.includes('titlebar.addEventListener(\'dblclick\''), '去掉最大化按钮与双击最大化');
  assert.ok(!PAGE.includes('__wddSetWindowPinned') && !PAGE.includes('pin-toggle'), '手动静止置顶已由宿主前台自动置顶取代');
  // 页面不再绘制机器人 也不再用固定大窗与几何脚本模拟拖拽缩放
  assert.ok(!PAGE.includes('id="wdd-robot"') && !PAGE.includes('wdd-robot-pet') && !PAGE.includes('__wddSetRobotDocked'), '面板页不再包含机器人');
  assert.ok(!PAGE.includes('__wddSetGeometry') && !PAGE.includes('wddGeometry') && !PAGE.includes('wddCss('), '移除固定大窗几何脚本');
  // 页面沿用原逻辑：识别按下与拖动意图后交给启动器 不回报拖动与缩放坐标
  assert.ok(!PAGE.includes('wdd-resize-handles') && !PAGE.includes('data-resize=') && !PAGE.includes("call('panel-drag-start')") && !PAGE.includes("call('panel-resize-start')") && !PAGE.includes("call('robot-drag-start')") && !PAGE.includes('panel-resize-end') && !PAGE.includes('panel-drag-end'), '页面不上报拖动与缩放坐标');
  assert.ok(PAGE.includes('id="wdd-resize-edges"') && PAGE.includes("call('resize-' + zone.getAttribute('data-wdd-edge'))") && PAGE.includes("bar.setPointerCapture(ev.pointerId)") && PAGE.includes("call('drag');") && PAGE.includes("ev.target.closest('.wdd-tb-btn')) return;"), '标题栏移动超过阈值上报拖动 四边四角热区按下上报缩放方向 标题栏按钮不触发拖动');
  for (const edge of ['top-left', 'top', 'top-right', 'left', 'right', 'bottom-left', 'bottom', 'bottom-right']) {
    assert.ok(PAGE.includes(`data-wdd-edge="${edge}"`), `缺少缩放热区 ${edge}`);
  }
  // 缩放热区必须压在面板根节点之上：.wbs-root 自带 2147483647 层级 之前把左右下三条边全盖住 只有顶部能拖高度
  assert.ok(PAGE.includes('width:100% !important;height:100% !important;z-index:10 !important}') && PAGE.includes('#wdd-resize-edges{display:none;position:fixed;inset:0;z-index:2147483647;pointer-events:none}'), '缩放热区层级高于面板内容');
  assert.ok(PAGE.indexOf('data-wdd-edge="top"') < PAGE.indexOf('data-wdd-edge="top-left"') && PAGE.indexOf('data-wdd-edge="bottom"') < PAGE.indexOf('data-wdd-edge="bottom-right"'), '四角热区排在四边之后 角上优先触发双方向缩放');
  // 独立应用：用量统计与会话连接图作为整页出现 铺满标题栏下方的页面区域 不再是居中圆角弹窗
  assert.ok(PAGE.includes('html body[data-wdd-standalone="1"] #wbs-token-stats-modal{padding:0 !important;border-radius:0 !important;background:var(--wb-bg-primary,#f2f3f5) !important}') && PAGE.includes('html body[data-wdd-standalone="1"] #wbs-token-stats-modal>.wbs-token-stats-modal{width:100% !important;max-width:none !important;height:100% !important;max-height:none !important;border:0 !important;border-radius:0 !important;box-shadow:none !important;background:var(--wb-bg-primary,#ffffff) !important}'), '用量统计整页显示');
  assert.ok(PAGE.includes('html body[data-wdd-standalone="1"] #wbs-conn-graph.wbs-conn-mask{padding:0 !important;background:var(--wb-bg-primary,#f2f3f5) !important;z-index:50 !important}') && PAGE.includes('html body[data-wdd-standalone="1"] #wbs-conn-graph .wbs-conn-modal{width:100% !important;max-width:none !important;height:100% !important;max-height:none !important;border:0 !important;border-radius:0 !important;box-shadow:none !important;background:var(--wb-bg-primary,#ffffff) !important}') && PAGE.includes('html.wdd-native-titlebar body[data-wdd-standalone="1"] #wbs-conn-graph.wbs-conn-mask,\nhtml.wdd-native-titlebar body[data-wdd-standalone="1"] #wbs-auto-discovery-mask,\nhtml.wdd-native-titlebar body[data-wdd-standalone="1"] #wbs-auto-discovery-guide,\nhtml.wdd-native-titlebar body[data-wdd-standalone="1"] #wbs-account-order-mask{top:36px !important}'), '会话连接图整页显示并让出标题栏');
  assert.ok(PAGE.includes('html body[data-wdd-standalone="1"] #wbs-auto-discovery-mask{padding:0 !important;border-radius:0 !important;background:var(--wb-bg-primary,#f2f3f5) !important;z-index:50 !important}') && PAGE.includes('html body[data-wdd-standalone="1"] #wbs-auto-discovery-mask>.wbs-auto-discovery-modal{width:100% !important;max-width:none !important;height:100% !important;max-height:none !important;border:0 !important;border-radius:0 !important;box-shadow:none !important;background:var(--wb-bg-primary,#ffffff) !important}'), '发现更多自动化任务整页显示不再以居中弹窗裁切内容');
  assert.ok(PAGE.includes('html body[data-wdd-standalone="1"] #wbs-account-order-mask{padding:0 !important;border-radius:0 !important;background:var(--wb-bg-primary,#f2f3f5) !important;z-index:50 !important}') && PAGE.includes('html body[data-wdd-standalone="1"] #wbs-account-order-mask>.wbs-account-order-modal{width:100% !important;max-width:none !important;height:100% !important;max-height:none !important;padding:0 !important;border:0 !important;border-radius:0 !important;box-shadow:none !important;background:var(--wb-bg-primary,#ffffff) !important}'), '设置改为独立应用二级整页显示');
  assert.ok(!PAGE.includes('wdd-switching') && !PAGE.includes('__wddPrepareWindowSwitch'), '不再有切换前隐藏内容的流程');
  // 启动器侧沿用原逻辑：页面触发后释放 WebView 子窗口捕获 向顶层窗口投递非客户区按下 交给系统原生拖动缩放循环
  const loop = windowBlock('func startNativeWindowLoop(', '// standaloneRobotPointerDown');
  assert.ok(loop.includes('procReleaseCapture.Call()') && loop.includes('procSendMessageW.Call(hwnd, wmNcLButtonDown, hitCode, 0)') && loop.includes('standaloneUIDispatch(func()'), '释放子窗口捕获后投递非客户区按下 交给系统循环');
  const wndproc = windowBlock('func standaloneWndProc(', 'func installStandaloneWindowHook(');
  assert.ok(wndproc.includes('if isRobot {') && wndproc.includes('return htCaption'), '机器人小窗整窗命中标题栏 由系统接管拖动');
  assert.ok(wndproc.includes('case wmNcLButtonDown:') && wndproc.includes('if isRobot && wParam == htCaption {') && wndproc.includes('standaloneRobotCaptionClick(lParam)'), '机器人窗口按下走单击与拖动判定');
  const caption = windowBlock('func standaloneRobotCaptionClick(', '// standaloneResizeHitCode');
  assert.ok(caption.includes('standaloneRobotDragActive = true') && caption.includes('procCallWindowProcW.Call(orig, hwnd, wmNcLButtonDown, htCaption, lParam)'), '按系统标题栏消息启动原生拖动');
  assert.ok(caption.includes('absInt32(after.Left-before.Left) <= 2 && absInt32(after.Top-before.Top) <= 2') && caption.includes('standaloneRobotWindowClick()') && caption.includes('standaloneRobotWindowMoved(after)'), '位移过小按单击切换面板 位移大则保存新锚点');
  const robotDown = windowBlock('func standaloneRobotPointerDown(', '// standaloneRobotCaptionClick');
  assert.ok(robotDown.includes('startNativeWindowLoop(standaloneRobotHwnd, htCaption)'), '机器人页面按下交给系统标题栏拖动循环');
  assert.ok(GO_WINDOW.includes('_ = robotWV.Bind("wddRobotPointerDown", standaloneRobotPointerDown)'), '机器人页面按下通过绑定通知启动器');
  assert.ok(ROBOT_PAGE.includes("window.addEventListener('pointerdown'") && ROBOT_PAGE.includes('window.wddRobotPointerDown()'), '机器人页面按下上报启动器');
  const click = windowBlock('func standaloneRobotWindowClick(', '// standaloneRobotWindowMoved');
  assert.ok(click.includes('if standaloneRobotDocked {') && click.includes('standaloneSetRobotDocked(false)') && click.includes('if standalonePanelVisible {') && click.includes('standaloneCollapseWindow()') && click.includes('standaloneExpandWindow()'), '贴边收起时单击先展开 面板显示时单击收起 否则展开');
  const moved = windowBlock('func standaloneRobotWindowMoved(', '// startNativeWindowLoop');
  assert.ok(moved.includes('if standaloneRobotAutoDock {') && moved.includes('left = anchorRect.Left') && moved.includes('clampRectWithinWork(left, top, size, size, anchorRect)') && moved.includes('standaloneRobotAnchorFromWindow(standaloneRobotRect, anchorRect, dpi, standaloneRobotAutoDock)') && moved.includes('saveStandaloneRobotAnchor(standaloneWindowProfile, standaloneRobotAnchor)') && moved.includes('standaloneSyncRobotWindowGeometry()'), '松手时吸附到较近一侧 夹在宿主窗口内并保存锚点');
  const hitCode = windowBlock('func standaloneResizeHitCode(', '// standalonePanelHitTest');
  for (const name of ['case "resize-left":', 'case "resize-right":', 'case "resize-top":', 'case "resize-bottom":', 'case "resize-top-left":', 'case "resize-top-right":', 'case "resize-bottom-left":', 'case "resize-bottom-right":']) {
    assert.ok(hitCode.includes(name), `缩放方向缺少 ${name}`);
  }
  // 面板窗口自绘标题栏与四边四角命中（系统循环期间的命中测试）
  const hit = windowBlock('func standalonePanelHitTest(', 'func standalonePanelMinTrackSize(');
  assert.ok(hit.includes('return htTopLeft') && hit.includes('return htTopRight') && hit.includes('return htBottomLeft') && hit.includes('return htBottomRight') && hit.includes('return htLeft') && hit.includes('return htRight') && hit.includes('return htTop') && hit.includes('return htBottom'), '四边四角命中交给系统原生缩放');
  assert.ok(hit.includes('inButtons := cx >= width-buttonsWidth') && hit.includes('if inButtons {') && hit.includes('return htClient') && hit.includes('return htCaption'), '标题栏交给系统拖动 右侧两个按钮交回页面接收点击');
  assert.ok(wndproc.includes('case wmNcCalcSize:') && wndproc.includes('case wmNcHitTest:') && wndproc.includes('return standalonePanelHitTest(hwnd, lParam)'), '接管非客户区实现自绘标题栏');
  assert.ok(wndproc.includes('case wmNcLButtonDbl:') && wndproc.includes('return 0'), '双击标题栏不最大化');
  assert.ok(wndproc.includes('case wmNcRButtonDown, wmNcRButtonUp, wmContextMenu:') && wndproc.includes('return 0'), '标题栏与机器人不弹系统菜单');
  const action = windowBlock('func standaloneWindowAction(', '// standaloneWindowState');
  for (const name of ['case "minimize", "collapse":', 'case "expand":', 'case "close":']) {
    assert.ok(action.includes(name), `窗口操作缺少 ${name}`);
  }
  assert.ok(action.includes('case "drag":') && action.includes('startNativeWindowLoop(standalonePanelHwnd, htCaption)') && action.includes('standaloneResizeHitCode(action)') && action.includes('startNativeWindowLoop(standalonePanelHwnd, code)'), '标题栏拖动与边缘缩放交给系统原生循环');
  assert.ok(!action.includes('panel-resize-end') && !action.includes('robot-drag-start'), '页面不上报拖动缩放坐标');
  assert.ok(GO_WINDOW.includes('_ = panelWV.Bind("wddWindowAction", standaloneWindowAction)'), '页面标题栏按钮通过绑定调用窗口操作');
});

test('双窗口原生模型：面板窗口真实可缩放 机器人透明小窗不进任务栏 不再用窗口区域模拟几何', () => {
  // 逻辑尺寸与页面 CSS 逐项对应：57x57 窗口 视觉 41x41 透明边距上 7 下 9 左 9 右 7 身体 9,16 41x32 天线 28,9 3x8 圆点 27,7 5x5
  assert.ok(GO_WINDOW.includes('standaloneRobotWindowSize  = 57') && GO_WINDOW.includes('standaloneRobotVisualLeft  = 9') && GO_WINDOW.includes('standaloneRobotVisualTop   = 7') && GO_WINDOW.includes('standaloneRobotVisualWidth = 41'));
  assert.ok(GO_WINDOW.includes('standaloneRobotBodyLeft    = 9') && GO_WINDOW.includes('standaloneRobotBodyTop     = 16'));
  assert.ok(GO_WINDOW.includes('standaloneRobotBodyWidth   = 41') && GO_WINDOW.includes('standaloneRobotBodyHeight  = 32') && GO_WINDOW.includes('standaloneRobotBodyRadius  = 11'));
  // 不再用 SetWindowRgn 限制可见与可点击范围：面板与机器人都是独立原生窗口
  assert.ok(!GO_WINDOW.includes('procSetWindowRgn') && !GO_WINDOW.includes('procCombineRgn') && !GO_WINDOW.includes('applyStandaloneWindowRegion') && !GO_WINDOW.includes('standaloneEnsureSurface'), '删除窗口区域与固定大窗覆盖流程');
  assert.ok(!GO_WINDOW.includes('wddSetGeometry') && !GO_WINDOW.includes('standalonePushGeometry') && !GO_WINDOW.includes('standaloneGeometry'), '删除页面几何下发布');
  const dwmBlur = windowBlock('func enableStandaloneTransparentWindow(', '// applyStandaloneWindowIcons');
  assert.ok(dwmBlur.includes('procCreateRectRgn.Call(0, 0, ^uintptr(0), ^uintptr(0))') && dwmBlur.includes('procDwmEnableBlurBehindWindow.Call(hwnd, uintptr(unsafe.Pointer(&bb)))') && dwmBlur.includes('procDeleteObject.Call(empty)'), '空区域开启 DWM 透明合成并释放区域句柄');
  const launch = windowBlock('func runStandaloneAppWindow(');
  assert.ok(launch.includes('_ = os.Setenv("WEBVIEW2_DEFAULT_BACKGROUND_COLOR", "00000000")') && launch.includes('TransparentBackground: true') && launch.includes('Hidden: true'), '创建前声明透明背景并先隐藏窗口避免白框闪现');
  assert.equal(launch.split('webview2.NewWithOptions(').length - 1, 2, '创建面板与机器人两个 WebView2 窗口');
  assert.ok(launch.includes('robotURL := standaloneRobotUIURL(profile)') && launch.includes('panelWV.Navigate(panelNavigationURL(dir, url))') && launch.includes('robotWV.Navigate(panelNavigationURL(dir, robotURL))'), '两个窗口各自加载面板与机器人页面');
  assert.ok(launch.includes('installStandaloneWindowHook(panelHandle)') && launch.includes('installStandaloneWindowHook(robotHandle)'), '两个窗口都接管窗口过程');
  // 机器人小窗去掉可最大化与可缩放边框位：拖到屏幕边缘不弹出系统贴靠浮层
  const snap = windowBlock('func disableStandaloneSnap(', '// dwmBlurBehind');
  assert.ok(snap.includes('style &^= wsMaximizeBox | wsThickFrame') && launch.includes('disableStandaloneSnap(robotHandle)'), '机器人小窗拖到屏幕边缘不触发系统贴靠');
  assert.ok(launch.includes('disableStandaloneMaximizeBox(panelHandle)') && launch.includes('setStandaloneToolWindow(panelHandle, false)') && launch.includes('setStandaloneToolWindow(robotHandle, true)'), '面板去掉最大化显示在任务栏 机器人小窗不进任务栏');
  assert.ok(launch.includes('standalonePanelEval = panelWV.Eval') && launch.includes('standaloneRobotEval = robotWV.Eval') && launch.includes('standalonePanelShow = panelWV.SetVisible') && launch.includes('standaloneRobotShow = robotWV.SetVisible'), '两个窗口分别接入脚本执行与可见性切换');
  assert.ok(launch.includes('standaloneAddTrayIcon(robotHandle)') && launch.includes('procSetTimer.Call(robotHandle, standalonePresenceTimerID, standalonePresenceIntervalMs, 0)'), '托盘与轮询计时器挂在机器人小窗上');
  assert.ok(launch.includes('panelWV.Run()'), '一个消息循环驱动两个窗口 面板关闭即退出');
  assert.ok(GO_WINDOW.includes('func standaloneRobotUIURL(') && GO_WINDOW.includes('"/panel/robot"'), '机器人小窗页面路由 /panel/robot');
  // 宿主主窗口矩形 = 宿主窗口与所在显示器工作区的交集 机器人只在这个范围内活动
  const hostRect = windowBlock('func standaloneHostRect(', '// standaloneActivateHostWindow');
  assert.ok(hostRect.includes('standaloneHostWindowUsable(hwnd, profile)') && windowBlock('func standaloneHostWindowUsable(', 'func standaloneHostRect(').includes('procIsIconic.Call(hwnd)') && hostRect.includes('monitorWorkArea(hwnd)') && hostRect.includes('maxInt32(wr.Left, work.Left)') && hostRect.includes('minInt32(wr.Bottom, work.Bottom)'), '宿主窗口按工作区裁剪 最小化的宿主不算在用');
  assert.ok(GO_WINDOW.includes('func standaloneRobotAnchorRect(') && GO_WINDOW.includes('return rect, true') && GO_WINDOW.includes('return monitorWorkArea(standaloneRobotHwnd), false'), '宿主未启动时活动范围为窗口覆盖的工作区');
  const position = windowBlock('func standaloneRobotPosition(', '// standaloneRobotVisualRect');
  assert.ok(position.includes('x = anchor.Left + dx') && position.includes('x = anchor.Right - dx - size') && position.includes('y = anchor.Bottom - scaledStandaloneDimension(robot.DY, dpi) - size') && position.includes('clampRectWithinWork(x, y, size, size, anchor)'), '按贴边侧与边距算位置并夹在宿主窗口内');
  const anchorOf = windowBlock('func standaloneRobotAnchorFromWindow(', '// saveStandaloneRobotAnchor');
  assert.ok(anchorOf.includes('side = standaloneRobotSideLeft') && anchorOf.includes('dx = wr.Left - anchor.Left') && anchorOf.includes('DX: toLogical(dx), DY: toLogical(anchor.Bottom - wr.Bottom), Placed: true'), '按较近一侧记录锚点');
  const follow = windowBlock('func standaloneFollowHost(', '// standaloneRobotShouldShow');
  assert.ok(follow.includes('if standaloneRobotHwnd == 0 || standaloneRobotDragActive {') && follow.includes('standalonePlaceRobot()') && follow.includes('standaloneSyncRobotWindowGeometry()'), '宿主窗口移动 缩放或分屏后机器人按锚点跟随并同步小窗位置');
  assert.ok(GO_WINDOW.includes('json:"robotSide"') && GO_WINDOW.includes('json:"robotDX"') && GO_WINDOW.includes('json:"robotDY"') && GO_WINDOW.includes('json:"robotPlaced"'), '锚点落盘到 window-size.json');
  assert.ok(GO_WINDOW.includes('case wmDpiChanged:') && GO_WINDOW.includes('func standaloneHandleDpiChanged(') && GO_WINDOW.includes('scheduleStandaloneWindowSizeSave()'), '跨屏 DPI 变化时按系统建议矩形重排并保存');
  assert.ok(GO_WINDOW.includes('standaloneRobotAnchor = loadStandaloneRobotAnchor(profile)') && GO_WINDOW.includes('standaloneRobotAutoDock = loadStandaloneRobotAutoDock(profile)'), '启动时读取锚点与自动贴边开关');
});

test('其他窗口为前台时机器人立即隐藏 宿主前台时置顶显示 启动时宿主出现后把宿主带到前台', () => {
  assert.ok(GO_WINDOW.includes('func standaloneHostForeground(') && GO_WINDOW.includes('procGetForegroundWindow.Call') && GO_WINDOW.includes('procGetWindowThreadProcessId.Call'));
  assert.ok(GO_WINDOW.includes('func standaloneHostProcessNames(') && GO_WINDOW.includes('mergeUniqueProcessNames(workBuddyProcessNames(profile), hostTargetProcessNames(profile))'), '进程名取默认值与 workbuddy-target.json 记录的全部进程名');
  const fg = windowBlock('func standaloneHostForeground(', '// standaloneActivateHostWindow');
  assert.ok(fg.includes('if pid == uint32(os.Getpid()) {') && fg.includes('return true'), '点击面板或机器人时前台是启动器自己 仍按宿主处于前台处理');
  assert.ok(fg.includes('queryProcessPath(pid)') && fg.includes('strings.EqualFold(name, candidate)'), '按前台窗口进程映像名匹配宿主');
  const shouldShow = windowBlock('func standaloneRobotShouldShow(', '// standaloneApplyPresence');
  assert.ok(shouldShow.includes('standaloneRobotOwned && (standaloneHostActive || !standaloneHostTracked'), '机器人归当前产品时 宿主不在前台隐藏 宿主未启动或最小化保持显示 不归当前产品始终隐藏');
  const presence = windowBlock('func standaloneApplyPresence(', '// standaloneSetRobotDocked');
  assert.ok(presence.includes('if robotShouldShow {') && presence.includes('showStandaloneAppWindow(robot, standaloneRobotShow, &standaloneRobotRevealed)') && presence.includes('procShowWindow.Call(robot, swHide)'), '其他窗口为前台时机器人立即隐藏 宿主前台时显示并置顶');
  assert.ok(presence.includes('if standalonePanelVisible {') && presence.includes('showStandaloneAppWindow(panel, standalonePanelShow, &standalonePanelRevealed)') && presence.includes('procShowWindow.Call(panel, swHide)'), '面板按是否展开显隐');
  assert.ok(presence.includes('after := hwndTopmost') && presence.includes('after = panel'), '机器人始终盖在面板之上');
  assert.ok(presence.includes('target = hwndTopmost') && presence.includes('target := hwndNoTopmost'), '宿主前台时置顶 切走后取消置顶');
  const showWindow = windowBlock('func showStandaloneWindow(', 'func windowClassName(');
  assert.ok(showWindow.includes('procSetWindowPos.Call(hwnd, 0, 0, 0, 0, 0, swpNoMove|swpNoSize|swpNoZOrder|swpNoActivate|swpShowWindow)'), '用 SWP_SHOWWINDOW 直接置位可见 不受首次 ShowWindow 被启动信息覆盖影响');
  // 前台切换由事件钩子即时通知机器人窗口过程 不等轮询
  const hook = windowBlock('func standaloneForegroundHookProc(', '// standaloneEvalOn');
  assert.ok(hook.includes('procPostMessageW.Call(standaloneRobotHwnd, wmStandalonePresence, 0, 0)'), '前台变化立即投递刷新消息');
  assert.ok(/eventSystemForeground\s+= 0x0003/.test(GO_WINDOW) && /wineventOutOfContext\s+= 0\s/.test(GO_WINDOW));
  const launch = windowBlock('func runStandaloneAppWindow(');
  assert.ok(launch.includes('procSetWinEventHook.Call(eventSystemForeground, eventSystemForeground, 0, standaloneForegroundHookCb, 0, 0, wineventOutOfContext)'), '启动时安装前台事件钩子');
  const wndproc = windowBlock('func standaloneWndProc(', 'func installStandaloneWindowHook(');
  assert.ok(wndproc.includes('case wmStandalonePresence:') && wndproc.includes('standaloneRefreshPresence()'), '收到前台变化消息立即刷新显隐');
  assert.ok(GO_WINDOW.includes('procUnhookWinEvent.Call(standaloneForegroundHook)'), '关闭时卸载前台事件钩子');
  const refresh = windowBlock('func standaloneRefreshPresence(', '// standaloneCheckWebViewVisibility');
  assert.ok(refresh.includes('standaloneHostForeground(standaloneWindowProfile)') && refresh.includes('standaloneHostRect(standaloneWindowProfile)') && refresh.includes('standaloneRobotDragActive || standaloneTrayMenuOpen || standaloneClosing'), '刷新前台状态 拖动 菜单与关闭过程中不切换');
  assert.ok(refresh.includes('if standaloneHostActivatePending {') && refresh.includes('standaloneActivateHostWindow(standaloneWindowProfile)'), '启动时宿主窗口还没出现 等它出现后带到前台 让机器人显示在宿主窗口里');
  assert.ok(refresh.includes('standaloneFollowHost()') && refresh.includes('standaloneApplyPresence()'), '刷新时跟随宿主并同步显隐');
  const poll = windowBlock('func standalonePollPresence(', '// standaloneForegroundHookProc');
  assert.ok(poll.includes('standaloneCheckWebViewVisibility(standalonePanelHwnd, standalonePanelShow') && poll.includes('standaloneCheckWebViewVisibility(standaloneRobotHwnd, standaloneRobotShow') && poll.includes('standaloneRefreshPresence()') && /standalonePresenceIntervalMs\s+= 100/.test(GO_WINDOW), '轮询补漏两个窗口的渲染可见性与宿主前台状态');
  assert.ok(wndproc.includes('case wmTimer:') && wndproc.includes('standalonePollPresence()') && wndproc.includes('standalonePresenceTimerID'), '计时器轮询驱动补漏');
  assert.ok(launch.includes('standaloneHostActive = standaloneHostForeground(profile)') && launch.includes('_, standaloneHostTracked = standaloneHostRect(profile)') && launch.includes('standaloneApplyPresence()'), '启动即按宿主前台状态决定机器人是否显示');
  assert.ok(launch.includes('if standaloneActivateHostWindow(profile) != 0 {') && launch.includes('standaloneHostActivatePending = true') && launch.includes('standaloneHostActivateUntil = time.Now().Add(30 * time.Second)'), '启动时把宿主带到前台 宿主还没出现则设置等待上限');
  // 重复点击启动器：通知运行中的实例展开面板
  const activate = windowBlock('func activateExistingStandaloneWindow(', '// openFallbackBrowserWindow');
  assert.ok(activate.includes('procPostMessageW.Call(hwnd, wmStandaloneShowPanel, 0, 0)'));
  assert.ok(wndproc.includes('case wmStandaloneShowPanel:') && wndproc.includes('standaloneShowPanelFromTray()'));
});

test('隐藏创建的窗口显示后切换 WebView2 控制器可见性 轮询兜底补切换', () => {
  // WebView2 在宿主隐藏时创建控制器会把渲染子窗口建为不可见 顶层窗口显示后仍全透明 只剩托盘图标
  assert.ok(VENDOR.includes('func (w *webview) SetVisible(visible bool) error {') && VENDOR.includes('return c.Show()') && VENDOR.includes('return c.Hide()'), 'vendor 提供切换控制器 IsVisible 的入口');
  const vendorCommon = fs.readFileSync(path.join(ROOT, 'windows-native', 'vendor', 'github.com', 'jchv', 'go-webview2', 'common.go'), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(vendorCommon.includes('SetVisible(visible bool) error'), 'WebView 接口声明 SetVisible');
  assert.ok(VENDOR.includes('if !opts.Hidden {') && VENDOR.includes('User32ShowWindow.Call(w.hwnd, w32.SWShow)'), '隐藏创建只跳过首次 ShowWindow');
  assert.ok(VENDOR.includes('err = settings.PutAreDefaultContextMenusEnabled(false)'), '独立应用不显示浏览器默认右键菜单');
  const reveal = windowBlock('func revealStandaloneWebView(', '// logStandaloneWebViewState');
  assert.ok(reveal.includes('if hwnd == 0 || setVisible == nil {') && reveal.includes('procIsWindowVisible.Call(hwnd); visible == 0'), '顶层窗口不可见时不切换');
  assert.ok(reveal.indexOf('setVisible(false)') >= 0 && reveal.indexOf('setVisible(false)') < reveal.indexOf('setVisible(true)'), '先关后开控制器可见性');
  assert.ok(reveal.includes('logStandaloneWebViewState("reveal reason=" + reason') && reveal.includes('*revealed = true'), '首次切换结果写入启动器日志');
  const showApp = windowBlock('func showStandaloneAppWindow(', 'func errorText(');
  assert.ok(showApp.indexOf('showStandaloneWindow(hwnd)') >= 0 && showApp.indexOf('showStandaloneWindow(hwnd)') < showApp.indexOf('revealStandaloneWebView(hwnd, setVisible, revealed, "show")'), '先显示顶层窗口再切换渲染子窗口可见性');
  const check = windowBlock('func standaloneCheckWebViewVisibility(', '// standalonePollPresence');
  assert.ok(check.includes('standaloneWebViewRendered(hwnd)') && check.includes('*polls++') && check.includes('if *polls >= 2 {') && check.includes('revealStandaloneWebView(hwnd, setVisible, revealed, "poll")'), '渲染子窗口连续两次轮询仍不可见才补切换');
  const launch = windowBlock('func runStandaloneAppWindow(');
  assert.ok(launch.includes('standalonePanelShow = panelWV.SetVisible') && launch.includes('standaloneRobotShow = robotWV.SetVisible') && launch.includes('standalonePanelRevealed = false') && launch.includes('standaloneRobotRevealed = false'), '启动时接入两个窗口的控制器可见性切换');
});

test('展开与收起只显隐面板窗口 不改变窗口尺寸 面板按空间落在机器人旁边', () => {
  const expand = windowBlock('func standaloneExpandWindow(', '// standaloneCollapseWindow');
  assert.ok(expand.includes('standaloneExpandGuardUntil = time.Now().Add(standaloneExpandGuard)') && expand.includes('standaloneSetRobotDocked(false)'), '展开时设置焦点保护并展开贴边收起');
  assert.ok(expand.includes('work := monitorWorkAreaForRect(standaloneRobotRect)') && expand.includes('standalonePanelRectForRobot(standaloneRobotRect, width, height, dpi, work, standaloneRobotDockSide())'), '以机器人位置与空间算面板矩形');
  assert.ok(expand.includes('standalonePanelVisible = true') && expand.includes('standaloneWindowMode = standaloneModePanel') && expand.includes('setStandaloneToolWindow(panel, false)'), '展开时面板进入任务栏');
  assert.ok(expand.includes('procSetWindowPos.Call(panel, 0,') && expand.includes('swpNoZOrder|swpNoActivate|swpShowWindow') && expand.includes('showStandaloneWindow(panel)') && expand.includes('revealStandaloneWebView(panel, standalonePanelShow, &standalonePanelRevealed, "expand")'), '按算好的矩形摆放并显示面板窗口');
  assert.ok(expand.includes('saveStandalonePanelPosition(standaloneWindowProfile, standalonePanelRect)') && expand.includes('bringStandaloneWindowToFront(panel)') && expand.includes('standaloneApplyPresence()'), '记住面板位置并带到前台');
  const collapse = windowBlock('func standaloneCollapseWindow(', '// standaloneRobotWindowClick');
  assert.ok(collapse.includes('standalonePanelRect = windowScreenRect(panel)') && collapse.includes('saveStandaloneWindowSize(standaloneWindowProfile)') && collapse.includes('saveStandalonePanelPosition(standaloneWindowProfile, standalonePanelRect)'), '收起时保存面板最终尺寸与位置');
  assert.ok(collapse.includes('standalonePanelVisible = false') && collapse.includes('standaloneWindowMode = standaloneModeRobot') && collapse.includes('procShowWindow.Call(panel, swHide)') && collapse.includes('standaloneSetRobotDocked(false)') && collapse.includes('standaloneApplyPresence()'), '收起只隐藏面板窗口 机器人位置不变');
  assert.ok(GO_WINDOW.includes('func standalonePanelRectForRobot(') && GO_WINDOW.includes('standalonePanelFloorHeight') && GO_WINDOW.includes('clampRectWithinWork(x, y, width, height, work)'), '面板按机器人位置与可用空间落位');
  // 模式切换不改变任何窗口尺寸：面板尺寸只来自创建参数与系统拖拽
  assert.ok(!GO_WINDOW.includes('standaloneSwitchMode(') && !GO_WINDOW.includes('standaloneApplyWindowMode('), '不再有切换窗口尺寸的模式函数');
  const wndproc = windowBlock('func standaloneWndProc(', 'func installStandaloneWindowHook(');
  assert.ok(wndproc.includes('case wmSysCommand:') && wndproc.includes('if command == scMinimize {') && wndproc.includes('standaloneCollapseWindow()') && wndproc.includes('if command == scMaximize {\n\t\t\treturn 0'), '系统最小化转为收起为悬浮机器人 不响应最大化');
  assert.ok(wndproc.includes('case wmStandaloneBlurCheck:') && wndproc.includes('standaloneShouldCollapseOnBlur(standaloneWindowMode, standaloneTrayMenuOpen, standaloneForegroundIsSelf())'), '点击别处收起为机器人');
  const state = windowBlock('func standaloneWindowState(', '// standaloneSetRobotAutoDock');
  assert.ok(state.includes('"mode": standaloneWindowMode') && state.includes('"autoDock": standaloneRobotAutoDock') && state.includes('"docked": standaloneRobotDocked') && state.includes('"style": standaloneRobotStyle'), '页面启动时读到形态 自动贴边 贴边收起与外观');
});

test('自动贴边由启动器实现 默认关闭 鼠标离开 5 秒收成窄条 鼠标靠近展开', () => {
  assert.ok(/standaloneRobotDockIdle\s+= 5 \* time\.Second/.test(GO_WINDOW) && /standaloneRobotRevealMargin\s+= 12/.test(GO_WINDOW) && /standaloneRobotDockWidth\s+= 12/.test(GO_WINDOW));
  // 默认关闭：没写过开关状态时 load 返回 false
  const load = windowBlock('func loadStandaloneRobotAutoDock(', '// loadStandaloneRobotAnchor');
  assert.ok(load.includes('if !ok || !prefs.RobotAutoDockSet {') && load.includes('return false') && load.includes('return prefs.RobotAutoDock'), '自动贴边默认关闭 只有用户开启后才生效');
  const dock = windowBlock('func standaloneUpdateRobotDock(', '// standaloneRefreshPresence');
  assert.ok(dock.includes('if hwnd == 0 || standalonePanelVisible || !standaloneHostTracked || !standaloneHostActive {') && dock.includes('standaloneSetRobotDocked(false)'), '面板展开或宿主不在前台时取消收起');
  assert.ok(dock.includes('if !standaloneRobotAutoDock {') && dock.includes('time.Since(standaloneRobotLastActive) >= standaloneRobotDockIdle') && dock.includes('if near {') && dock.includes('standaloneSetRobotDocked(false)'), '闲置后收起 鼠标靠近展开');
  const setDocked = windowBlock('func standaloneSetRobotDocked(', '// standaloneUpdateRobotDock');
  assert.ok(setDocked.includes('standaloneSyncRobotWindowGeometry()') && setDocked.includes('standalonePushRobotState()') && setDocked.includes('standaloneRobotLastActive = time.Now()'), '收起状态同步小窗几何与页面');
  const sync = windowBlock('func standaloneSyncRobotWindowGeometry(', '// standaloneFollowHost');
  assert.ok(sync.includes('if standaloneRobotDocked {') && sync.includes('rect = standaloneRobotDockedRect(rect, windowDPI(hwnd), standaloneRobotAnchor.Side)') && sync.includes('procSetWindowPos.Call(hwnd, 0,'), '收起时机器人小窗缩成贴边窄条');
  const dockRect = windowBlock('func standaloneRobotDockedRect(', 'func windowDPI(');
  assert.ok(dockRect.includes('dockW := scaledStandaloneDimension(standaloneRobotDockWidth, dpi)') && dockRect.includes('return windowRect{Left: normal.Left, Top: normal.Top, Right: normal.Left + dockW, Bottom: normal.Bottom}') && dockRect.includes('return windowRect{Left: normal.Right - dockW, Top: normal.Top, Right: normal.Right, Bottom: normal.Bottom}'), '窄条贴着对应侧边缘');
  const autoDock = windowBlock('func standaloneSetRobotAutoDock(', '// standaloneSetRobotStyle');
  assert.ok(autoDock.includes('prefs.RobotAutoDock = enabled') && autoDock.includes('prefs.RobotAutoDockSet = true') && autoDock.includes('standaloneRobotAnchorFromWindow(standaloneRobotRect, anchorRect, windowDPI(hwnd), enabled)'), '开关落盘 开启后立即吸附到较近一侧');
  assert.ok(GO_WINDOW.includes('json:"robotAutoDock"') && GO_WINDOW.includes('_ = panelWV.Bind("wddSetRobotAutoDock", standaloneSetRobotAutoDock)'), '页面通过绑定写入开关');
});

test('托盘菜单只有打开面板与退出 左键打开面板 先把宿主带到前台', () => {
  assert.ok(GO_WINDOW.includes('type notifyIconData struct') && GO_WINDOW.includes('CbSize') && GO_WINDOW.includes('SzTip            [128]uint16'));
  const add = windowBlock('func standaloneAddTrayIcon(', 'func standaloneRemoveTrayIcon(');
  assert.ok(add.includes('data.CbSize = uint32(unsafe.Sizeof(data))') && add.includes('nimAdd') && add.includes('nifMessage | nifIcon | nifTip'), '托盘图标带回调 图标与提示');
  const remove = windowBlock('func standaloneRemoveTrayIcon(', 'func standaloneAppendTrayMenu(');
  assert.ok(remove.includes('nimDelete') && remove.includes('procDestroyIcon.Call(standaloneTrayIcon)'), '退出时移除托盘图标并释放句柄');
  const wndproc = windowBlock('func standaloneWndProc(', 'func installStandaloneWindowHook(');
  assert.ok(wndproc.includes('case standaloneTrayCallbackMsg:') && wndproc.includes('if isRobot {') && wndproc.includes('standaloneHandleTrayEvent(hwnd, lParam)'), '托盘回调挂在机器人小窗上');
  const beginClose = windowBlock('func standaloneBeginClose(', '// standaloneRequestQuit');
  assert.ok(wndproc.includes('case wmClose:') && wndproc.includes('standaloneBeginClose(hwnd)'), '关闭消息进入统一关闭流程');
  assert.ok(beginClose.includes('procKillTimer.Call(standaloneRobotHwnd, standalonePresenceTimerID)') && beginClose.includes('procUnhookWinEvent.Call(standaloneForegroundHook)') && beginClose.includes('standaloneRemoveTrayIcon(standaloneRobotHwnd)') && beginClose.includes('procPostMessageW.Call(other, wmClose, 0, 0)'), '关闭时停计时器 卸载钩子 移除托盘图标并通知另一个窗口一起关闭');
  const trayEvent = windowBlock('func standaloneHandleTrayEvent(', '// standaloneShowPanelFromTray');
  assert.ok(trayEvent.includes('case wmLButtonUp:') && trayEvent.includes('standaloneShowPanelFromTray()') && trayEvent.includes('case wmRButtonUp:') && trayEvent.includes('standaloneShowTrayMenu(hwnd)'), '左键打开面板 右键弹出菜单');
  const menu = windowBlock('func standaloneShowTrayMenu(', 'func standaloneHandleTrayEvent(');
  assert.ok(menu.includes('"打开面板"') && menu.includes('"退出"') && !menu.includes('"收起为悬浮机器人"') && !menu.includes('"隐藏到托盘"'), '托盘菜单去掉收起为悬浮机器人与隐藏到托盘');
  assert.ok(menu.includes('standaloneTrayMenuOpenPanel') && menu.includes('standaloneTrayMenuQuit') && !GO_WINDOW.includes('standaloneTrayMenuCollapse') && !GO_WINDOW.includes('standaloneTrayMenuHideToTray'), '托盘菜单只有打开面板与退出 隐藏到托盘由关闭按钮设置触发');
  assert.ok(menu.includes('standaloneTrayMenuOpen = true') && menu.includes('defer func() { standaloneTrayMenuOpen = false }()'), '托盘菜单弹出期间不误触发失焦收起');
  const show = windowBlock('func standaloneShowPanelFromTray(', '// standaloneWindowAction');
  assert.ok(show.indexOf('standaloneActivateHostWindow(standaloneWindowProfile)') >= 0 && show.indexOf('standaloneActivateHostWindow(standaloneWindowProfile)') < show.indexOf('standaloneExpandWindow()'), '从托盘或机器人打开面板先把对应宿主带到前台 再展开面板');
  const hostWindow = windowBlock('func standaloneHostWindowScore(', '// standaloneHostWindowUsable');
  assert.ok(hostWindow.includes('procEnumWindows.Call(standaloneHostEnumProc, 0)') && hostWindow.includes('procGetWindow.Call(hwnd, gwOwner)') && hostWindow.includes('standaloneHostProcessNames(profile)'), '按宿主进程名枚举顶层窗口找主窗口');
  const activateHost = windowBlock('func standaloneActivateHostWindow(', '// standaloneForegroundIsSelf');
  assert.ok(activateHost.includes('procShowWindow.Call(hwnd, swRestore)') && activateHost.includes('bringStandaloneWindowToFront(hwnd)'), '宿主最小化时先恢复再置前');
  const front = windowBlock('func bringStandaloneWindowToFront(', '// standaloneHostWindowScore');
  assert.ok(front.includes('procSetForegroundWindow.Call(hwnd)') && front.includes('procAttachThreadInput.Call(currentThread, foregroundThread, 1)') && front.includes('procAttachThreadInput.Call(currentThread, foregroundThread, 0)'), '前台锁限制时临时附加前台线程输入队列后置前并解除');
  assert.ok(GO_WINDOW.includes('registerStandaloneTaskbarCreatedMessage') && GO_WINDOW.includes('TaskbarCreated'));
  assert.ok(wndproc.includes('if standaloneTaskbarCreatedID != 0 && msg == uintptr(standaloneTaskbarCreatedID) {') && wndproc.includes('standaloneAddTrayIcon(standaloneRobotHwnd)'));
});

test('面板宽度默认 720 最小 520 高度最小 460 由系统边缘拖拽调整 宽高会记住', () => {
  assert.ok(/standaloneWindowWidth\s+= 720/.test(GO_WINDOW) && /standaloneMinWidth\s+= 520/.test(GO_WINDOW) && /standaloneMinHeight\s+= 460/.test(GO_WINDOW) && /standaloneTitlebarButtonCount\s+= 2/.test(GO_WINDOW) && /standaloneResizeBorder\s+= 6/.test(GO_WINDOW));
  const minTrack = windowBlock('func standalonePanelMinTrackSize(', 'func standaloneCallOriginal(');
  assert.ok(minTrack.includes('width := scaledStandaloneDimension(standaloneMinWidth, dpi)') && minTrack.includes('height := scaledStandaloneDimension(standaloneMinHeight, dpi)') && minTrack.includes('work := monitorWorkArea(hwnd)') && minTrack.includes('if workW > 0 && width > workW {') && minTrack.includes('if workH > 0 && height > workH {'), '最小尺寸按当前 DPI 换算并夹进工作区');
  const wndproc = windowBlock('func standaloneWndProc(', 'func installStandaloneWindowHook(');
  assert.ok(wndproc.includes('case wmGetMinMaxInfo:') && wndproc.includes('minW, minH := standalonePanelMinTrackSize(hwnd)') && wndproc.includes('info.MinTrackSize.X = minW') && wndproc.includes('info.MinTrackSize.Y = minH'), '最小尺寸交给系统拖拽缩放循环');
  assert.ok(wndproc.includes('case wmSize:') && wndproc.includes('standalonePanelVisible') && wndproc.includes('scheduleStandaloneWindowSizeSave()'), '尺寸变化后防抖保存 面板隐藏时不覆盖');
  assert.ok(wndproc.includes('case wmExitSizeMove:') && wndproc.includes('saveStandaloneWindowSize(standaloneWindowProfile)') && wndproc.includes('saveStandalonePanelPosition(standaloneWindowProfile, standalonePanelRect)'), '系统拖动缩放结束保存最终尺寸与位置');
  const size = windowBlock('func saveStandaloneWindowSize(', '// scheduleStandaloneWindowSizeSave');
  assert.ok(size.includes('rect := windowScreenRect(hwnd)') && size.includes('cssValue(rect.Right-rect.Left, dpi)') && size.includes('cssValue(rect.Bottom-rect.Top, dpi)') && size.includes('saveWidth := width >= standaloneMinWidth && width <= 10000') && size.includes('saveHeight := height >= standaloneMinHeight && height <= 10000') && size.includes('prefs.Width = width') && size.includes('prefs.Height = height'), '保存面板宽度与高度（含标题栏） 过小值不落盘 两项分别校验');
  const save = windowBlock('func scheduleStandaloneWindowSizeSave(', '// saveStandalonePanelPosition');
  assert.ok(save.includes('time.AfterFunc(500*time.Millisecond') && save.includes('saveStandaloneWindowSize(standaloneWindowProfile)'), '防抖 500 毫秒后保存');
  const position = windowBlock('func saveStandalonePanelPosition(', '// standalonePanelSize');
  assert.ok(position.includes('prefs.PanelX = int(rect.Left)') && position.includes('prefs.PanelY = int(rect.Top)') && position.includes('prefs.PanelPlaced = true'), '保存面板左上角位置');
  assert.ok(GO_WINDOW.includes('json:"width"') && GO_WINDOW.includes('json:"height"') && GO_WINDOW.includes('savedStandaloneWindowSize(profile)'), '宽高落盘到 window-size.json');
  // 启动创建面板窗口时用记住的尺寸并先隐藏
  const launch = windowBlock('func runStandaloneAppWindow(');
  assert.ok(launch.includes('panelWidth, panelHeight := standalonePanelSize(profile, systemDPI, primaryWorkArea())') && launch.includes('Width:  uint(panelWidth)') && launch.includes('Height: uint(panelHeight)') && launch.includes('Hidden: true'), '按记住的尺寸创建面板窗口并先隐藏');
});
