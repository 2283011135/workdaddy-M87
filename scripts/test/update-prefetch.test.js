'use strict';

// 更新预下载、服务端安装计划与前端单例控制器：检测到新版本后后台预下载，
// 关于页即时渲染，点击一次 POST /api/update-install，之后只观察服务端计划状态。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const readSource = (name) => fs.readFileSync(path.join(root, name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const daemon = readSource('daemon.js');
const inject = readSource('inject.js');

const slice = (source, start, end) => {
  const i = source.indexOf(start);
  const j = source.indexOf(end, i + start.length);
  assert.ok(i >= 0 && j > i, '切片边界必须存在: ' + start);
  return source.slice(i, j);
};

const prefetchSrc = slice(daemon, "let autoPrefetchAttemptedKey = '';", 'function checkUpdateWindows(force) {');
const controllerSrc = slice(inject, '    var updateFlow = {', '    // 关于页首次构建：先读服务端 /api/update-status 恢复活跃计划/下载进度，再同步刷新。');
const startUpdateSrc = slice(inject, '    function startUpdate() {', '    // 下载并校验完成后不自动安装');
const installReadySrc = slice(inject, '    function showWindowsInstallReady(', '    // 终态失败后的重试');

function makeClassList() {
  const set = new Set();
  return {
    add: (name) => set.add(name),
    remove: (name) => set.delete(name),
    contains: (name) => set.has(name),
    toggle: (name, on) => (on === undefined ? (set.has(name) ? set.delete(name) : set.add(name)) : (on ? set.add(name) : set.delete(name))),
  };
}
function makeEl() {
  return { style: { display: '' }, textContent: '', innerHTML: '', disabled: false, onclick: null, dataset: {}, classList: makeClassList() };
}
function makeUi() {
  const els = {
    card: makeEl(), status: makeEl(), title: makeEl(), notes: makeEl(), btn: makeEl(),
    prog: makeEl(), bar: makeEl(), fill: makeEl(), manual: makeEl(),
  };
  els.prog._logs = [];
  els.card.querySelector = (sel) => (sel === '#wbs-update-bar' ? els.bar : (sel === '#wbs-update-bar-fill' ? els.fill : null));
  els.bar.querySelector = (sel) => (sel === '#wbs-update-bar-fill' ? els.fill : null);
  const tab = { classList: makeClassList() };
  const aboutPane = {
    dataset: { built: '1' },
    querySelector(sel) {
      return ({
        '#wbs-update-card': els.card, '#wbs-update-check-status': els.status, '#wbs-update-title': els.title,
        '#wbs-update-notes': els.notes, '#wbs-update-btn': els.btn, '#wbs-update-progress': els.prog,
        '#wbs-update-bar': els.bar, '#wbs-update-bar-fill': els.fill, '#wbs-update-manual-btn': els.manual,
      })[sel] || null;
    },
  };
  const rootStub = { querySelector: (sel) => (sel === '.wbs-tab[data-tab="about"]' ? tab : null) };
  return { els, tab, aboutPane, root: rootStub };
}
async function tick() { await new Promise((resolve) => setTimeout(resolve, 0)); }

