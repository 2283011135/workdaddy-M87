'use strict';
// 二级界面统一返回：用量统计、会话连接图、自动化发现与设置共用左上角返回箭头。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..');
const injectSource = fs.readFileSync(path.join(scriptsDir, 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const pageSource = fs.readFileSync(path.join(scriptsDir, 'standalone-app.js'), 'utf8');

function sliceBetween(from, to, source = injectSource) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  assert.ok(start >= 0 && end > start, '源码切片失败: ' + from);
  return source.slice(start, end);
}

function loadBackButton() {
  const i18n = sliceBetween('var WBS_I18N_EN = {', 'function wbsIsBuiltinAutomation(');
  const sandbox = { document: { body: { getAttribute: () => null } }, WBS_LANGUAGE: 'zh' };
  vm.createContext(sandbox);
  vm.runInContext(i18n + '\n' + sliceBetween('  // 二级界面统一返回按钮', '  // 脱敏小眼睛'), sandbox);
  return sandbox;
}

test('共用返回按钮：嵌入模式显示叉号 独立应用整页显示左上角箭头并译作返回面板', () => {
  const api = loadBackButton();
  const html = api.wbsSubBackButton('data-test-close');
  assert.match(html, /^<button class="wbs-sub-back" type="button" data-test-close title="关闭" aria-label="关闭">/);
  assert.match(html, /<svg class="wbs-sub-arrow" viewBox="0 0 16 16"[^>]*><path d="M10 3\.2 5\.2 8l4\.8 4\.8"\/><\/svg>/);
  assert.match(html, /<svg class="wbs-sub-close" viewBox="0 0 16 16"[^>]*><path d="M4 4l8 8M12 4l-8 8"\/><\/svg>/);

  const buttons = [{ setAttribute(k, v) { this[k] = v; } }];
  api.document.body.getAttribute = () => null;
  const scope = { querySelectorAll: () => buttons };
  api.wbsSubBackApply(scope);
  assert.equal(buttons[0].title, undefined, '嵌入模式不改按钮提示');

  api.document.body.getAttribute = (name) => (name === 'data-wdd-standalone' ? '1' : null);
  api.wbsSubBackApply(scope);
  assert.equal(buttons[0].title, '返回面板');
  assert.equal(buttons[0]['aria-label'], '返回面板');

  api.WBS_LANGUAGE = 'en';
  assert.match(api.wbsSubBackButton('data-test-close'), /title="Close" aria-label="Close"/);
  api.wbsSubBackApply(scope);
  assert.equal(buttons[0].title, 'Back to dashboard');

  const css = sliceBetween("    '.wbs-sub-back{", "    '#wbs-token-stats-modal .wbs-usage-head-actions");
  assert.ok(css.includes('.wbs-sub-back .wbs-sub-close{display:block}') && css.includes('.wbs-sub-back .wbs-sub-arrow{display:none}'));
  assert.ok(css.includes('body[data-wdd-standalone="1"] .wbs-sub-back .wbs-sub-close{display:none}') && css.includes('body[data-wdd-standalone="1"] .wbs-sub-back .wbs-sub-arrow{display:block}'));

  const i18n = sliceBetween('var WBS_I18N_EN = {', 'function wbsIsBuiltinAutomation(');
  const sb = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array };
  vm.createContext(sb);
  vm.runInContext(i18n, sb);
  assert.equal(sb.wbsTranslateString('返回面板', 'en'), 'Back to dashboard');
});

