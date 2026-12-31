'use strict';
// 用量统计加载转圈、设置入口改名与关闭窗口行为设置契约。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..');
const injectSource = fs.readFileSync(path.join(scriptsDir, 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const pageSource = fs.readFileSync(path.join(scriptsDir, 'standalone-app.js'), 'utf8');
const goWindow = fs.readFileSync(path.join(scriptsDir, 'windows-native', 'window.go'), 'utf8').replace(/\r\n/g, '\n');

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, '切片锚点缺失: ' + startMarker.slice(0, 40));
  return source.slice(start, end);
}

test('用量统计各异步阶段显示转圈而不是空白', () => {
  const init = sliceBetween(injectSource, '    function onTokenStats() {', '      function closeStats() {');
  assert.ok(init.includes('wbs-credit-sync-spinner'), '积分查询进度卡片带转圈');
  assert.ok(init.includes('<span hidden>首次加载时间较长 请等候</span>'), 'Token 慢加载提示保留');

  assert.ok(injectSource.includes('setCreditBusy(true, !quiet && !creditHasView);'), '积分首次加载显示进度遮罩 而不是空白隐藏内容');
  assert.ok(injectSource.includes("'<div class=\"wbs-token-stats-loading\" role=\"status\"><div class=\"wbs-token-stats-spinner\">"), 'Token 首次加载显示转圈');
  assert.ok(injectSource.includes('function usInsightLoadingHtml() {'), '洞察区统一转圈占位');
  const insightBlock = sliceBetween(injectSource, '      function usInsightLoadingHtml() {', '      // ---- 全年积分明细同步');
  assert.ok(insightBlock.includes('if (!usageInsights && !usageInsightsFailed)'), '洞察请求期间走转圈分支');
  assert.ok(insightBlock.includes('slot.innerHTML = usInsightLoadingHtml();'), '会话用量加载态转圈');
  assert.ok(insightBlock.includes('bodyEl.innerHTML = usInsightLoadingHtml();'), '工作区用量加载态转圈');
  assert.ok(insightBlock.includes('? usInsightLoadingHtml() : usHeroHtml(kind)'), '活跃足迹加载态转圈');
  assert.ok(insightBlock.includes('? usInsightLoadingHtml() : usPeakCardHtml(kind)'), '巅峰时刻加载态转圈');
  assert.ok(insightBlock.includes('? usInsightLoadingHtml() : usHourCardHtml(kind)'), '24 小时节律加载态转圈');

  const css = sliceBetween(injectSource, "    '#wbs-token-stats-modal .wbs-token-stats-spinner{", "    '@keyframes wbs-token-spin");
  assert.ok(css.includes('wbs-us-insight-loading') && css.includes('wbs-credit-sync-spinner'), '转圈样式覆盖洞察与积分卡片');
  assert.ok(css.includes('animation:wbs-token-spin .8s linear infinite'), '转圈动画复用同一关键帧');
});

test('账号设置入口与弹窗标题统一改为设置', () => {
  assert.ok(injectSource.includes('data-act="account-more" title="设置" aria-label="设置"'), '齿轮按钮改为设置');
  const modal = sliceBetween(injectSource, 'function openAccountOrderModal()', 'function setupCreditSummary()');
  assert.ok(modal.includes('id="wbs-account-order-title">设置</div>'), '弹窗标题改为设置');
  assert.ok(!modal.includes('id="wbs-account-order-title">账号设置'), '不再显示账号设置标题');
  const i18n = sliceBetween(injectSource, 'var WBS_I18N_EN = {', 'function wbsIsBuiltinAutomation');
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array };
  vm.createContext(sandbox);
  vm.runInContext(i18n, sandbox);
  assert.equal(sandbox.wbsTranslateString('设置', 'en'), 'Settings');
});