function makeControllerSandbox(overrides) {
  const ui = makeUi();
  let activeTimers = 0;
  let timerSeq = 0;
  const sandbox = {
    aboutPane: ui.aboutPane, root: ui.root, WBS_PLATFORM: 'win32', updateInProgress: false,
    rememberUpdateReleaseUrl: () => {}, showUpdateManualButton: () => {}, showUpdateCheckFailure: () => {},
    appendUpdateLog: (prog, message) => { if (prog && prog._logs) prog._logs.push(message); },
    renderUpdateBar: () => {}, renderUpdateNotesHtml: () => '', formatUpdateDate: () => '', formatUpdateSize: () => '',
    formatDownloadTransfer: () => '', formatUpdateFailure: (e, f) => (e && e.message) || f,
    handleNonWindowsStatus: () => {}, retryUpdate: () => {}, startUpdate: () => { sandbox.startCalls = (sandbox.startCalls || 0) + 1; },
    toast: () => {},
    APPLY_STAGE_PCT: { stop: 8, backup: 18, install: 30, extract: 38, copy: 65, restart: 85, verify: 95, done: 100, precheck: 4 },
    APPLY_STAGE_TEXT: { precheck: '正在校验安装包', stop: '停止旧服务', backup: '备份旧版本', install: '运行安装程序', extract: '展开更新包', copy: '写入新文件', restart: '启动新版本', verify: '校验新版本', done: '安装完成' },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    document: { createElement: () => makeEl() },
    api: () => Promise.resolve({ ok: true }),
    setInterval: (fn) => { activeTimers += 1; timerSeq += 1; return timerSeq; },
    clearInterval: () => { activeTimers = Math.max(0, activeTimers - 1); },
    getActiveTimers: () => activeTimers,
    ...overrides,
  };
  vm.createContext(sandbox);
  vm.runInContext(controllerSrc + `
    this.updateFlow = updateFlow;
    this.applyUpdateServerStatus = applyUpdateServerStatus;
    this.updateStatusSucceeded = updateStatusSucceeded;
    this.ensureUpdatePolling = ensureUpdatePolling;
    this.stopUpdatePolling = stopUpdatePolling;
    this.isUpdatePlanActive = isUpdatePlanActive;
  `, sandbox);
  return { sandbox, ui };
}

test('检测到新版本后后台自动预下载，同一版本同一包只自动尝试一次', async () => {
  const calls = [];
  const updateState = {
    hasUpdate: true, status: 'idle', latest: '9.9.9', dmgUrl: 'https://gitee.com/o/r/x.zip',
    assetName: 'x.zip', dmgSha256: 'a'.repeat(64), updateMode: 'delta', downloaded: false, verified: false,
  };
  const sandbox = {
    updateState, IS_PORTABLE_WIN: false, updateDebug: () => {}, log: () => {},
    updatePlan: null, normalizeUpdateMode: (v) => (['delta', 'runtime', 'full'].includes(v) ? v : 'full'),
    downloadUpdate: () => { calls.push(updateState.latest + '|' + updateState.assetName); return Promise.resolve(); },
  };
  vm.createContext(sandbox);
  vm.runInContext(prefetchSrc + '\nthis.maybeAutoPrefetchUpdate = maybeAutoPrefetchUpdate; this.setPlan = (p) => { updatePlan = p; }; this.resetPrefetch = () => { autoPrefetchAttemptedKey = ""; };', sandbox);

  assert.equal(sandbox.maybeAutoPrefetchUpdate(), true, '发现新版且未下载时应触发后台预下载');
  assert.equal(sandbox.maybeAutoPrefetchUpdate(), false, '同一版本同包不重复触发');
  await tick();
  assert.deepEqual(calls, ['9.9.9|x.zip']);

  sandbox.resetPrefetch();
  sandbox.setPlan({ state: 'applying', attemptId: 'a1' });
  assert.equal(sandbox.maybeAutoPrefetchUpdate(), false, '活跃安装计划期间不再后台预下载');
  sandbox.setPlan(null);

  sandbox.resetPrefetch();
  updateState.downloaded = true; updateState.verified = true;
  assert.equal(sandbox.maybeAutoPrefetchUpdate(), false, '已下载校验完成不再下载');
  updateState.downloaded = false; updateState.verified = false;

  sandbox.resetPrefetch();
  updateState.status = 'downloading';
  assert.equal(sandbox.maybeAutoPrefetchUpdate(), false, '下载中不重复启动');
  updateState.status = 'idle';

  sandbox.resetPrefetch();
  sandbox.IS_PORTABLE_WIN = true;
  assert.equal(sandbox.maybeAutoPrefetchUpdate(), false, '便携版不自动下载');
  assert.ok((daemon.match(/maybeAutoPrefetchUpdate\(\);/g) || []).length >= 6, 'Windows 与 macOS/Linux 检查链路都要在检测成功后触发预下载');
});

