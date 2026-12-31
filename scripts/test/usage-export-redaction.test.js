'use strict';
// 交互式离线用量看板导出脱敏：默认开启，手机号/会话/工作区/账号引用统一替换为稳定占位符。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..');
const injectSource = fs.readFileSync(path.join(scriptsDir, 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const { renderUsageExportHtml } = require('../usage-export-pack.js');

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, '切片锚点缺失: ' + startMarker.slice(0, 40));
  return source.slice(start, end);
}

function sampleRawSnapshot() {
  return {
    version: 1,
    language: 'zh',
    theme: { htmlAttrs: {}, bodyAttrs: {}, rootVars: { '--wb-bg-primary': '#1f1f1f' } },
    accountLabels: { '1234567890': '张三 13812345678' },
    token: {
      stats: {
        totals: { total: 1000, calls: 5 },
        accounts: [{ account: '1234567890', nickname: '张三 13812345678', total: 1000, calls: 5 }],
        dailyBreakdown: [{ day: '2026-12-28', account: '1234567890', model: 'kimi-k2.7', total: 1000 }],
        sessionBreakdown: [{ day: '2026-12-28', sessionId: 'sess-uuid-1', account: '1234567890', total: 1000, calls: 5 }],
        hourlyBreakdown: [{ day: '2026-12-28', hour: 10, account: '1234567890', total: 1000, calls: 5 }],
        sessionCwds: { 'sess-uuid-1': 'E:/WorkDaddy/secret-project' },
      },
      accounts: [{ uid: '1234567890', nickname: '13812345678' }],
    },
    credit: {
      available: true,
      accounts: [{ uid: '1234567890', nickname: '张三' }],
      job: {
        id: 'c1', from: '2026-12-01', to: '2026-12-29', current: '同步 13812345678',
        daily: [{ date: '2026-12-28', uid: '1234567890', used: 12.5, count: 3, models: { 'kimi-k2.7': { used: 12.5, count: 3 } } }],
        failures: [{ uid: '1234567890', nickname: '张三', error: '请求 13812345678 失败' }],
      },
    },
    insights: {
      ok: true,
      accounts: [{ uid: '1234567890', nickname: '张三', phone: '13812345678' }],
      creditDaily: [{ uid: '1234567890', date: '2026-12-28', used: 12.5, count: 3, models: {} }],
      creditSessionBreakdown: [{ day: '2026-12-28', sessionId: 'sess-uuid-1', account: '1234567890', credit: 12.5, calls: 3 }],
      creditHourlyBreakdown: [{ day: '2026-12-28', hour: 10, account: '1234567890', credit: 12.5, calls: 3 }],
      creditAttribution: { scope: { account: '全部账号', label: '全部账号' } },
      sessionDirectory: {
        'sess-uuid-1': {
          title: '和 13812345678 聊 secret-project 的报案材料',
          cwd: 'E:/WorkDaddy/secret-project',
          workspaceKey: 'cwd:e:/workdaddy/secret-project',
          workspaceName: 'secret-project 13812345678',
          workspacePath: 'E:/WorkDaddy/secret-project',
          account: '1234567890',
          isSpace: false, spaceDeleted: false, noWorkspace: false,
          wsSpans: [['2026-12-01', '2026-12-28', 'cwd:e:/workdaddy/secret-project']],
        },
      },
      workspaceMeta: {
        'cwd:e:/workdaddy/secret-project': { name: 'secret-project', path: 'E:/WorkDaddy/secret-project', isSpace: false, spaceDeleted: false, noWorkspace: false },
        '__no_workspace__': { name: '', path: '', isSpace: false, spaceDeleted: false, noWorkspace: true },
      },
    },
    modelIcons: { version: 1, models: {}, icons: {}, families: {} },
    initialView: { tab: 'credit', creditPeriod: '7', tokenPeriod: '7' },
  };
}

function loadSanitizer() {
  const fn = sliceBetween(injectSource, '      function exportSanitizeSnapshot(snapshot) {', '      function exportBuildSnapshot(');
  const sandbox = { JSON, Object, Array, String, Number, Math, RegExp, Date };
  vm.createContext(sandbox);
  vm.runInContext(fn + '\nthis.__sanitize = exportSanitizeSnapshot;', sandbox);
  return sandbox.__sanitize;
}