test('关闭窗口行为设置：退出程序或最小化到托盘 持久化并可从托盘恢复', () => {
  const modal = sliceBetween(injectSource, 'function openAccountOrderModal()', 'function setupCreditSummary()');
  assert.ok(modal.includes('data-close-action-settings hidden'), '设置弹窗包含关闭窗口分区 默认在嵌入模式隐藏');
  assert.ok(modal.includes('name="wbs-close-action" value="exit"') && modal.includes('wbs-theme-option active"><input type="radio" name="wbs-close-action" value="tray" checked'), '提供退出程序与最小化到托盘两档 默认高亮最小化到托盘');
  assert.ok(modal.includes("var isStandalone = typeof window.wddWindowAction === 'function';"), '按启动器绑定识别独立应用');
  assert.ok(modal.includes("isStandalone ? 'wbs-modal-mask wbs-usage-modal-mask' : 'wbs-modal-mask wbs-modal-mask-panel'"), '独立应用设置与用量统计同用整页遮罩 嵌入模式仍只覆盖面板');
  assert.ok(modal.includes('if (isStandalone && document.body) document.body.appendChild(mask);'), '独立应用设置与连接图一样挂在 body 下整页铺满');
  assert.ok(!modal.includes('data-order-save') && !modal.includes('data-order-cancel'), '设置改为即时生效 不再有保存与取消按钮');
  assert.ok(modal.includes("window.wddWindowAction('state').then(function (winState)"), '打开设置时按绑定返回的 Promise 读取启动器关闭行为');
  assert.ok(modal.includes("!winState.closeAction) return") === false && modal.includes("winState.closeAction === 'exit' ? 'exit' : 'tray'"), '旧启动器未返回 closeAction 时仍显示设置并默认托盘');
  assert.ok(modal.includes("label.classList.toggle('active', active)"), '分段单选按 active 类同步高亮 不只是勾 radio');
  assert.ok(modal.includes("window.wddWindowAction('set-close-action', input.value).catch(function () {})"), '切换关闭行为立即写回启动器偏好并处理异步失败');

  const i18n = sliceBetween(injectSource, 'var WBS_I18N_EN = {', 'function wbsIsBuiltinAutomation');
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array };
  vm.createContext(sandbox);
  vm.runInContext(i18n, sandbox);
  for (const value of ['关闭窗口', '点击关闭按钮时的行为', '关闭窗口行为', '退出程序', '最小化到托盘']) {
    const en = sandbox.wbsTranslateString(value, 'en');
    assert.ok(en && !/[\u4e00-\u9fff]/.test(en), '英文译文缺失: ' + value + ' -> ' + en);
  }

  assert.ok(pageSource.includes("close.addEventListener('click', function () { call('close'); });"), '关闭按钮仍统一走 wddWindowAction close');
  assert.ok(goWindow.includes('CloseAction string `json:"closeAction"`'), '关闭行为按产品持久化到 window-size.json');
  assert.ok(goWindow.includes('standaloneCloseExit = "exit"') && goWindow.includes('standaloneCloseTray = "tray"'), '提供退出程序与最小化到托盘两档');
  const closeAction = sliceBetween(goWindow, 'func standaloneCloseAction()', '// standaloneHideToTray');
  assert.ok(closeAction.includes('prefs.CloseAction == standaloneCloseExit') && closeAction.includes('return standaloneCloseTray'), '默认最小化到托盘 只有显式选择退出程序才退出');
  const action = sliceBetween(goWindow, 'func standaloneWindowAction(', '// standaloneWindowState');
  assert.ok(action.includes('if standaloneCloseAction() == standaloneCloseTray {') && action.includes('standaloneHideToTray()'), '关闭按钮按设置分流到托盘');
  assert.ok(action.includes('case "set-close-action":') && action.includes('prefs.CloseAction = payload[0]'), '设置弹窗可写入关闭行为');
  const state = sliceBetween(goWindow, 'func standaloneWindowState()', '// standaloneSetRobotAutoDock');
  assert.ok(state.includes('"closeAction": standaloneCloseAction()'), '页面可读取当前关闭行为');
  const quit = sliceBetween(goWindow, 'func standaloneRequestQuit()', '// standaloneHandleDpiChanged');
  assert.ok(quit.includes('standaloneQuitRequested = true'), '托盘退出或宿主退出时标记主动退出 不被关闭偏好再次收进托盘');
  const wndproc = sliceBetween(goWindow, 'func standaloneWndProc(', 'func installStandaloneWindowHook(');
  assert.ok(wndproc.includes('!standaloneClosing && !standaloneQuitRequested && standaloneCloseAction() == standaloneCloseTray') && wndproc.includes('standaloneHideToTray()\n\t\t\treturn 0'), '系统关闭入口也按同一设置分流');
  assert.ok(goWindow.includes('if standaloneMinimizedToTray {\n\t\treturn false\n\t}'), '最小化到托盘后连机器人一起隐藏');
  assert.ok(goWindow.includes('standaloneMinimizedToTray = false\n\t// 先把对应宿主窗口带到前台'), '托盘打开面板时清除托盘状态并恢复');
  assert.ok(goWindow.includes('standaloneMinimizedToTray = true\n\tstandaloneWindowMode = standaloneModeRobot'), '隐藏到托盘保存几何并隐藏面板与机器人');
});