test('每小时静态清单条件请求与统一状态载荷', () => {
  assert.match(daemon, /const UPDATE_CHECK_INTERVAL = 60 \* 60 \* 1000;/);
  assert.match(daemon, /manifestUrl:/, '每个更新源派生静态清单地址');
  assert.match(daemon, /'If-None-Match'/, '条件请求必须携带 If-None-Match');
  assert.match(daemon, /'If-Modified-Since'/);
  assert.match(daemon, /if \(res\.status === 304\)/, '304 复用清单缓存');
  assert.match(daemon, /async function collectStaticManifests\(order\)/);
  assert.match(daemon, /if \(usableStatic\.length && \(!staticBest \|\| semverCompare\(staticBest\.version, DAEMON_VERSION\) <= 0\)\)/, '清单无更高版本时不请求 Release API');
  assert.equal((daemon.match(/if \(!Array\.isArray\(candidates\)\) return candidates;/g) || []).length, 2, '静态清单提前返回 updateState 时不得继续进入候选数组解析');
  assert.match(daemon, /async function waitForApplyBarrier\(\)/, '降级到下一档前必须等待旧安装脚本退出与维护锁释放');
  assert.match(daemon, /await downloadUpdateWindowsInternal\(\);\n[\s\S]{0,120}await waitForApplyBarrier\(\);/, '下载完成进入下一档 apply 前调用屏障');
  assert.match(daemon, /function buildUpdateStatusPayload\(\)/);
  const checkRoute = slice(daemon, "if (req.method === 'GET' && p === '/api/update-check')", "if (req.method === 'GET' && p === '/api/update-status')");
  const statusRoute = slice(daemon, "if (req.method === 'GET' && p === '/api/update-status')", "if (req.method === 'POST' && p === '/api/update-install')");
  const installRoute = slice(daemon, "if (req.method === 'POST' && p === '/api/update-install')", "if (req.method === 'POST' && p === '/api/update-download')");
  assert.match(checkRoute, /buildUpdateStatusPayload\(\)/);
  assert.match(statusRoute, /buildUpdateStatusPayload\(\)/);
  assert.match(installRoute, /handleUpdateInstallRequest\(\)/);
  assert.match(daemon, /'POST api\/update-install': 'update_install'/);
  assert.match(daemon, /'POST api\/update-apply': 'update_install'/);
  assert.match(daemon, /hasActiveUpdatePlan\(\).*系统|hasActiveUpdatePlan\(\)/, '/api/shutdown 守卫与状态机要识别计划活跃态');
  assert.match(daemon, /function handlePlanApplyFailure\(result\)/);
  assert.match(daemon, /function recoverUpdatePlanOnStartup\(\)/);
  assert.match(daemon, /try \{ recoverUpdatePlanOnStartup\(\); \} catch \(_\) \{\}\n\/\/ daemon 重启后恢复「已下载并校验」状态/, '启动恢复必须先于已下载包恢复执行');
});