test('四个二级界面共用返回按钮且返回按钮位于头部最左侧', () => {
  const usage = sliceBetween('    function onTokenStats() {', '      function closeStats() {');
  assert.ok(usage.includes("'<div class=\"wbs-usage-head-left\">' +\n        wbsSubBackButton('data-token-close') +"), '用量统计头部首项为返回按钮');
  assert.ok(usage.includes('wbsSubBackApply(mask);'), '用量统计应用独立应用返回提示');

  const conn = sliceBetween('      mask.innerHTML =\n        \'<div class="wbs-modal wbs-conn-modal"', '      var canvas = mask.querySelector(\'#wbs-conn-canvas\');');
  assert.ok(conn.includes("'<div class=\"wbs-conn-head\">' +\n        wbsSubBackButton('id=\"wbs-conn-x\"') +"), '会话连接图头部首项为返回按钮 保留既有 id');
  assert.ok(!conn.includes('wbs-conn-x" type="button"'), '不再有右上角叉号按钮');
  const connInit = sliceBetween('      document.body.appendChild(mask);\n      wbsSubBackApply(mask);', '      mask.addEventListener(\'contextmenu\'');
  assert.ok(connInit.includes('wbsSubBackApply(mask);'), '连接图应用独立应用返回提示');

  const discovery = sliceBetween('      function showAutomationDiscovery() {', "        var search = mask.querySelector('.wbs-auto-discovery-search');");
  assert.ok(discovery.includes('<div class="wbs-auto-modal-head">\' + wbsSubBackButton(\'data-auto-close\') + \'<div><div class="wbs-modal-title"'), '自动化发现头部首项为返回按钮');
  assert.ok(discovery.includes('wbsSubBackApply(mask);'), '自动化发现应用独立应用返回提示');
  assert.ok(!discovery.includes('class="wbs-auto-modal-close" type="button" data-auto-close'), '自动化发现不再有右上角叉号');

  const settings = sliceBetween('    function openAccountOrderModal()', '    function setupCreditSummary()');
  assert.ok(settings.includes("'<div class=\"wbs-account-order-head\">' + wbsSubBackButton('data-order-close') +"), '设置头部首项为返回按钮');
  assert.ok(settings.includes('wbsSubBackApply(mask);'), '设置应用独立应用返回提示');
  assert.ok(!settings.includes('class="wbs-account-order-close"'), '设置不再有右上角叉号');

  const guide = sliceBetween('      function showAutomationDiscoveryGuide() {', '      function showAutomationDiscovery() {');
  assert.ok(guide.includes("wbs-auto-modal-head\">' + wbsSubBackButton('data-auto-close') + '<div class=\"wbs-modal-title\""), '提交公开任务引导页头部首项为返回按钮');
  assert.ok(guide.includes('wbsSubBackApply(mask);'), '引导页应用独立应用返回提示');
  assert.ok(!guide.includes('class="wbs-auto-modal-close" type="button" data-auto-close'), '引导页不再有右上角叉号');

  assert.ok(!injectSource.includes('wbs-usage-back') && !injectSource.includes('us-icon-back') && !injectSource.includes('class="wbs-conn-x"'), '旧的三套独立关闭按钮样式已收敛');
});

test('用量统计初始化不引用已删除的局部变量 且返回按钮获得焦点', () => {
  const init = sliceBetween('      root.appendChild(mask);', '      function usageDays(kind) {');
  let standalone = false;
  let closed = 0;
  let focused = 0;
  let clickHandler = null;
  const backButton = { focus() { focused++; } };
  const refreshButton = { addEventListener() {} };
  const mask = {
    isConnected: true,
    classList: { toggle() {} },
    querySelector(selector) {
      if (selector === '[data-token-close]') return backButton;
      if (selector === '.wbs-token-stats-body') return {};
      if (selector === '[data-usage-refresh]') return refreshButton;
      return null;
    },
    querySelectorAll() { return []; },
    remove() { closed++; },
    addEventListener(name, handler) { if (name === 'click') clickHandler = handler; },
  };
  const sandbox = {
    document: { body: { getAttribute: (name) => (standalone && name === 'data-wdd-standalone' ? '1' : null) }, activeElement: null },
    root: { appendChild() {} },
    mask,
    wbsSubBackApply: () => {},
    usageThemeDark: () => true,
    creditHeatTimer: null, creditReadSerial: 0, firstLoadTimer: null, usageEnvTimer: null,
    usageEnvObservers: [], tokenReadSerial: 0, usDetailSync: {}, usageInsightsSerial: 0,
    usageInsightsPromise: null, hideUsTooltip() {}, registerDisposer() {},
    usageStatsIconsOfflineMode: () => true, usageStatsSeedIconsFromWindow() {}, usageStatsRefreshIconSlots() {},
    api: () => Promise.resolve({}), usageStatsIconCatalog: {}, usageStatsSetIconCatalog: () => false,
    tokenYearStats: null, usCreditMergedRows: () => [],
    refreshModelIcons() {}, loadUsageInsights() {}, loadCredits() {}, load() {},
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(init, sandbox);
  assert.equal(focused, 1, '打开用量统计后返回按钮获得焦点');
  assert.equal(typeof clickHandler, 'function');

  clickHandler({ stopPropagation() {}, target: mask });
  assert.equal(closed, 1, '嵌入模式点遮罩关闭');
  standalone = true;
  vm.runInContext(init, sandbox);
  assert.equal(focused, 2, '独立应用打开后返回按钮同样获得焦点');
  clickHandler({ stopPropagation() {}, target: mask });
  assert.equal(closed, 1, '独立应用整页模式点遮罩不关闭');
});

test('独立应用二级界面均整页铺满并让出标题栏', () => {
  const titlebar = sliceBetween('html.wdd-native-titlebar body[data-wdd-standalone="1"] #wbs-token-stats-modal', '{top:36px !important}', pageSource);
  for (const id of ['wbs-token-stats-modal', 'wbs-conn-graph', 'wbs-auto-discovery-mask', 'wbs-auto-discovery-guide', 'wbs-account-order-mask']) {
    assert.ok(pageSource.includes('body[data-wdd-standalone="1"] #' + id), '独立应用整页样式缺少 ' + id);
    assert.ok(titlebar.includes('#' + id), '标题栏让位缺少 ' + id);
  }
});