test('设置弹窗在独立应用下整页覆盖页签 且旧启动器未返回关闭偏好时仍显示并默认托盘', async () => {
  const modalSource = sliceBetween(injectSource, 'function openAccountOrderModal()', 'function setupCreditSummary()');
  function makeSandbox(standalone, winState = { ok: true }) {
    const nodes = {};
    const radios = {};
    function stubEl(tag, className) {
      const classes = new Set((className || '').split(/\s+/).filter(Boolean));
      return {
        tagName: tag.toUpperCase(), className: className || '', id: '', innerHTML: '',
        hidden: false, checked: false, disabled: false, textContent: '', isConnected: true,
        style: {}, listeners: {}, children: [],
        classList: {
          toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
          contains(name) { return classes.has(name); },
        },
        addEventListener() {}, remove() { this.isConnected = false; }, focus() {},
        setAttribute() {}, appendChild(node) { this.children.push(node); },
        querySelector(selector) { return selector === '#wbs-account-order-mask' ? null : (nodes[selector] || null); },
        querySelectorAll(selector) { return selector === 'input[name="wbs-close-action"]' ? [radios.exit, radios.tray] : []; },
      };
    }
    const closeSection = stubEl('section');
    closeSection.hidden = true;
    const labels = { exit: stubEl('label', 'wbs-theme-opt'), tray: stubEl('label', 'wbs-theme-opt active') };
    radios.exit = Object.assign(stubEl('input'), { value: 'exit', closest: () => labels.exit });
    radios.tray = Object.assign(stubEl('input'), { value: 'tray', checked: true, closest: () => labels.tray });
    const saveBtn = stubEl('button');
    const cancelBtn = stubEl('button');
    const closeBtn = stubEl('button');
    const alertEl = stubEl('div');
    const toggles = ['data-account-note-hover', 'data-growth-plan-hover', 'data-credit-detail-hover', 'data-token-detail-hover', 'data-model-rate-limit-hover']
      .reduce((acc, key) => { acc[key] = stubEl('input'); return acc; }, {});
    Object.assign(nodes, {
      '[data-close-action-settings]': closeSection,
      '[name="wbs-close-action"][value="exit"]': radios.exit,
      '[name="wbs-close-action"][value="tray"]': radios.tray,
      '[name="wbs-close-action"]:checked': radios.tray,
      '[data-order-save]': saveBtn,
      '[data-order-cancel]': cancelBtn,
      '[data-order-close]': closeBtn,
      '[role="alert"]': alertEl,
      ...Object.fromEntries(Object.entries(toggles).map(([key, node]) => ['[' + key + ']', node])),
    });
    const root = stubEl('div');
    const panel = stubEl('div');
    const bodyEl = stubEl('body');
    const calls = [];
    const sandbox = {
      root, panel, document: { activeElement: null, body: bodyEl, querySelector: () => null },
      window: standalone ? {
        wddWindowAction(...args) { calls.push(args); return Promise.resolve(winState); },
      } : {},
      el: stubEl,
      applyI18n() {}, wbsSubBackApply() {}, wbsSubBackButton: () => '<button class="wbs-sub-back"></button>',
      setupPersonaSettings() { return { save: () => Promise.resolve() }; },
      setupSettingsLanguage() {}, wireUsageAnalyticsSetting() {}, wireClientLaunchSettings() {},
      setupTokenRefreshSettings() { return { save: () => Promise.resolve() }; },
      accountNoteHoverEnabled: () => true, growthPlanHoverEnabled: () => true,
      creditDetailHoverEnabled: () => true, tokenDetailHoverEnabled: () => true,
      modelRateLimitHoverEnabled: () => true, closeModelRateLimitHover() {},
      applyAccountNoteHoverState() {}, applyTokenHoverState() {},
      closeAccountNotePopover() {}, closeDailyProgressPopover() {},
      hideCreditTooltip() {}, hideTokenTooltip() {}, refresh() {},
      localStorage: { setItem() {} },
      CAPS: {}, Promise, Array, Object, String, Error, PROFILE_ID: 'workbuddy-cn',
    };
    vm.createContext(sandbox);
    vm.runInContext(modalSource + '\nopenAccountOrderModal();', sandbox);
    return { root, panel, bodyEl, closeSection, radios, labels, calls, nodes };
  }

  const standalone = makeSandbox(true);
  await Promise.resolve();
  assert.equal(standalone.bodyEl.children.length, 1, '独立应用设置挂在 body 下铺满整窗');
  assert.equal(standalone.root.children.length, 0);
  assert.equal(standalone.panel.children.length, 0);
  assert.ok(standalone.bodyEl.children[0].className.includes('wbs-usage-modal-mask'), '独立应用设置用整页遮罩类');
  assert.equal(standalone.closeSection.hidden, false, '旧启动器未返回 closeAction 也显示关闭窗口设置');
  assert.equal(standalone.radios.tray.checked, true, '默认选中最小化到托盘');
  assert.equal(standalone.labels.tray.classList.contains('active'), true, '默认高亮最小化到托盘');
  assert.equal(standalone.labels.exit.classList.contains('active'), false, '退出程序不高亮');
  assert.deepEqual(standalone.calls, [['state']]);

  const explicitExit = makeSandbox(true, { ok: true, closeAction: 'exit' });
  await Promise.resolve();
  assert.equal(explicitExit.radios.exit.checked, true);
  assert.equal(explicitExit.labels.exit.classList.contains('active'), true, '已保存退出程序时高亮退出程序');
  assert.equal(explicitExit.labels.tray.classList.contains('active'), false);

  const embedded = makeSandbox(false);
  assert.equal(embedded.panel.children.length, 1, '嵌入模式仍挂在面板容器内');
  assert.equal(embedded.root.children.length, 0);
  assert.ok(embedded.panel.children[0].className.includes('wbs-modal-mask-panel'));
  assert.equal(embedded.closeSection.hidden, true, '嵌入模式不显示依赖启动器的设置');
});