test('前端单例控制器：按钮状态、唯一轮询与安装中提示', () => {
  const { sandbox, ui } = makeControllerSandbox();
  // 未下载：按钮「立即更新」可点
  sandbox.applyUpdateServerStatus({ ok: true, current: '9.9.8', latest: '9.9.9', hasUpdate: true, status: 'idle', downloaded: false, verified: false, plan: null });
  assert.equal(ui.els.btn.textContent, '立即更新');
  assert.equal(ui.els.btn.disabled, false);
  assert.equal(typeof ui.els.btn.onclick, 'function');
  assert.equal(ui.tab.classList.contains('wbs-tab-dot'), true);
  sandbox.applyUpdateServerStatus({ ok: true, current: '9.9.8', latest: '9.9.9', hasUpdate: true, status: 'idle', downloaded: true, verified: true, plan: null });
  assert.equal(ui.els.btn.textContent, '立即更新', '已下载校验完成仍是一键「立即更新」');
  // 单例轮询：重复 ensure 只保留一个定时器
  sandbox.ensureUpdatePolling(); sandbox.ensureUpdatePolling(); sandbox.ensureUpdatePolling();
  assert.equal(sandbox.getActiveTimers(), 1, '全局只允许一个更新轮询定时器');
  // 活跃计划：下载中
  const basePlan = { revision: 1, state: 'downloading', fromVersion: '9.9.8', targetVersion: '9.9.9', activeTierIndex: 0, tiers: ['delta', 'runtime', 'full'], failedTiers: [] };
  sandbox.applyUpdateServerStatus({ ok: true, current: '9.9.8', latest: '9.9.9', hasUpdate: true, status: 'downloading', progress: 42, totalBytes: 100, downloadedBytes: 42, plan: basePlan });
  assert.equal(ui.els.btn.disabled, true);
  assert.match(ui.els.btn.textContent, /下载中/);
  assert.match(ui.els.title.textContent, /9\.9\.9/);
  // 安装阶段：固定提示
  sandbox.applyUpdateServerStatus({
    ok: true, current: '9.9.8', latest: '9.9.9', hasUpdate: true, status: 'installing', applyStage: 'copy', stageProgress: 65,
    plan: { ...basePlan, revision: 2, state: 'applying', attemptId: 'a1' },
  });
  assert.equal(ui.els.title.textContent, '正在安装新版本 请不要退出');
  assert.equal(ui.els.btn.textContent, '安装中');
  assert.ok(ui.els.prog._logs.includes('正在安装新版本 请不要退出'));
  // 成功：只认服务端 succeeded / installVerified
  sandbox.applyUpdateServerStatus({
    ok: true, current: '9.9.9', latest: '9.9.9', version: '9.9.9', hasUpdate: false, status: 'idle',
    plan: { ...basePlan, revision: 3, state: 'succeeded', attemptId: '' },
    installVerified: { version: '9.9.9', buildId: 'b2', targetVersion: '9.9.9' },
  });
  assert.equal(ui.els.title.textContent, '更新完成');
  assert.equal(ui.tab.classList.contains('wbs-tab-dot'), false);
  assert.equal(sandbox.getActiveTimers(), 0, '成功后停止轮询');
  assert.doesNotMatch(inject, /beforeunload/, '更新流程不注册关闭拦截');
});

test('成功判定只认计划终态或服务端身份凭据，不因进程替换误判', () => {
  const { sandbox } = makeControllerSandbox();
  assert.equal(sandbox.updateStatusSucceeded({ version: '9.9.8', pid: 2, plan: null }, null), false, '仅 pid 变化不算成功');
  assert.equal(sandbox.updateStatusSucceeded({ version: '9.9.8', latest: '9.9.8' }, null), false);
  assert.equal(sandbox.updateStatusSucceeded({ plan: { state: 'succeeded' } }, { state: 'succeeded' }), true);
  assert.equal(sandbox.updateStatusSucceeded({ plan: { state: 'terminal' }, installVerified: { version: '9.9.9', buildId: 'b2', targetVersion: '9.9.9' } }, { state: 'terminal' }), false, '终态失败不判成功');
  assert.equal(sandbox.updateStatusSucceeded({
    version: '9.9.9', installVerified: { version: '9.9.9', buildId: 'b2', targetVersion: '9.9.9' },
  }, null), true, '服务端 installVerified 匹配才算成功');
  assert.equal(sandbox.updateStatusSucceeded({
    version: '9.9.9', installVerified: { version: '9.9.9', buildId: 'b2', targetVersion: '9.9.9' },
  }, { state: 'applying', targetVersion: '9.9.10' }), false, '目标版本不匹配不算成功');
});

