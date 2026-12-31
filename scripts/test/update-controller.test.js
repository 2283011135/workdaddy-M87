'use strict';

// 前端更新控制器：单例轮询、一键安装、按服务端计划渲染、成功判定、自动降级与重开恢复。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const inject = fs.readFileSync(path.join(root, 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
function slice(source, start, end) {
  const i = source.indexOf(start);
  const j = source.indexOf(end, i + start.length);
  assert.ok(i >= 0 && j > i, '切片边界必须存在: ' + start);
  return source.slice(i, j);
}
const updateSrc = slice(inject, 'function formatUpdateDate(value) {', 'function syncWallpaperCardVisibility(themeId) {');

function makeEl() {
  const set = new Set();
  return { style: {}, textContent: '', innerHTML: '', disabled: false, onclick: null, dataset: {}, className: '',
    classList: { add: (n) => set.add(n), remove: (n) => set.delete(n), contains: (n) => set.has(n),
      toggle: (n, on) => (on === undefined ? (set.has(n) ? set.delete(n) : set.add(n)) : (on ? set.add(n) : set.delete(n))) } };
}
function makeProg() {
  const prog = { style: { display: 'none' }, _wbsLastLog: '', _wbsInstallReadyShown: false, childNodes: [], firstChild: null, scrollTop: 0, scrollHeight: 0, textContent: '', _html: '',
    appendChild(node) { this.childNodes.push(node); this.firstChild = this.childNodes[0] || null; },
    removeChild(node) { const i = this.childNodes.indexOf(node); if (i >= 0) this.childNodes.splice(i, 1); this.firstChild = this.childNodes[0] || null; } };
  Object.defineProperty(prog, 'innerHTML', { get() { return prog._html; }, set(v) { prog._html = v; prog.childNodes = []; prog.firstChild = null; prog._wbsLastLog = ''; } });
  return prog;
}
function makeUi() {
  const els = { card: makeEl(), status: makeEl(), title: makeEl(), notes: makeEl(), btn: makeEl(), prog: makeProg(), bar: makeEl(), fill: makeEl(), manual: makeEl(), checkBtn: makeEl() };
  els.bar.querySelector = (sel) => (sel === '#wbs-update-bar-fill' ? els.fill : null);
  els.card.querySelector = (sel) => (sel === '#wbs-update-bar' ? els.bar : (sel === '#wbs-update-bar-fill' ? els.fill : null));
  const tab = { classList: makeEl().classList };
  const map = { '#wbs-update-card': els.card, '#wbs-update-check-status': els.status, '#wbs-update-check-btn': els.checkBtn, '#wbs-update-title': els.title,
    '#wbs-update-notes': els.notes, '#wbs-update-btn': els.btn, '#wbs-update-progress': els.prog, '#wbs-update-bar': els.bar, '#wbs-update-bar-fill': els.fill, '#wbs-update-manual-btn': els.manual };
  const aboutPane = { dataset: { built: '1' }, querySelector: (sel) => map[sel] || null };
  return { els, tab, aboutPane, root: { querySelector: (sel) => (sel === '.wbs-tab[data-tab="about"]' ? tab : null) } };
}

