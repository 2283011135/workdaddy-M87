'use strict';

// 模型限流悬浮开关与限流变更实时通知账号页：开关读取/悬浮与点击行为/保存与导入导出/长轮询与上报通知。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const lib = require('../lib.js');

const root = path.join(__dirname, '..');
const readSource = (name) => fs.readFileSync(path.join(root, name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const injectSource = readSource('inject.js');
const daemonSource = readSource('daemon.js');

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, '切片锚点缺失: ' + startMarker.slice(0, 50));
  return source.slice(start, end);
}

function stubNode(extra = {}) {
  const listeners = {};
  const attrs = {};
  return Object.assign({
    nodeType: 1, classList: { contains: (name) => name === 'wbs-health-model-limit' },
    attrs, isConnected: true, hidden: false,
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return attrs[k] !== undefined ? attrs[k] : null; },
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    fire(type, event = {}) { (listeners[type] || []).forEach((fn) => fn(event)); },
    querySelector: () => null, querySelectorAll: () => [],
    closest: () => null, matches: () => false, remove() {}, focus() {},
  }, extra);
}

function makeHoverSandbox(initialStore = {}) {
  const store = Object.assign({}, initialStore);
  const popoverCalls = [];
  const popover = stubNode({ hidden: true });
  let cards = [];
  const summaryBtn = stubNode({ getAttribute: (k) => (k === 'data-act' ? 'model-rate-limit-summary' : null) });
  summaryBtn.setAttribute('data-act', 'model-rate-limit-summary');
  const accountsPane = stubNode({
    querySelector: (sel) => (sel === '[data-act="model-rate-limit-summary"]' ? summaryBtn : null),
    querySelectorAll: (sel) => (sel === '.wbs-card' ? cards : []),
  });
  const sandbox = {
    String, Number, Array, Object, Boolean, setTimeout, clearTimeout, console,
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
    },
    store, popover, popoverCalls, accountsPane, summaryBtn,
    setCards: (next) => { cards = next; },
    WBS_MODEL_RATE_LIMIT_HOVER_KEY: 'workdaddy.account.modelRateLimitHover.workbuddy-cn',
    state: { accounts: [{ uid: 'u1', modelRateLimits: [{ modelId: 'glm-4.7' }] }], open: true, accountsRevision: 1 },
    accountsPaneEl: accountsPane,
    root: null,
  };
  sandbox.root = { querySelector: () => null, classList: { toggle() {} } };
  vm.createContext(sandbox);
  const hoverFn = sliceBetween(injectSource, 'function modelRateLimitHoverEnabled() {', 'var closeModelRateLimitHover = null;') +
    'var closeModelRateLimitHover = null;\nvar refreshModelRateLimitPopoverIfOpen = null;';
  vm.runInContext('var WBS_MODEL_RATE_LIMIT_HOVER_KEY = "workdaddy.account.modelRateLimitHover.workbuddy-cn";\n' + hoverFn, sandbox);
  return sandbox;
}

function runPopoverSetup(sandbox) {
  const body = sliceBetween(injectSource, '    function setupModelRateLimitPopover() {', '\n    function closeSecureTransferModal(mask) {');
  const disposers = [];
  const listeners = [];
  const globalStub = stubNode();
  Object.assign(sandbox, {
    document: globalStub, window: globalStub, statusPopover: sandbox.popover,
    listen: (target, type, fn) => { target.addEventListener(type, fn); listeners.push(fn); },
    ensureStatusPopover: () => sandbox.popover,
    showStatusPopover: (badge, html) => {
      sandbox.popover.hidden = false;
      sandbox.popoverCalls.push({ badge, html, hiddenAfter: false });
      return sandbox.popover;
    },
    hideStatusPopover: (owner) => {
      sandbox.popover.hidden = true;
      sandbox.popoverCalls.push({ hidden: true, owner });
    },
    modelRateLimitPopoverHtml: (account) => 'POPOVER-' + (account ? account.uid : 'none'),
    modelRateLimitSummaryPopoverHtml: () => 'SUMMARY',
    setBuildTimeout: (fn, ms) => setTimeout(fn, ms),
    registerDisposer: (fn) => disposers.push(fn),
  });
  vm.runInContext(body + '\nsetupModelRateLimitPopover();', sandbox);
  return { disposers, listeners };
}