test('点击「立即更新」只发一次 POST /api/update-install，移除二次确认', async () => {
  const ui = makeUi();
  const calls = [];
  let pendingResolve = null;
  const controller = makeControllerSandbox();
  const sandbox = {
    aboutPane: ui.aboutPane, WBS_PLATFORM: 'win32', updateInProgress: false,
    updateFlow: controller.sandbox.updateFlow,
    ensureUpdatePolling: controller.sandbox.ensureUpdatePolling,
    applyUpdateServerStatus: controller.sandbox.applyUpdateServerStatus,
    isUpdatePlanActive: controller.sandbox.isUpdatePlanActive,
    isUpdateStatusPhase: (s) => ['downloading', 'verifying', 'installing', 'installer-opened'].includes(s && s.status),
    appendUpdateLog: (prog, message) => { if (prog && prog._logs) prog._logs.push(message); },
    renderUpdateBar: () => {},
    showUpdateManualButton: () => {}, formatUpdateFailure: () => '', toast: () => {},
    api: (endpoint, opts) => {
      calls.push({ endpoint, method: opts && opts.method });
      if (endpoint === '/api/update-install') return new Promise((resolve) => { pendingResolve = resolve; });
      return Promise.resolve({ ok: true });
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(startUpdateSrc + '\n' + installReadySrc + '\nthis.startUpdate = startUpdate; this.showWindowsInstallReady = showWindowsInstallReady; this.startConfirmedInstall = startConfirmedInstall;', sandbox);
  sandbox.startUpdate();
  sandbox.startUpdate();
  assert.equal(calls.length, 1, '请求挂起期间重复点击不重复发 POST');
  assert.equal(calls[0].endpoint, '/api/update-install');
  assert.equal(calls[0].method, 'POST');
  assert.equal(ui.els.btn.disabled, true);
  pendingResolve({ ok: true, plan: { state: 'applying' } });
  await tick(); await tick();
  assert.equal(ui.els.btn.disabled, true, '活跃计划期间按钮保持禁用');
  // 二次确认已移除：showWindowsInstallReady 直接给「立即更新」，startConfirmedInstall 走统一一键请求
  const ui2 = makeUi();
  const calls2 = [];
  const sandbox2 = { ...sandbox, aboutPane: ui2.aboutPane };
  sandbox2.api = (endpoint) => { calls2.push(endpoint); return Promise.resolve({ ok: true, plan: { state: 'downloading' } }); };
  sandbox2.updateFlow = makeControllerSandbox().sandbox.updateFlow;
  vm.createContext(sandbox2);
  vm.runInContext(startUpdateSrc + '\n' + installReadySrc + '\nthis.startUpdate = startUpdate; this.showWindowsInstallReady = showWindowsInstallReady; this.startConfirmedInstall = startConfirmedInstall;', sandbox2);
  sandbox2.showWindowsInstallReady(ui2.els.prog, ui2.els.btn, ui2.els.card);
  assert.equal(ui2.els.btn.textContent, '立即更新', '下载就绪不再渲染「安装新版本」二次确认');
  sandbox2.startConfirmedInstall();
  assert.deepEqual(calls2, ['/api/update-install'], 'startConfirmedInstall 也统一走一键安装');
});

test('更新文案整句英文译文完整，不残留中文', () => {
  const start = inject.indexOf('var WBS_I18N_EN = {');
  const end = inject.indexOf('function wbsIsBuiltinAutomation(');
  assert.ok(start > 0 && end > start);
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(sandbox);
  vm.runInContext(inject.slice(start, end), sandbox);
  const en = (value) => sandbox.wbsTranslateString(value, 'en');
  for (const zh of [
    '正在安装新版本 请不要退出',
    '更新失败 已恢复到旧版本',
    '增量更新未生效 已自动改用其他更新方式',
    '安装新版本',
    '校验中',
    '更新包已校验 点击安装新版本继续',
    '正在启动安装程序',
    '安装未生效',
    '安装超时',
    '服务已重启',
    '重试更新',
  ]) {
    const translated = en(zh);
    assert.ok(translated && translated !== zh, `${zh} 必须有英文译文`);
    assert.doesNotMatch(translated, /[\u4e00-\u9fff]/, `${zh} 英文译文不能残留中文: ${translated}`);
  }
});
