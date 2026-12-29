'use strict';
// 会话按官方空间分组：索引解析、空空间渲染、批量勾选与排序行为。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const lib = require('../lib.js');

const B = String.fromCharCode(92);
const spaces = [
  { id: 'space-workdaddy', name: 'WorkDaddy', primary_folder_path: null, create_folder_path: 'E:' + B + '.workbuddy' + B + 'spaces' + B + '2026_12_07_20-03-23', pinned: 0, sort_order: 1 },
  { id: 'space-course', name: '课程学习', primary_folder_path: 'E:' + B + '课程学习', create_folder_path: 'E:' + B + '.workbuddy' + B + 'spaces' + B + '2026_11_24_14-13-38', pinned: 1, sort_order: 3 },
];
const folders = [
  { space_id: 'space-workdaddy', path: 'E:' + B + 'WorkDaddy' },
  { space_id: 'space-course', path: 'E:' + B + '课程学习' },
  { space_id: 'space-course', path: 'E:' + B + '旁听课程' },
  { space_id: 'space-deleted', path: 'E:' + B + '已删除空间' },
];

test('空间索引保留显示名与排序，按目录反查且以官方 space_id 为准', () => {
  const index = lib.buildSpaceIndex(spaces, folders);
  assert.equal(index.supported, true);
  assert.equal(index.byId['space-workdaddy'].name, 'WorkDaddy');
  assert.deepEqual([index.byId['space-course'].order, index.byId['space-course'].pinned], [3, true]);
  assert.equal(index.byId['space-course'].path, 'E:' + B + '课程学习');
  assert.equal(index.byId['space-workdaddy'].path, 'E:' + B + 'WorkDaddy');
  const createOnly = lib.buildSpaceIndex([
    { id: 'space-new', name: '新建空间', primary_folder_path: null, create_folder_path: 'E:' + B + 'WorkBuddy' + B + 'spaces' + B + '2026_12_09_13-00-00', pinned: 0, sort_order: 0 },
  ], []);
  assert.equal(createOnly.byId['space-new'].path, 'E:' + B + 'WorkBuddy' + B + 'spaces' + B + '2026_12_09_13-00-00');
  assert.equal(lib.resolveSessionSpace({ cwd: 'E:' + B + '旁听课程' }, index).id, 'space-course');
  assert.equal(lib.resolveSessionSpace({ cwd: 'e:/workdaddy' }, index).id, 'space-workdaddy', '斜杠方向与大小写不拆组');
  assert.equal(lib.resolveSessionSpace({ cwd: 'E:' + B + '.workbuddy' + B + 'spaces' + B + '2026_12_07_20-03-23' }, index).id, 'space-workdaddy');
  assert.equal(lib.resolveSessionSpace({ cwd: 'D:' + B + '独立项目' }, index), null);
  assert.equal(lib.resolveSessionSpace({ cwd: '' }, index), null);
  assert.equal(lib.resolveSessionSpace({ space_id: 'space-course', cwd: 'D:' + B + '别的地方' }, index).id, 'space-course', 'space_id 是权威归属');
  assert.equal(lib.resolveSessionSpace({ space_id: 'space-deleted', cwd: 'E:' + B + 'WorkDaddy' }, index).id, 'space-workdaddy', '已删除空间退回目录反查');
  const empty = lib.emptySpaceIndex();
  assert.equal(empty.supported, false);
  assert.equal(lib.resolveSessionSpace({ space_id: 'x', cwd: 'E:' + B + 'WorkDaddy' }, empty), null);
});

test('多个账号共用同一目录时按账号分域取各自空间名', () => {
  const index = lib.buildSpaceIndex([
    { id: 'space-a', user_id: 'uid-a', name: 'A 的项目', create_folder_path: 'E:' + B + 'Shared', pinned: 0, sort_order: 0 },
    { id: 'space-b', user_id: 'uid-b', name: 'B 的项目', create_folder_path: 'E:' + B + 'Shared', pinned: 0, sort_order: 0 },
  ], []);
  assert.equal(lib.resolveSessionSpace({ cwd: 'E:////Shared', user_id: 'uid-a' }, index).name, 'A 的项目');
  assert.equal(lib.resolveSessionSpace({ cwd: 'E:/shared', user_id: 'uid-b' }, index).name, 'B 的项目');
  const onlyA = lib.buildSpaceIndex([
    { id: 'space-a', user_id: 'uid-a', name: 'A 的项目', create_folder_path: 'E:' + B + 'Shared', pinned: 0, sort_order: 0 },
  ], []);
  assert.equal(lib.resolveSessionSpace({ cwd: 'E:/shared', user_id: 'uid-b' }, onlyA), null, '严格分域不能借用他人空间');
  assert.equal(lib.resolveSessionSpace({ cwd: 'E:////Shared' }, onlyA).name, 'A 的项目', '无 user_id 历史行走全局兜底');
  assert.equal(lib.resolveSessionSpace({ space_id: 'space-a', cwd: 'D:' + B + 'elsewhere', user_id: 'uid-b' }, onlyA).name, 'A 的项目');
});