test('导出脱敏开关默认开启，手机号 会话标题 工作区与账号引用全部替换为稳定占位符', () => {
  const openStart = injectSource.indexOf('      function openUsageExport() {');
  const openEnd = injectSource.indexOf("      if (typeof MutationObserver === 'function') {", openStart);
  const openBlock = injectSource.slice(openStart, openEnd);
  assert.ok(openBlock.includes('<input type="checkbox" id="wbs-export-mask" data-export-mask checked>'), '脱敏开关默认勾选');
  assert.ok(openBlock.includes("esc(usTr('脱敏敏感信息'))"), '导出弹窗标题为脱敏开关');
  assert.ok(openBlock.includes('var maskSensitive = !!maskCheckbox.checked;'), '提交读取脱敏开关');
  assert.ok(openBlock.includes('exportBuildSnapshot(maskSensitive,'), '脱敏开关传入快照构造');
  assert.ok(injectSource.includes('return maskSensitive ? exportSanitizeSnapshot(snapshot) : snapshot;'), '脱敏开关决定是否清洗快照');
  assert.ok(!openBlock.includes('data-export-titles'), '旧的包含会话标题开关已移除');

  const sanitize = loadSanitizer();
  const clean = sanitize(sampleRawSnapshot());
  const serialized = JSON.stringify(clean);
  for (const secret of ['13812345678', '1234567890', '张三', 'secret-project', 'E:/WorkDaddy', 'sess-uuid-1', 'cwd:e:', '报案材料']) {
    assert.ok(!serialized.includes(secret), '脱敏快照不得泄露明文: ' + secret);
  }
  assert.equal(clean.accountLabels['masked-account-1'], '账号 1');
  assert.equal(clean.token.accounts[0].uid, 'masked-account-1');
  assert.equal(clean.token.stats.accounts[0].account, 'masked-account-1');
  assert.equal(clean.token.stats.accounts[0].nickname, '账号 1', 'token 统计账号昵称不得泄露');
  assert.equal(clean.token.stats.dailyBreakdown[0].account, 'masked-account-1');
  assert.equal(clean.token.stats.sessionBreakdown[0].account, 'masked-account-1');
  assert.equal(clean.token.stats.hourlyBreakdown[0].account, 'masked-account-1');
  assert.equal(clean.insights.creditDaily[0].uid, 'masked-account-1', '洞察积分日汇总 uid 不得泄露');
  assert.equal(clean.insights.creditHourlyBreakdown[0].account, 'masked-account-1');
  assert.equal(clean.insights.creditSessionBreakdown[0].account, 'masked-account-1');
  assert.equal(clean.insights.creditAttribution.scope.account, '全部账号', '语义范围值保持原样');
  assert.equal(clean.credit.job.daily[0].uid, 'masked-account-1');
  assert.equal(clean.credit.job.failures[0].nickname, '账号 1');
  assert.ok(clean.credit.job.failures[0].error.includes('138****5678'), '残留手机号按账号规则打码');
  assert.equal(clean.insights.accounts[0].phone, undefined, '账号明细不保留手机号字段');
  assert.equal(clean.token.stats.sessionBreakdown[0].sessionId, 'masked-session-1');
  assert.equal(clean.insights.creditSessionBreakdown[0].sessionId, 'masked-session-1');
  const dir = clean.insights.sessionDirectory['masked-session-1'];
  assert.equal(dir.title, '', '会话标题清空后前端显示未命名会话');
  assert.equal(dir.cwd, '');
  assert.equal(dir.workspacePath, '');
  assert.equal(dir.workspaceName, '');
  assert.equal(dir.account, 'masked-account-1');
  assert.equal(dir.workspaceKey, 'masked-workspace-1');
  assert.equal(JSON.stringify(dir.wsSpans), JSON.stringify([['2026-12-01', '2026-12-28', 'masked-workspace-1']]));
  assert.equal(clean.insights.workspaceMeta['masked-workspace-1'].name, '工作区 1');
  assert.equal(clean.insights.workspaceMeta['masked-workspace-1'].path, '');
  assert.equal(clean.insights.workspaceMeta.__no_workspace__.noWorkspace, true, '非工作区语义保留');
  assert.equal(clean.token.stats.totals.total, 1000, '统计数值不因脱敏改变');
  assert.equal(clean.insights.creditSessionBreakdown[0].credit, 12.5, '会话归属数值不因脱敏改变');
  assert.equal(clean.theme.rootVars['--wb-bg-primary'], '#1f1f1f', '主题变量保持原样');

  const enClean = sanitize(Object.assign(sampleRawSnapshot(), { language: 'en' }));
  assert.equal(enClean.accountLabels['masked-account-1'], 'Account 1');
  assert.equal(enClean.insights.workspaceMeta['masked-workspace-1'].name, 'Workspace 1');

  const html = renderUsageExportHtml(clean, { noCache: true });
  for (const secret of ['13812345678', '1234567890', '张三', 'secret-project', 'E:/WorkDaddy', 'sess-uuid-1', '报案材料']) {
    assert.ok(!html.includes(secret), '导出 HTML 不得包含明文: ' + secret);
  }
  assert.equal((html.match(/<script\b/g) || []).length, 2, '脱敏导出仍是单文件两个脚本块');
});