function makeBadge(uid = 'u1') {
  const badge = stubNode({ parentNode: null });
  badge.setAttribute('data-uid', uid);
  return badge;
}

test('模型限流悬浮开关默认开启，显式 0 关闭，存储异常回退开启', () => {
  const sandbox = makeHoverSandbox();
  assert.equal(sandbox.modelRateLimitHoverEnabled(), true, '默认开启');
  sandbox.localStorage.setItem(sandbox.WBS_MODEL_RATE_LIMIT_HOVER_KEY, '0');
  assert.equal(sandbox.modelRateLimitHoverEnabled(), false);
  sandbox.localStorage.setItem(sandbox.WBS_MODEL_RATE_LIMIT_HOVER_KEY, '1');
  assert.equal(sandbox.modelRateLimitHoverEnabled(), true);
  sandbox.localStorage.getItem = () => { throw new Error('denied'); };
  assert.equal(sandbox.modelRateLimitHoverEnabled(), true, '隐私模式异常回退开启');
});

test('关闭悬浮开关后不弹悬浮层但保留点击固定，关闭动作收起已显示浮层并换绑新徽标', () => {
  const sandbox = makeHoverSandbox({ 'workdaddy.account.modelRateLimitHover.workbuddy-cn': '0' });
  runPopoverSetup(sandbox);
  const badge = makeBadge('u1');
  badge.classList = { contains: (name) => name === 'wbs-health-model-limit' };
  sandbox.accountsPane.fire('mouseover', { target: badge });
  assert.equal(sandbox.popoverCalls.length, 0, '关闭开关后鼠标悬浮不弹窗');
  sandbox.accountsPane.fire('focusin', { target: badge });
  assert.equal(sandbox.popoverCalls.length, 0, '关闭开关后键盘聚焦也不自动弹窗');

  sandbox.accountsPane.fire('click', { target: badge, preventDefault() {}, stopPropagation() {} });
  assert.equal(sandbox.popover.hidden, false, '关闭悬浮开关仍允许点击徽标固定查看');
  assert.equal(badge.getAttribute('aria-expanded'), 'true');

  sandbox.closeModelRateLimitHover();
  assert.equal(sandbox.popover.hidden, true, 'closeModelRateLimitHover 立即收起已显示浮层');
  assert.equal(badge.getAttribute('aria-expanded'), 'false');

  // 开启后悬浮弹出，随后局部刷新替换徽标 DOM，浮层重新绑定到新徽标
  sandbox.localStorage.setItem('workdaddy.account.modelRateLimitHover.workbuddy-cn', '1');
  sandbox.accountsPane.fire('mouseover', { target: badge });
  assert.equal(sandbox.popover.hidden, false);
  const nextBadge = makeBadge('u1');
  nextBadge.classList = { contains: (name) => name === 'wbs-health-model-limit' };
  const card = stubNode({
    getAttribute: (k) => (k === 'data-uid' ? 'u1' : null),
    querySelector: (sel) => (sel === '.wbs-health-model-limit' ? nextBadge : null),
  });
  sandbox.setCards([card]);
  badge.isConnected = false;
  sandbox.refreshModelRateLimitPopoverIfOpen();
  assert.equal(nextBadge.getAttribute('aria-expanded'), 'true', '卡片重绘后新徽标接管浮层展开态');
  assert.equal(badge.getAttribute('aria-expanded'), 'false');
  assert.equal(sandbox.popover.hidden, false);

  // 限流解除卡片徽标消失时关闭浮层
  nextBadge.isConnected = false;
  sandbox.setCards([]);
  sandbox.refreshModelRateLimitPopoverIfOpen();
  assert.equal(sandbox.popover.hidden, true, '限流徽标消失后自动收起孤儿浮层');
});