function renderSessions(sessions, spaceRows, stateExtra, hooks) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('    function isTaskSessionRecordUI(s) {');
  const end = source.indexOf('    function updateAutoCopyAllButton() {');
  assert.ok(start > 0 && end > start, 'renderSessions 源码切片失败');
  const code = source.slice(start, end);
  assert.match(code, /function sessionSpacesUI\(\) \{/);
  const listEl = { innerHTML: '', querySelector: () => null };
  const countEl = { innerHTML: '' };
  const state = Object.assign({
    uid: 'uid-a', list: sessions, spaces: spaceRows, selected: {}, wsExpanded: {}, minBytes: 0,
    batchMode: false, autoCopy: null, autoCopyAll: false, totalBytes: 0, sharedPool: { enabled: false }, accounts: [],
  }, stateExtra || {});
  const esc = (value) => String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const sandbox = {
    sessionsState: state, esc, escAttr: esc, sessTr: (value) => value, fmtHumanTime: () => '刚刚',
    sessionCopySizeText: () => '1 KB', EXPORT_ICON: '<svg class="wbs-sess-export-icon" aria-hidden="true"></svg>',
    sessionCopyCountText: (n) => String(n), shortWs: (w) => String(w || '').split(/[\\/]/).pop() || '',
    updateAutoCopyAllButton() {}, updateAutomationSyncButton() {}, updateSharedPoolButton() {}, updateSessionSummary() {}, bindSessEvents() {},
    sessionsPane: { querySelector: (selector) => (selector === '#wbs-sess-list' ? listEl : selector === '#wbs-sess-count' ? countEl : null) },
    root: {}, toast() {}, ...(hooks || {}),
  };
  vm.createContext(sandbox);
  vm.runInContext(code + '\nrenderSessions();', sandbox, { filename: 'inject-renderSessions.js' });
  return { html: listEl.innerHTML, state };
}

test('空空间渲染为空分组，区分空间为空与筛选挡住，归属提示优先', () => {
  const { html } = renderSessions([], [
    { id: 'space-empty', uid: 'uid-a', name: 'TraeDaddy', order: 1, pinned: false, path: 'E:\\TraeDaddy', sessionCount: 0 },
    { id: 'space-filtered', uid: 'uid-a', name: '课程学习', order: 3, pinned: false, path: 'E:\\课程学习', sessionCount: 4 },
    { id: 'space-other', uid: 'uid-b', name: '别的账号的空间', order: 0, pinned: true, path: 'D:\\x', sessionCount: 0 },
  ]);
  assert.match(html, /TraeDaddy/);
  assert.match(html, /该空间还没有会话/);
  assert.match(html, /当前筛选下没有会话/);
  assert.equal((html.match(/wbs-sess-row-empty/g) || []).length, 2);
  assert.doesNotMatch(html, /别的账号的空间/, '不能铺入别的账号空间');
  assert.equal((html.match(/class="wbs-ws-check"/g) || []).length, 0, '空组没有整组勾选框');

  const mismatch = renderSessions([], [
    { id: 'space-empty', uid: 'uid-a', name: '空空间', order: 1, pinned: false, path: 'E:\\空空间', sessionCount: 0 },
  ], { sharedPool: { enabled: true }, ownership: { mismatch: true, otherTotal: 3 } });
  assert.match(mismatch.html, /归属其他账号/);
  assert.doesNotMatch(mismatch.html, /该空间还没有会话/);
});