function createSandbox(options) {
  options = options || {};
  const ui = makeUi();
  const state = { apiCalls: [], toasts: [], intervals: new Map(), nextId: 1, localStorageGets: 0, storage: new Map() };
  let apiImpl = options.api || (() => Promise.resolve({ ok: true }));
  const sandbox = {
    aboutPane: ui.aboutPane, root: ui.root, WBS_PLATFORM: options.platform || 'win32', WBS_VERSION: '5.2.0.24', PROFILE_ID: 'workbuddy-cn', updateInProgress: false, URL, console,
    document: { createElement: () => ({ className: '', textContent: '' }), querySelector: () => null, addEventListener() {}, removeEventListener() {} },
    localStorage: { getItem(k) { state.localStorageGets += 1; return state.storage.has(k) ? state.storage.get(k) : null; }, setItem(k, v) { state.storage.set(k, String(v)); }, removeItem(k) { state.storage.delete(k); } },
    setInterval(fn, ms) { const id = state.nextId += 1; state.intervals.set(id, { fn, ms }); return id; },
    clearInterval(id) { state.intervals.delete(id); },
    setTimeout() { return 0; }, clearTimeout() {},
    api(endpoint, opts) { state.apiCalls.push({ endpoint, opts: opts || {} }); return apiImpl(endpoint, opts, state); },
    toast(message) { state.toasts.push(message); },
    esc: (v) => String(v == null ? '' : v), escAttr: (v) => String(v == null ? '' : v),
  };
  vm.createContext(sandbox);
  vm.runInContext(updateSrc + '\n' + [
    'this.updateFlow = updateFlow;', 'this.applyUpdateServerStatus = applyUpdateServerStatus;', 'this.renderUpdateAboutState = renderUpdateAboutState;',
    'this.hydrateUpdateAboutPane = hydrateUpdateAboutPane;', 'this.resumePendingUpdateCheck = resumePendingUpdateCheck;', 'this.checkForUpdate = checkForUpdate;',
    'this.startUpdate = startUpdate;', 'this.startConfirmedInstall = startConfirmedInstall;', 'this.showWindowsInstallReady = showWindowsInstallReady;',
    'this.pollUpdateProgress = pollUpdateProgress;', 'this.adoptBackgroundUpdateDownload = adoptBackgroundUpdateDownload;', 'this.retryUpdate = retryUpdate;',
    'this.updateStatusSucceeded = updateStatusSucceeded;', 'this.updateServiceReplaced = updateServiceReplaced;',
  ].join('\n'), sandbox);
  return { sandbox, ui, state,
    setApi(fn) { apiImpl = fn; },
    installCalls() { return state.apiCalls.filter((call) => call.endpoint === '/api/update-install'); },
    logs() { return ui.els.prog.childNodes.map((node) => node.textContent).join('\n'); },
    tick() { const entry = state.intervals.values().next().value; assert.ok(entry, '应当存在活跃轮询定时器'); entry.fn(); },
  };
}
async function flush(times) {
  for (let i = 0; i < (times || 8); i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}
function baseStatus(overrides) {
  return Object.assign({ ok: true, current: '5.2.0.24', version: '5.2.0.24', latest: '5.2.1.0', hasUpdate: true, status: 'idle', downloaded: false, verified: false, plan: null, installVerified: null }, overrides || {});
}
function planOf(overrides) {
  return Object.assign({ schema: 1, revision: 1, state: 'downloading', fromVersion: '5.2.0.24', fromBuildId: 'b1', targetVersion: '5.2.1.0', targetBuildId: 'b2', activeTierIndex: 0, tiers: ['delta', 'runtime', 'full'], failedTiers: [], installRequested: true, autoFallback: false, autoFallbackReason: '', attemptId: '', lastError: '', errorCode: '', createdAt: 'plan-1', updatedAt: '2026-12-30T00:00:00Z' }, overrides || {});
}

test('单例控制器：hydrate/重复点击/重开只保留一个轮询定时器且只 POST 一次 update-install', async () => {
  const ctx = createSandbox();
  const downloading = baseStatus({ status: 'downloading', progress: 35, totalBytes: 1000, downloadedBytes: 350, message: '正在下载安装包' });
  let resolveInstall = null;
  ctx.setApi((endpoint) => endpoint === '/api/update-status' ? Promise.resolve(downloading)
    : endpoint === '/api/update-install' ? new Promise((resolve) => { resolveInstall = resolve; }) : Promise.resolve({ ok: true }));
  await ctx.sandbox.hydrateUpdateAboutPane();
  await flush();
  assert.equal(ctx.state.intervals.size, 1, 'hydrate 后只有一个轮询定时器');
  assert.ok(ctx.sandbox.updateFlow.pollTimer, '定时器句柄必须挂在 updateFlow 上');
  assert.equal(ctx.sandbox.updateFlow.active, true);
  assert.equal(ctx.ui.els.btn.textContent, '立即更新', '下载中无活跃计划时按钮仍是立即更新');
  assert.equal(ctx.ui.els.btn.disabled, false, '下载中可点击');
  assert.equal(typeof ctx.ui.els.btn.onclick, 'function');

  ctx.ui.els.btn.onclick();
  assert.equal(ctx.installCalls().length, 1, '点击立即更新只 POST 一次 update-install');
  assert.equal(ctx.sandbox.updateFlow.requestPending, true, '请求期间 requestPending 防重入');
  assert.equal(ctx.ui.els.btn.disabled, true, '点击后按钮禁用');
  assert.equal(ctx.state.intervals.size, 1);
  ctx.sandbox.startUpdate();
  ctx.sandbox.startUpdate();
  await ctx.sandbox.hydrateUpdateAboutPane();
  await flush();
  assert.equal(ctx.installCalls().length, 1, '重入点击与 hydrate 不产生第二次安装请求');
  assert.equal(ctx.state.intervals.size, 1);

  resolveInstall({ ok: true, plan: planOf({ revision: 1, state: 'downloading', progress: 35 }) });
  await flush();
  assert.equal(ctx.sandbox.updateFlow.requestPending, false);
  assert.equal(ctx.sandbox.updateFlow.plan.state, 'downloading');
  assert.equal(ctx.sandbox.updateFlow.planRevision, 1);
  assert.equal(ctx.state.intervals.size, 1, '计划生效后保持单例轮询');
  assert.equal(ctx.ui.els.btn.disabled, true, '有活跃计划后按钮禁用');
  assert.match(ctx.ui.els.btn.textContent, /下载中/);
  ctx.sandbox.startUpdate();
  await flush();
  assert.equal(ctx.installCalls().length, 1, '活跃计划期间不能再次安装');
  assert.equal(ctx.state.intervals.size, 1);
});

test('按钮表：未下载/下载中/已校验/无更新/终态失败重试', async () => {
  const ctx = createSandbox();
  let resolveInstall = null;
  ctx.setApi((endpoint) => endpoint === '/api/update-check?force=1' ? Promise.resolve(baseStatus({ status: 'idle', downloaded: false }))
    : endpoint === '/api/update-install' ? new Promise((resolve) => { resolveInstall = resolve; }) : Promise.resolve({ ok: true }));
  ctx.sandbox.renderUpdateAboutState(baseStatus({ status: 'idle' }), true);
  assert.equal(ctx.ui.els.card.style.display, '');
  assert.equal(ctx.ui.els.btn.textContent, '立即更新');
  assert.equal(ctx.ui.els.btn.disabled, false);
  assert.equal(typeof ctx.ui.els.btn.onclick, 'function');
  assert.equal(ctx.ui.tab.classList.contains('wbs-tab-dot'), true);

  ctx.sandbox.renderUpdateAboutState(baseStatus({ status: 'downloading', progress: 42, totalBytes: 100, downloadedBytes: 42, message: '正在下载安装包' }), true);
  assert.equal(ctx.ui.els.btn.textContent, '立即更新', '后台下载中按钮仍可点击表示安装请求');
  assert.equal(ctx.ui.els.btn.disabled, false);
  assert.equal(ctx.ui.els.fill.style.width, '42%');
  assert.match(ctx.logs(), /正在下载安装包/);

  ctx.sandbox.renderUpdateAboutState(baseStatus({ status: 'idle', downloaded: true, verified: true, progress: 100 }), true);
  assert.equal(ctx.ui.els.btn.textContent, '立即更新');
  assert.equal(ctx.ui.els.btn.disabled, false);
  assert.equal(ctx.ui.els.fill.style.width, '100%');
  assert.match(ctx.logs(), /安装包已就绪 校验通过/);

  ctx.sandbox.renderUpdateAboutState(baseStatus({ current: '5.2.1.0', version: '5.2.1.0', latest: '5.2.1.0', hasUpdate: false }), true);
  assert.equal(ctx.ui.els.card.style.display, 'none', '无更新隐藏更新卡片');
  assert.equal(ctx.ui.tab.classList.contains('wbs-tab-dot'), false);
  assert.match(ctx.ui.els.status.textContent, /已是最新版本 v5\.2\.1\.0/);

  ctx.sandbox.renderUpdateAboutState(baseStatus({ plan: planOf({ revision: 7, state: 'terminal', errorCode: 'update-failed-restored', lastError: '' }) }), true);
  assert.equal(ctx.ui.els.title.textContent, '更新失败');
  assert.equal(ctx.ui.els.notes.textContent, '更新失败 已恢复到旧版本');
  assert.equal(ctx.ui.els.btn.textContent, '重试更新');
  assert.equal(ctx.ui.els.btn.disabled, false);
  assert.equal(typeof ctx.ui.els.btn.onclick, 'function');
  assert.equal(ctx.state.intervals.size, 0, '终态失败停止轮询');

  ctx.ui.els.btn.onclick();
  assert.equal(ctx.ui.els.btn.disabled, true, '重试期间按钮禁用防重入');
  ctx.sandbox.retryUpdate();
  await flush();
  const installCalls = ctx.installCalls();
  assert.equal(installCalls.length, 1, '重试只 POST 一次 update-install');
  const forceIndex = ctx.state.apiCalls.findIndex((call) => call.endpoint === '/api/update-check?force=1');
  const installIndex = ctx.state.apiCalls.findIndex((call) => call.endpoint === '/api/update-install');
  assert.ok(forceIndex >= 0 && forceIndex < installIndex, '重试先刷新检查再发起安装');
  assert.equal(installCalls[0].opts.method, 'POST');
  assert.equal(installCalls[0].opts.body, '{}', 'update-install 请求体为 {}');
  resolveInstall({ ok: true, plan: planOf({ revision: 1, state: 'downloading' }) });
  await flush();
  assert.equal(ctx.sandbox.updateFlow.requestPending, false);
  assert.equal(ctx.sandbox.updateFlow.plan.state, 'downloading');

  ctx.sandbox.renderUpdateAboutState(baseStatus({ plan: planOf({ revision: 8, state: 'terminal', errorCode: 'download-failed', lastError: '' }) }), true);
  assert.equal(ctx.ui.els.notes.textContent, '更新包下载或校验失败');
  ctx.sandbox.renderUpdateAboutState(baseStatus({ plan: planOf({ revision: 9, state: 'terminal', errorCode: '', manualRequired: true, lastError: '' }) }), true);
  assert.equal(ctx.ui.els.notes.textContent, '更新需要手动处理 请查看更新日志或手动下载安装包');
});

test('成功判定只认 plan.succeeded 或 installVerified，pid 变化与回滚旧版都不算成功', () => {
  const ctx = createSandbox();
  const activePlan = planOf({ revision: 3, state: 'applying', targetVersion: '6.0.0', targetBuildId: 'b2', attemptId: 'att1' });
  assert.equal(ctx.sandbox.updateStatusSucceeded(baseStatus({ version: '6.0.0', latest: '6.0.0', hasUpdate: false, plan: planOf({ state: 'succeeded', targetVersion: '6.0.0', targetBuildId: 'b2' }) }), planOf({ state: 'succeeded' })), true);
  assert.equal(ctx.sandbox.updateStatusSucceeded(baseStatus({ version: '6.0.0', latest: '6.0.0', hasUpdate: false, plan: activePlan,
    installVerified: { version: '6.0.0', targetVersion: '6.0.0', buildId: 'b2', at: '2026-12-30T00:00:00Z' } }), activePlan), true, 'installVerified 匹配目标版本与 buildId 才成功');
  const rollback = baseStatus({ version: '5.2.0.24', latest: '6.0.0', plan: activePlan, installVerified: { version: '5.2.0.24', targetVersion: '6.0.0', buildId: 'b1' } });
  assert.equal(ctx.sandbox.updateStatusSucceeded(rollback, activePlan), false, '回滚回旧版本不能算成功');
  assert.equal(ctx.sandbox.updateStatusSucceeded(baseStatus({ version: '6.0.0', plan: activePlan, installVerified: { version: '6.0.0', targetVersion: '6.0.0', buildId: '' } }), activePlan), false, '缺少 buildId 不算成功');
  assert.equal(ctx.sandbox.updateStatusSucceeded(baseStatus({ version: '6.0.0', plan: activePlan, installVerified: { version: '6.0.0', targetVersion: '5.9.9', buildId: 'b2' } }), activePlan), false, 'installVerified 目标版本与计划不匹配不算成功');
  assert.equal(ctx.sandbox.updateStatusSucceeded(baseStatus({ version: '6.0.0', plan: activePlan, installVerified: { version: '6.0.0', targetVersion: '6.0.0', buildId: 'b2' } }), planOf({ state: 'terminal', targetVersion: '6.0.0' })), false, '终态失败优先于旧成功凭据');

  const replacedStatus = baseStatus({ version: '5.2.0.24', latest: '6.0.0', pid: 222, startedAt: 222222, buildId: 'other', plan: activePlan });
  assert.equal(ctx.sandbox.updateServiceReplaced(replacedStatus, { pid: 111, startedAt: 111111, buildId: 'b1', version: '5.2.0.24' }), true, 'updateServiceReplaced 仅作重启过渡信号');
  assert.equal(ctx.sandbox.updateStatusSucceeded(replacedStatus, activePlan), false, '仅 pid/身份变化不能判成功');

  ctx.sandbox.applyUpdateServerStatus(baseStatus({ status: 'downloading', progress: 10, message: '正在下载安装包' }));
  assert.equal(ctx.state.intervals.size, 1);
  ctx.sandbox.applyUpdateServerStatus(replacedStatus);
  assert.equal(ctx.ui.els.title.textContent, '正在安装新版本 请不要退出', '身份变化后仍显示安装中');
  assert.equal(ctx.state.intervals.size, 1, '重启过渡期间轮询不停止');

  ctx.sandbox.applyUpdateServerStatus(baseStatus({ version: '6.0.0', current: '6.0.0', latest: '6.0.0', hasUpdate: false,
    plan: planOf({ revision: 6, state: 'succeeded', targetVersion: '6.0.0', targetBuildId: 'b2', attemptId: 'att1' }),
    installVerified: { version: '6.0.0', targetVersion: '6.0.0', buildId: 'b2', at: '2026-12-30T00:00:00Z' } }));
  assert.equal(ctx.state.intervals.size, 0, '服务端确认成功后才停止轮询');
  assert.equal(ctx.sandbox.updateFlow.active, false);
  assert.equal(ctx.ui.els.title.textContent, '更新完成');
  assert.equal(ctx.ui.els.status.textContent, '已是最新版本 v6.0.0');
  assert.equal(ctx.ui.els.btn.style.display, 'none');

  const ctx2 = createSandbox();
  ctx2.sandbox.applyUpdateServerStatus(baseStatus({ version: '6.0.0', current: '6.0.0', latest: '6.0.0', hasUpdate: false, plan: activePlan,
    installVerified: { version: '6.0.0', targetVersion: '6.0.0', buildId: 'b2' } }));
  assert.equal(ctx2.ui.els.title.textContent, '更新完成', 'installVerified 匹配时即使计划仍在 applying 也显示完成');
  assert.equal(ctx2.state.intervals.size, 0);
});

test('自动降级提示每计划一次，安装中固定提示存在，且不注册 beforeunload 或关闭拦截', () => {
  const ctx = createSandbox();
  const basePlan = planOf({ revision: 2, state: 'applying', attemptId: 'att1', createdAt: 'plan-fallback' });
  const installing = baseStatus({ status: 'installing', downloaded: true, verified: true, plan: basePlan, attemptId: 'att1', applyStage: 'copy', stageProgress: 65 });
  ctx.sandbox.applyUpdateServerStatus(installing);
  assert.equal(ctx.ui.els.title.textContent, '正在安装新版本 请不要退出');
  assert.equal(ctx.ui.els.btn.disabled, true);
  assert.equal(ctx.ui.els.btn.textContent, '安装中');
  assert.equal(ctx.logs().split('正在安装新版本 请不要退出').length - 1, 1, '安装中固定提示出现');
  assert.match(ctx.logs(), /写入新文件 65%/);

  ctx.sandbox.applyUpdateServerStatus(Object.assign({}, installing, { plan: planOf({ revision: 3, state: 'applying', attemptId: 'att1', createdAt: 'plan-fallback' }), applyStage: 'copy', stageProgress: 70 }));
  assert.equal(ctx.logs().split('正在安装新版本 请不要退出').length - 1, 1, '同一尝试不重复刷固定提示');
  assert.equal(ctx.state.intervals.size, 1, '同一计划持续轮询只保留一个定时器');

  ctx.sandbox.updateFlow.waitingForInstall = true;
  ctx.sandbox.updateFlow.legacy.applyStarted = true;
  const fallbackPlan = planOf({ revision: 4, state: 'downloading', activeTierIndex: 1, failedTiers: ['delta'], autoFallback: true, autoFallbackReason: 'delta failed', attemptId: 'att2', createdAt: 'plan-fallback' });
  const fallbackStatus = baseStatus({ status: 'downloading', progress: 10, totalBytes: 100, downloadedBytes: 10, message: '正在下载安装包', plan: fallbackPlan });
  ctx.sandbox.applyUpdateServerStatus(fallbackStatus);
  assert.equal(ctx.sandbox.updateFlow.waitingForInstall, false, '降级后重置本地等待安装状态');
  assert.equal(ctx.sandbox.updateFlow.legacy.applyStarted, false, '降级后重置本地 apply 快照');
  assert.equal(ctx.logs().split('增量更新未生效 已自动改用其他更新方式').length - 1, 1, '自动降级提示每计划只追加一次');
  assert.equal(ctx.ui.els.btn.disabled, true);
  assert.match(ctx.ui.els.btn.textContent, /下载中 10%/);

  ctx.sandbox.applyUpdateServerStatus(Object.assign({}, fallbackStatus, { progress: 25, plan: planOf({ revision: 5, state: 'downloading', activeTierIndex: 1, failedTiers: ['delta'], autoFallback: true, attemptId: 'att2', createdAt: 'plan-fallback' }) }));
  assert.equal(ctx.logs().split('增量更新未生效 已自动改用其他更新方式').length - 1, 1, '后续轮询不重复追加降级提示');
  assert.equal(ctx.state.intervals.size, 1);

  ctx.sandbox.applyUpdateServerStatus(baseStatus({ plan: planOf({ revision: 6, state: 'terminal', errorCode: 'update-failed-restored', lastError: '', createdAt: 'plan-fallback' }) }));
  assert.equal(ctx.ui.els.title.textContent, '更新失败');
  assert.equal(ctx.ui.els.notes.textContent, '更新失败 已恢复到旧版本');
  assert.equal(ctx.ui.els.btn.textContent, '重试更新');
  assert.equal(ctx.state.intervals.size, 0);
  assert.doesNotMatch(updateSrc, /beforeunload|onbeforeunload/);
  assert.doesNotMatch(inject, /beforeunload|onbeforeunload/);
  assert.doesNotMatch(updateSrc, /addEventListener\(['"]unload['"]/);
});

test('重开恢复：resume/hydrate 先读服务端状态恢复活跃计划，下载阶段不清掉轮询；连接断开视为重启过渡', async () => {
  const ctx = createSandbox();
  let currentStatus = baseStatus({ status: 'downloading', progress: 40, totalBytes: 100, downloadedBytes: 40, message: '正在下载安装包', plan: planOf({ revision: 2, state: 'downloading', createdAt: 'resume-plan' }) });
  let failStatus = false;
  ctx.setApi((endpoint) => endpoint !== '/api/update-status' ? Promise.resolve({ ok: true }) : (failStatus ? Promise.reject(new Error('ECONNREFUSED')) : Promise.resolve(currentStatus)));
  await ctx.sandbox.resumePendingUpdateCheck();
  await flush();
  assert.equal(ctx.state.localStorageGets, 0, '恢复流程不依赖本地 pending 或 lastUpdateStatus');
  assert.equal(ctx.sandbox.updateFlow.plan.state, 'downloading');
  assert.equal(ctx.state.intervals.size, 1, 'resume 遇到 downloading 交给单例控制器继续轮询');
  const timerId = ctx.sandbox.updateFlow.pollTimer;
  assert.ok(timerId);
  assert.equal(ctx.ui.els.btn.disabled, true);
  assert.match(ctx.ui.els.btn.textContent, /下载中 40%/);
  assert.match(ctx.logs(), /正在下载安装包/);
  assert.equal(ctx.ui.els.fill.style.width, '40%');

  await ctx.sandbox.hydrateUpdateAboutPane();
  await flush();
  assert.equal(ctx.state.intervals.size, 1, 'hydrate 重入不新增第二个轮询');
  assert.equal(ctx.sandbox.updateFlow.pollTimer, timerId, '已有轮询不会被反复重建');

  failStatus = true;
  ctx.tick();
  await flush();
  assert.equal(ctx.state.intervals.size, 1, '连接断开不清除轮询');
  assert.equal(ctx.sandbox.updateFlow.plan.state, 'downloading', '重启过渡期间保留计划');
  assert.equal(ctx.ui.els.btn.textContent, '重启中');
  assert.equal(ctx.ui.els.btn.disabled, true);
  assert.equal(ctx.ui.els.title.textContent, '正在重启以完成更新');
  assert.match(ctx.logs(), /正在重启以完成更新/);

  failStatus = false;
  currentStatus = baseStatus({ status: 'downloading', progress: 55, totalBytes: 100, downloadedBytes: 55, message: '正在下载安装包',
    plan: planOf({ revision: 4, state: 'downloading', activeTierIndex: 1, failedTiers: ['delta'], autoFallback: true, autoFallbackReason: 'delta failed', attemptId: 'att2', createdAt: 'resume-plan' }) });
  ctx.tick();
  await flush();
  assert.equal(ctx.sandbox.updateFlow.plan.activeTierIndex, 1);
  assert.equal(ctx.state.intervals.size, 1);
  assert.match(ctx.ui.els.btn.textContent, /下载中 55%/);
  assert.match(ctx.logs(), /增量更新未生效 已自动改用其他更新方式/);

  const reopen = createSandbox();
  reopen.setApi((endpoint) => endpoint !== '/api/update-status' ? Promise.resolve({ ok: true }) : Promise.resolve(baseStatus({
    status: 'installing', downloaded: true, verified: true, applyStage: 'copy', stageProgress: 65, attemptId: 'att9',
    plan: planOf({ revision: 8, state: 'applying', attemptId: 'att9', createdAt: 'reopen-plan' }),
  })));
  await reopen.sandbox.hydrateUpdateAboutPane();
  await flush();
  assert.equal(reopen.state.intervals.size, 1);
  assert.equal(reopen.ui.els.title.textContent, '正在安装新版本 请不要退出');
  assert.match(reopen.logs(), /正在安装新版本 请不要退出/);
  assert.equal(reopen.ui.els.btn.textContent, '安装中');
});

test('i18n：更新流程新增整句具备完整英文译文，不被短词撕裂', () => {
  const start = inject.indexOf('var WBS_I18N_EN = {');
  const end = inject.indexOf('function wbsIsBuiltinAutomation(', start);
  assert.ok(start > 0 && end > start);
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(sandbox);
  vm.runInContext(inject.slice(start, end), sandbox);
  const expected = {
    '正在安装新版本 请不要退出': 'Installing the new version. Please do not exit',
    '更新失败 已恢复到旧版本': 'Update failed. Restored to the previous version',
    '增量更新未生效 已自动改用其他更新方式': 'The incremental update did not apply. Switched to another update method automatically',
    '重试更新': 'Retry update',
    '等待安装': 'Waiting to install',
    '正在重启以完成更新': 'Restarting to finish the update',
    '安装新版本': 'Install new version',
    '校验中': 'Verifying',
    '更新包已校验 点击安装新版本继续': 'Update package verified. Click Install new version to continue',
    '正在启动安装程序': 'Starting the installer',
    '安装未生效': 'Installation did not take effect',
    '安装超时': 'Installation timed out',
    '服务已重启': 'Service restarted',
    '更新完成': 'Update complete',
    '自动改用下一档': 'Switching to the next update method',
    '更新包下载或校验失败': 'Update package download or verification failed',
    '更新需要手动处理 请查看更新日志或手动下载安装包': 'Manual action is required. Check the update log or download the installer manually',
    '更新进行中 请在上方卡片查看进度': 'Update in progress. Check the card above for progress',
  };
  for (const [zh, en] of Object.entries(expected)) {
    assert.equal(sandbox.WBS_I18N_EN[zh], en, '词典译文: ' + zh);
    assert.equal(sandbox.wbsTranslateString(zh, 'en'), en, '整句翻译不被短词抢占: ' + zh);
    assert.doesNotMatch(sandbox.wbsTranslateString(zh, 'en'), /[\u4e00-\u9fff]/, '英文译文不能残留中文: ' + zh);
    assert.ok(inject.includes(zh), '运行期文案必须使用词典整句: ' + zh);
  }
});