test('标题栏窗口操作只传动作名兼容单参绑定 启动错误横幅可点击关闭', () => {
  const { renderStandaloneApp } = require(path.join(scriptsDir, 'standalone-app.js'));
  const html = renderStandaloneApp({ script: 'window.__panelMarker = 1;', appName: 'WorkDaddy', version: '5.2.0.24', profileName: 'WorkBuddy' });
  const bootStart = html.indexOf('<pre id="wdd-boot-log"');
  const bootEnd = html.indexOf('</script>', bootStart);
  const titleStart = html.indexOf('  // 自绘标题栏按钮：', bootEnd);
  const titleEnd = html.indexOf('</script>', titleStart);
  assert.ok(bootStart > 0 && bootEnd > bootStart && titleStart > bootEnd && titleEnd > titleStart);
  const bootScript = html.slice(html.indexOf('<script>', bootStart) + 8, bootEnd);
  const titleScriptStart = html.lastIndexOf('<script>', titleStart);
  assert.ok(titleScriptStart > bootEnd);
  const titleScript = html.slice(titleScriptStart + 8, titleEnd);

  function stubEl() {
    const listeners = {};
    return {
      style: {}, textContent: '',
      addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
      fire(type, event) { (listeners[type] || []).forEach((fn) => fn(event)); },
      setPointerCapture() {},
    };
  }
  const box = stubEl(), bar = stubEl(), edges = stubEl(), minBtn = stubEl(), closeBtn = stubEl();
  const elements = { 'wdd-boot-log': box, 'wdd-titlebar': bar, 'wdd-resize-edges': edges, 'wdd-tb-min': minBtn, 'wdd-tb-close': closeBtn };
  const winListeners = {};
  const calls = [];
  const sandbox = {
    document: { getElementById: (id) => elements[id] || null },
    window: {
      addEventListener(type, fn) { (winListeners[type] || (winListeners[type] = [])).push(fn); },
      // 模拟 webview2 callbinding 对非变参单参 Go 函数的严格实参数量校验
      wddWindowAction(...args) {
        calls.push(args);
        if (args.length !== 1) return Promise.reject(new Error('function arguments mismatch'));
        return Promise.resolve({ ok: true });
      },
    },
    String, Promise, Math, Error,
  };
  vm.createContext(sandbox);
  vm.runInContext(`${bootScript}\n${titleScript}`, sandbox);

  closeBtn.fire('click', {});
  minBtn.fire('click', {});
  bar.fire('pointerdown', { button: 0, pointerId: 1, screenX: 10, screenY: 10 });
  bar.fire('pointermove', { pointerId: 1, screenX: 30, screenY: 10 });
  edges.fire('pointerdown', { button: 0, target: { closest: () => ({ getAttribute: () => 'right' }) }, preventDefault() {} });
  assert.deepEqual(calls.map((args) => [args.length, args[0]]), [
    [1, 'close'], [1, 'minimize'], [1, 'drag'], [1, 'resize-right'],
  ], '所有窗口操作只传动作名 兼容单参绑定避免 function arguments mismatch');
  return Promise.resolve().then(() => {
    assert.notEqual(box.style.display, 'block', '绑定拒绝已被捕获 不弹 function arguments mismatch 红横幅');
    (winListeners.unhandledrejection || []).forEach((fn) => fn({ reason: 'function arguments mismatch' }));
  assert.equal(box.style.display, 'block');
  assert.ok(box.textContent.includes('function arguments mismatch'));
  box.fire('click', {});
  assert.equal(box.style.display, 'none', '红色错误横幅可点击关闭');
  });
});