test('批量模式下整组勾选框只出现在含会话空间，半选与全选状态正确', () => {
  const spaceRows = [
    { id: 'space-work', uid: 'uid-a', name: 'WorkDaddy', order: 1, pinned: false, path: 'E:\\WorkDaddy', sessionCount: 2 },
    { id: 'space-empty', uid: 'uid-a', name: '空空间', order: 2, pinned: false, path: 'E:\\空空间', sessionCount: 0 },
  ];
  const rows = [
    { id: 's1', user_id: 'uid-a', title: '会话一', cwd: 'E:\\WorkDaddy', spaceId: 'space-work', spaceName: 'WorkDaddy', totalBytes: 10, last_activity_at: 2 },
    { id: 's2', user_id: 'uid-a', title: '会话二', cwd: 'E:\\WorkDaddy', spaceId: 'space-work', spaceName: 'WorkDaddy', totalBytes: 20, last_activity_at: 1 },
  ];
  const wsTag = (html) => (/<input type="checkbox" class="wbs-ws-check"[^>]*>/.exec(html) || [''])[0];
  const partial = renderSessions(rows, spaceRows, { batchMode: true, selected: { s1: true } });
  assert.equal((partial.html.match(/class="wbs-ws-check"/g) || []).length, 1, '空空间没有整组勾选框');
  assert.equal((partial.html.match(/wbs-sess-group-head"/g) || []).length, 2, '有会话的空间不重复补空组');
  assert.match(partial.html, /该空间还没有会话/);
  const tag = wsTag(partial.html);
  assert.match(tag, /data-indeterminate="1"/, '部分选中显示半选');
  assert.match(tag, /aria-checked="mixed"/);
  assert.doesNotMatch(tag, /\schecked(?=\s|>)/);
  assert.match(wsTag(renderSessions(rows, spaceRows, { batchMode: true, selected: { s1: true, s2: true } }).html), /\schecked(?=\s|>)/);
  const noneTag = wsTag(renderSessions(rows, spaceRows, { batchMode: true, selected: {} }).html);
  assert.doesNotMatch(noneTag, /\schecked(?=\s|>)|data-indeterminate/);
  const headStart = partial.html.indexOf('wbs-sess-group-head');
  const head = partial.html.slice(headStart, partial.html.indexOf('</div>', headStart));
  assert.ok(head.indexOf('wbs-sess-group-activity') < head.indexOf('wbs-ws-check'), '组头勾选框在最右');
});

test('按最近活动倒序，空组按后端顺序垫底；任务组按活动参与排序', () => {
  const { html } = renderSessions([
    { id: 's1', user_id: 'uid-a', title: '会话一', cwd: 'E:\\has', spaceId: 'space-has', spaceName: '有会话', spaceOrder: 0, spacePinned: false, totalBytes: 10, last_activity_at: 1 },
  ], [
    { id: 'space-empty-first', uid: 'uid-a', name: '空一', order: 0, pinned: false, path: 'E:\\a', sessionCount: 0 },
    { id: 'space-has', uid: 'uid-a', name: '有会话', order: 0, pinned: false, path: 'E:\\has', sessionCount: 1 },
    { id: 'space-empty-second', uid: 'uid-a', name: '空二', order: 0, pinned: false, path: 'E:\\b', sessionCount: 0 },
  ]);
  const active = html.indexOf('有会话');
  assert.ok(active >= 0 && html.indexOf('空一') > active && html.indexOf('空二') > html.indexOf('空一'), '空组垫底并保持后端顺序');

  const spaceRows = [{ id: 'space-work', uid: 'uid-a', name: 'WorkDaddy', order: 1, pinned: false, path: 'E:\\WorkDaddy', sessionCount: 1 }];
  const workSession = { id: 's1', user_id: 'uid-a', title: '刚用过的会话', cwd: 'E:\\WorkDaddy', spaceId: 'space-work', spaceName: 'WorkDaddy', spaceOrder: 1, spacePinned: false, totalBytes: 10, last_activity_at: 900 };
  const older = renderSessions([
    { id: 'task-1', user_id: 'uid-a', title: '旧的一次性任务', is_playground: 1, totalBytes: 10, last_activity_at: 100 }, workSession,
  ], spaceRows);
  assert.ok(older.html.indexOf('刚用过的会话') >= 0 && older.html.indexOf('wbs-sess-tasks') > older.html.indexOf('刚用过的会话'), '任务组较旧排在空间后');
  const newer = renderSessions([
    { id: 'task-1', user_id: 'uid-a', title: '刚跑过的一次性任务', is_playground: 1, totalBytes: 10, last_activity_at: 990 }, workSession,
  ], spaceRows);
  assert.ok(newer.html.indexOf('wbs-sess-tasks') >= 0 && newer.html.indexOf('wbs-sess-tasks') < newer.html.indexOf('刚用过的会话'), '任务组较新排在空间前');
});

test('无会话无空间保留空态，空列表仍刷新概要行', () => {
  const plain = renderSessions([], [], {});
  assert.match(plain.html, /wbs-empty/);
  assert.match(plain.html, /当前筛选下没有会话/);
  let countCalls = 0;
  renderSessions([], [], {}, { updateSessCount: () => { countCalls += 1; } });
  assert.equal(countCalls, 1, '空列表分支也要走 updateSessCount');
});

test('工作区半选状态随单条勾选实时更新', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('    function syncSessWsChecks() {');
  const end = source.indexOf('    // 全选按钮', start);
  assert.ok(start > 0 && end > start, 'syncSessWsChecks 源码切片失败');
  const check = {
    checked: true, indeterminate: false, attrs: { 'data-ws': 'ws-key' },
    getAttribute(name) { return this.attrs[name] || null; },
    setAttribute(name, value) { this.attrs[name] = String(value); },
  };
  const state = { uid: 'uid-a', batchMode: true, minBytes: 0, selected: { s1: true },
    list: [{ id: 's1', user_id: 'uid-a', cwd: 'E:\\WorkDaddy', totalBytes: 10 }, { id: 's2', user_id: 'uid-a', cwd: 'E:\\WorkDaddy', totalBytes: 20 }] };
  const sandbox = {
    sessionsState: state,
    sessionsPane: { querySelector: (sel) => (sel === '#wbs-sess-list' ? { querySelectorAll: (s) => (s === '.wbs-ws-check' ? [check] : []) } : null) },
    filteredSessions: () => state.list, isTaskSessionRecordUI: () => false, sessionGroupKeyUI: () => 'ws-key',
  };
  vm.createContext(sandbox);
  vm.runInContext(source.slice(start, end), sandbox);
  sandbox.syncSessWsChecks();
  assert.deepEqual([check.checked, check.indeterminate, check.getAttribute('aria-checked')], [false, true, 'mixed']);
  state.selected = { s1: true, s2: true };
  sandbox.syncSessWsChecks();
  assert.deepEqual([check.checked, check.indeterminate], [true, false]);
  state.selected = {};
  sandbox.syncSessWsChecks();
  assert.deepEqual([check.checked, check.indeterminate], [false, false]);
});

test('非工作区判定：官方 is_playground 优先，未知标记不误伤显式工作区目录', () => {
  const ui = require('../usage-insights.js');
  const { canonicalWorkspace } = require('../lib.js');
  const archive = ui.buildSpaceArchive({ spaces: [], canonicalWorkspace });
  const meta = Object.create(null);
  const dir = ui.buildSessionDirectory([
    { id: 'pg1', title: 'issue 修复', is_playground: 1, space_id: null, cwd: 'C:/Users/me/WorkBuddy AI/2026-12-25-08-57-53', created_at: 1000, updated_at: 2000 },
    { id: 'pg0', title: '建在日期目录的真实项目', is_playground: 0, space_id: null, cwd: 'E:/WorkBuddy/2026-12-25-08-57-53', created_at: 1000, updated_at: 2000 },
    { id: 'unk1', title: '已清除行的时间戳兜底', cwd: 'C:/Users/me/WorkBuddy/2026-12-24-01-02-03' },
    { id: 'unk2', title: '普通项目目录', cwd: 'D:/code/my-app' },
  ], { canonicalWorkspace, spaceArchive: archive, workspaceMeta: meta, fallbacks: { pg0: { is_playground: 0 } }, usageDaysBySession: { pg1: ['2026-12-25'], unk1: ['2026-12-24'] } });
  assert.equal(dir.pg1.workspaceKey, ui.NO_WORKSPACE_KEY);
  assert.equal(dir.pg1.noWorkspace, true);
  assert.equal(dir.pg1.workspaceName, '', '未在工作区名称由前端按语言本地化');
  assert.equal(meta[ui.NO_WORKSPACE_KEY].noWorkspace, true);
  assert.notEqual(dir.pg0.workspaceKey, ui.NO_WORKSPACE_KEY, 'is_playground=0 即使是时间戳目录也属于真实工作区');
  assert.equal(dir.pg0.isSpace, false);
  assert.equal(dir.unk1.workspaceKey, ui.NO_WORKSPACE_KEY, 'is_playground 未知时 WorkBuddy/时间戳 默认目录归未在工作区');
  assert.equal(dir.unk2.workspaceName, 'code/my-app');
  assert.equal(dir.unk2.noWorkspace, false);
});

test('已删除与历史代工作区归并：软删名称保留、同目录多代合并、历史代目录并入现行活跃空间', () => {
  const ui = require('../usage-insights.js');
  const { canonicalWorkspace } = require('../lib.js');
  const t0 = Date.now() - 20 * 86400000;
  const spaces = [
    { id: 'act1', name: '课程学习', primary_folder_path: 'E:\\课程学习', create_folder_path: 'E:\\.workbuddy\\spaces\\2026_11_01_10-00-00', deleted_at: -1, updated_at: t0 },
    { id: 'del1', name: '职业规划大赛', primary_folder_path: null, create_folder_path: 'E:\\比赛\\职业规划', deleted_at: t0 - 86400000, updated_at: t0 - 3600000 },
    { id: 'del2', name: '职业规划大赛', primary_folder_path: 'E:\\比赛\\职业规划', create_folder_path: 'E:\\.workbuddy\\spaces\\2026_12_02_10-00-00', deleted_at: t0 - 43200000, updated_at: t0 - 1000 },
  ];
  const spaceSnapshots = {
    oldAct: [{ at: t0 - 40 * 86400000, reason: 'create', primaryFolderPath: 'E:\\课程学习' }],
    purgedDel: [{ at: t0 - 30 * 86400000, reason: 'create', primaryFolderPath: 'E:\\比赛\\职业规划' }, { at: t0 - 20 * 86400000, reason: 'softDelete' }],
  };
  const archive = ui.buildSpaceArchive({ spaces, spaceSnapshots, canonicalWorkspace });
  const dir = ui.buildSessionDirectory([
    { id: 'sAct', space_id: 'act1', is_playground: 0, cwd: 'E:\\课程学习\\sub' },
    { id: 'sOldAct', space_id: 'oldAct', is_playground: 0, cwd: 'E:\\.workbuddy\\spaces\\2026_11_01_10-00-00' },
    { id: 'sDel1', space_id: 'del1', is_playground: 0, cwd: 'E:\\比赛\\职业规划' },
    { id: 'sDel2', space_id: 'del2', is_playground: 0, cwd: '' },
    { id: 'sDelCwd', space_id: null, is_playground: 0, cwd: 'E:\\比赛\\职业规划\\docs' },
  ], {
    canonicalWorkspace, spaceArchive: archive,
    fallbacks: { sFallbackDel: { filePaths: ['E:\\比赛\\职业规划\\src\\index.ts'], lastAt: t0 } },
    wantedIds: new Set(['sAct', 'sOldAct', 'sDel1', 'sDel2', 'sDelCwd', 'sFallbackDel']),
  });
  assert.equal(dir.sAct.workspaceKey, 'space:act1');
  assert.equal(dir.sOldAct.workspaceKey, 'space:act1', '已清除的旧 spaceId 目录与现行空间一致时并入现行空间，不残留 delid');
  assert.equal(dir.sOldAct.spaceDeleted, false);
  assert.equal(dir.sDel1.workspaceKey, dir.sDel2.workspaceKey, '同一已删目录的两代 spaceId 合并成一个工作区');
  assert.equal(dir.sDel1.workspaceKey, dir.sDelCwd.workspaceKey, 'cwd 子目录落入同一已删工作区，不拆成额外 cwd 组');
  assert.equal(dir.sFallbackDel.workspaceKey, dir.sDel1.workspaceKey, '无 sessions 行的会话按官方编辑文件路径归入已删工作区');
  assert.equal(dir.sDel1.workspaceName, '职业规划大赛', '优先使用 spaces.name 而不是目录名');
  assert.equal(dir.sDel1.path || dir.sDel1.workspacePath, 'E:/比赛/职业规划', 'primary_folder_path 为空时退回真实 create_folder_path');
  assert.equal(dir.sDel1.spaceDeleted, true);
  assert.equal(dir.sDel1.isSpace, true);
});

test('space-history 归属时间线：删空间自动脱离保留归属，跨空间迁移与移出按天拆分 wsSpans 且无空档', () => {
  const ui = require('../usage-insights.js');
  const { canonicalWorkspace } = require('../lib.js');
  const dayMs = 86400000;
  const base = new Date(2026, 11, 10, 12, 0, 0).getTime();
  const spaces = [
    { id: 'sd1', name: '安全渗透测试分析', primary_folder_path: 'D:\\proj\\pentest', create_folder_path: 'E:\\.workbuddy\\spaces\\x', deleted_at: base + dayMs, updated_at: base + dayMs },
    { id: 'spA', name: '空间甲', primary_folder_path: 'E:\\alpha', deleted_at: -1, updated_at: base },
    { id: 'spB', name: '空间乙', primary_folder_path: 'E:\\beta', deleted_at: -1, updated_at: base },
  ];
  const conversationHistory = {
    sAuto: [{ spaceId: 'sd1', at: base, reason: 'create' }, { spaceId: '-1', at: base + dayMs + 22, reason: 'detached' }],
    sMove: [{ spaceId: 'spA', at: base, reason: 'create' }, { spaceId: '-1', at: base + 2 * dayMs, reason: 'detached' }, { spaceId: 'spB', at: base + 2 * dayMs + 50, reason: 'create' }],
    sOut: [{ spaceId: 'spA', at: base, reason: 'create' }, { spaceId: '-1', at: base + 2 * dayMs, reason: 'detached' }],
  };
  const archive = ui.buildSpaceArchive({ spaces, conversationHistory, canonicalWorkspace });
  const meta = Object.create(null);
  const dir = ui.buildSessionDirectory([
    { id: 'sAuto', space_id: '', is_playground: 0, cwd: 'D:\\proj\\pentest' },
    { id: 'sMove', space_id: 'spB', is_playground: 0, cwd: 'E:\\alpha' },
  ], {
    canonicalWorkspace, spaceArchive: archive, workspaceMeta: meta,
    usageDaysBySession: {
      sAuto: ['2026-12-10', '2026-12-11', '2026-12-13'],
      sMove: ['2026-12-10', '2026-12-11', '2026-12-12', '2026-12-14'],
      sOut: ['2026-12-10', '2026-12-11', '2026-12-13', '2026-12-14'],
    },
    fallbacks: { sOut: { lastAt: base + 4 * dayMs } },
    wantedIds: new Set(['sAuto', 'sMove', 'sOut']),
  });
  const sAutoAfter = archive.resolve('sAuto', base + 3 * dayMs, { is_playground: 0, cwd: 'D:\\proj\\pentest' }, null);
  assert.notEqual(sAutoAfter.key, ui.NO_WORKSPACE_KEY, 'softDelete 后 22ms 的 detached 是删空间连带事件而非手动移出');
  assert.equal(sAutoAfter.spaceDeleted, true);
  assert.equal(sAutoAfter.key, dir.sAuto.workspaceKey);

  const keyOn = (entry, day) => {
    for (const sp of (entry.wsSpans || [])) if (day >= sp[0] && day <= sp[1]) return sp[2];
    return entry.workspaceKey;
  };
  assert.equal(keyOn(dir.sMove, '2026-12-10'), 'space:spA', '迁移前归空间甲');
  assert.equal(keyOn(dir.sMove, '2026-12-11'), 'space:spA');
  assert.equal(keyOn(dir.sMove, '2026-12-12'), 'space:spB', '迁移当天夜间用量归空间乙');
  assert.equal(keyOn(dir.sMove, '2026-12-13'), 'space:spB', '相邻 span 间无用量日已并入前段，不留区间空洞');
  assert.equal(keyOn(dir.sOut, '2026-12-11'), 'space:spA');
  assert.equal(keyOn(dir.sOut, '2026-12-13'), ui.NO_WORKSPACE_KEY, '已清除 sessions 行的会话手动移出空间后归入未在工作区');
  assert.ok(meta['space:spA'] && meta['space:spB'] && meta[ui.NO_WORKSPACE_KEY], 'workspaceMeta 收录全部历史区间的工作区描述');
});

test('is_playground 旧目录调用同样识别，零空间软删回退未关联工作区名称不虚构', () => {
  const ui = require('../usage-insights.js');
  const dir = ui.buildSessionDirectory([
    { id: 'p', title: 't', is_playground: 1, cwd: 'C:/Users/a/WorkBuddy AI/2026-12-01-08-00-00' },
  ], { wantedIds: new Set(['p']) });
  assert.equal(dir.p.workspaceKey, ui.NO_WORKSPACE_KEY, '即使未传 spaceArchive，is_playground=1 也不当工作区');
});