test('模型限流悬浮开关导出导入与白名单一致，导入 false 立即收起浮层', () => {
  const prefsCode = sliceBetween(injectSource, 'function readAccountExportPreferences() {', 'function accountExportScopeCopy(');
  let closed = 0;
  const store = {};
  const sandbox = {
    WBS_LANGUAGE: 'zh', WBS_ACCOUNT_MASK_KEY: 'mask',
    WBS_ACCOUNT_NOTE_HOVER_KEY: 'note', WBS_GROWTH_PLAN_HOVER_KEY: 'growth',
    WBS_CREDIT_DETAIL_HOVER_KEY: 'credit', WBS_TOKEN_DETAIL_HOVER_KEY: 'token',
    WBS_MODEL_RATE_LIMIT_HOVER_KEY: 'mrl',
    state: { mask: 0 }, localStorage: { setItem: (k, v) => { store[k] = String(v); } },
    accountMaskOn: () => false, accountNoteHoverEnabled: () => true, growthPlanHoverEnabled: () => true,
    creditDetailHoverEnabled: () => true, tokenDetailHoverEnabled: () => true,
    modelRateLimitHoverEnabled: () => sandbox.modelHoverOn,
    closeModelRateLimitHover: () => { closed++; },
    modelHoverOn: true,
  };
  vm.createContext(sandbox);
  vm.runInContext(prefsCode, sandbox);
  assert.equal(sandbox.readAccountExportPreferences().modelRateLimitHover, true);
  sandbox.modelHoverOn = false;
  assert.equal(sandbox.readAccountExportPreferences().modelRateLimitHover, false);
  sandbox.applyImportedSyncPreferences({ modelRateLimitHover: true });
  assert.equal(store.mrl, '1');
  assert.equal(closed, 0);
  sandbox.applyImportedSyncPreferences({ modelRateLimitHover: false });
  assert.equal(store.mrl, '0');
  assert.equal(closed, 1, '导入关闭偏好后立即收起已打开的模型限流浮层');

  assert.deepEqual(lib.normalizeSyncPreferences({ modelRateLimitHover: false, bad: 1 }), { modelRateLimitHover: false });
  assert.deepEqual(lib.normalizeSyncPreferences({ modelRateLimitHover: '0' }), {});
});

test('设置二级页展示模型限流开关并在切换时立即落盘收起浮层 无需保存按钮', async () => {
  const modalSource = sliceBetween(injectSource, 'function openAccountOrderModal()', 'function setupCreditSummary()');
  assert.ok(!modalSource.includes('data-order-save') && !modalSource.includes('data-order-cancel'), '设置页无保存取消按钮');
  const nodes = {};
  const saved = {};
  let closed = 0;
  function makeEl(tag, cls) {
    const listeners = {};
    const attrs = {};
    return {
      tagName: String(tag).toUpperCase(), className: cls || '', id: '', innerHTML: '',
      hidden: false, checked: false, disabled: false, textContent: '', isConnected: true, style: {},
      addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
      fire(type, ev = {}) { return Promise.all((listeners[type] || []).map((fn) => fn(ev))); },
      remove() { this.isConnected = false; }, focus() {},
      setAttribute(k, v) { attrs[k] = String(v); }, getAttribute(k) { return k in attrs ? attrs[k] : null; },
      appendChild(node) { (this.children || (this.children = [])).push(node); },
      querySelector: (sel) => nodes[sel] || null,
      querySelectorAll: () => [],
    };
  }
  const closeSection = makeEl('section');
  closeSection.hidden = true;
  const closeBtn = makeEl('button');
  const toggleKeys = ['data-account-note-hover', 'data-growth-plan-hover', 'data-credit-detail-hover', 'data-token-detail-hover', 'data-model-rate-limit-hover'];
  toggleKeys.forEach((k) => { nodes['[' + k + ']'] = Object.assign(makeEl('input'), { checked: true }); });
  Object.assign(nodes, {
    '[data-close-action-settings]': closeSection, '[data-order-close]': closeBtn, '[role="alert"]': makeEl('div'),
  });
  const realMask = makeEl('div', 'wbs-modal-mask');
  realMask.querySelector = (sel) => (sel === '#wbs-account-order-mask' ? null : nodes[sel] || null);
  const elStub = (tag, cls) => (cls && cls.indexOf('wbs-modal-mask') === 0 ? realMask : makeEl(tag, cls));
  const rootEl = makeEl('div');
  const bodyEl = makeEl('body');
  const sandbox = {
    root: rootEl, panel: makeEl('div'), document: { activeElement: null, body: bodyEl, querySelector: () => null },
    window: { wddWindowAction: () => Promise.resolve({ ok: true, closeAction: 'tray' }) },
    el: elStub, applyI18n() {}, wbsSubBackApply() {}, wbsSubBackButton: () => '<button></button>',
    setupPersonaSettings: () => ({}),
    setupSettingsLanguage() {}, wireUsageAnalyticsSetting() {}, wireClientLaunchSettings() {},
    setupTokenRefreshSettings: () => ({ save: () => Promise.resolve() }),
    accountNoteHoverEnabled: () => true, growthPlanHoverEnabled: () => true,
    creditDetailHoverEnabled: () => true, tokenDetailHoverEnabled: () => true,
    modelRateLimitHoverEnabled: () => true, closeModelRateLimitHover: () => { closed++; },
    applyAccountNoteHoverState() {}, applyTokenHoverState() {}, closeAccountNotePopover() {},
    closeDailyProgressPopover() {}, hideCreditTooltip() {}, hideTokenTooltip() {}, refresh() {},
    localStorage: { setItem: (k, v) => { saved[k] = String(v); } },
    WBS_ACCOUNT_NOTE_HOVER_KEY: 'note', WBS_GROWTH_PLAN_HOVER_KEY: 'growth',
    WBS_CREDIT_DETAIL_HOVER_KEY: 'credit', WBS_TOKEN_DETAIL_HOVER_KEY: 'token',
    WBS_MODEL_RATE_LIMIT_HOVER_KEY: 'mrl',
    CAPS: {}, Promise, Array, Object, String, Error, PROFILE_ID: 'workbuddy-cn',
  };
  vm.createContext(sandbox);
  vm.runInContext(modalSource + '\nopenAccountOrderModal();', sandbox);
  assert.equal(bodyEl.children.length, 1, '独立设置页挂在 document.body 下全屏显示');
  assert.equal(realMask.getAttribute('data-wbs-panel-overlay'), '', '带面板外浮层标记');
  assert.equal(nodes['[data-model-rate-limit-hover]'].checked, true, '打开时回显开启状态');
  nodes['[data-model-rate-limit-hover]'].checked = false;
  closed = 0;
  await nodes['[data-model-rate-limit-hover]'].fire('change');
  assert.equal(saved.mrl, '0', '取消勾选立即写入本地偏好 0');
  assert.equal(closed, 1, '关闭偏好后立即收起已显示的限流浮层');
  assert.equal(realMask.isConnected, true, '切换后设置页保持打开不自动关闭');
  nodes['[data-model-rate-limit-hover]'].checked = true;
  await nodes['[data-model-rate-limit-hover]'].fire('change');
  assert.equal(saved.mrl, '1', '重新勾选立即写入本地偏好 1');
});

test('/api/accounts/watch 长轮询立即响应版本差异，并在 notifyAccountsUpdated 时即时唤醒', async (t) => {
  const notifyStart = daemonSource.indexOf('let accountsRevision = 1;');
  const notifyEnd = daemonSource.indexOf('return Promise.resolve();', notifyStart) + 'return Promise.resolve();'.length + 2;
  const notifyBlock = daemonSource.slice(notifyStart, notifyEnd);
  const watchStart = daemonSource.indexOf("if (req.method === 'GET' && p === '/api/accounts/watch') {");
  const watchEnd = daemonSource.lastIndexOf('\n  }', daemonSource.indexOf("if (req.method === 'GET' && p === '/api/accounts') {", watchStart)) + 4;
  const watchCode = daemonSource.slice(watchStart, watchEnd);
  const ctx = vm.createContext({ setTimeout, clearTimeout, Number, String, Object });
  vm.runInContext(notifyBlock + '\nthis.__watchRoute = function(req, res, p, url, json) {\n' + watchCode + '\n};', ctx);
  t.after(() => { vm.runInContext('for (const w of Array.from(accountsWatchWaiters)) w();', ctx); });

  let lastRes = null;
  function callWatch(query) {
    return new Promise((resolve) => {
      const res = lastRes = {
        writableEnded: false, destroyed: false,
        on(ev, fn) { if (ev === 'close') this.onClose = fn; },
      };
      ctx.__watchRoute({ method: 'GET' }, res, '/api/accounts/watch', new URL('http://127.0.0.1/api/accounts/watch?' + query), (r, status, body) => {
        res.writableEnded = true;
        resolve({ status, body, res });
      });
    });
  }
  const first = await callWatch('');
  assert.equal(first.status, 200);
  assert.equal(first.body.changed, false);
  assert.equal(first.body.revision, '1');

  const pending = callWatch('since=1&timeout=5000');
  await new Promise((r) => setImmediate(r));
  assert.equal(vm.runInContext('accountsWatchWaiters.size', ctx), 1, '挂起期间登记 waiter');
  vm.runInContext('notifyAccountsUpdated()', ctx);
  const pushed = await pending;
  assert.equal(pushed.body.changed, true, 'notifyAccountsUpdated 立即唤醒长轮询');
  assert.equal(pushed.body.revision, '2');
  assert.equal(vm.runInContext('accountsWatchWaiters.size', ctx), 0, '唤醒后清理 waiter');

  const mismatch = await callWatch('since=1');
  assert.equal(mismatch.body.changed, true, '客户端修订号落后时立即返回 changed');

  callWatch('since=2');
  await new Promise((r) => setImmediate(r));
  assert.equal(vm.runInContext('accountsWatchWaiters.size', ctx), 1);
  lastRes.onClose();
  assert.equal(vm.runInContext('accountsWatchWaiters.size', ctx), 0, '客户端断开连接时清理挂起 waiter');
});

test('POST /api/model-rate-limit 非重复限流落库触发通知，跨账号重复落库不通知', async () => {
  const start = daemonSource.indexOf("if (req.method === 'POST' && p === '/api/model-rate-limit') {");
  const endMarker = daemonSource.indexOf("if (req.method === 'POST' && p === '/api/model-rate-limit/clear') {", start);
  const code = daemonSource.slice(start, daemonSource.lastIndexOf('\n  }', endMarker) + 4);
  const state = { duplicate: false, saved: 0, notified: 0 };
  const ctx = vm.createContext({
    Number, String, Date, RegExp, Object, Array, Promise,
    MODEL_QUOTA_EXHAUST_REASON: 6004, MODEL_QUOTA_PERIOD_MS: 86400000,
    DATA_DIR: '/tmp', accountSwitchWatermark: 0,
    readBody: (req) => Promise.resolve(req.body),
    listAccounts: () => [{ uid: 'u1' }],
    json: (res, status, body) => ({ status, body }),
    log: () => {}, refreshAccountBilling: async () => {},
    saveModelQuotaEstimateForLimit: async () => {}, saveFreeQuotaRateLimitFromModel: async () => false,
    notifyAccountsUpdated: () => { state.notified++; },
    CREDIT_USAGE_STORE: {
      hasModelRateLimitElsewhere: async () => state.duplicate,
      saveModelRateLimit: async () => { state.saved++; },
    },
  });
  vm.runInContext('this.__postRoute = async function(req, res, p, json) {\n' + code + '\n};', ctx);
  const body = { uid: 'u1', modelId: 'glm-4.7', resetAt: Date.now() + 3600000, reasonCode: 6000 };
  await ctx.__postRoute({ method: 'POST', body }, {}, '/api/model-rate-limit', (r, status, payload) => ({ status, body: payload }));
  assert.equal(state.saved, 1);
  assert.equal(state.notified, 1, '模型限流上报落库立即通知账号页');

  state.duplicate = true;
  await ctx.__postRoute({ method: 'POST', body }, {}, '/api/model-rate-limit', (r, status, payload) => ({ status, body: payload }));
  assert.equal(state.saved, 1, '跨账号重复限流不重复写库');
  assert.equal(state.notified, 1, '跨账号重复上报不重复推送');
});
