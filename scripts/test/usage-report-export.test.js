'use strict';
// 交互式用量看板导出契约：与软件内共用同一份 inject.js 源码与样式、单文件离线、CSP 禁网、XSS 安全转义与隐私开关。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const scriptsDir = path.join(__dirname, '..');
const injectSource = fs.readFileSync(path.join(scriptsDir, 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');
const profiles = require('../profiles.js');
const { getUsageExportPack, renderUsageExportHtml, assembleUsageExportHtml, safeJsonForScript } = require('../usage-export-pack.js');

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, '切片锚点缺失: ' + startMarker.slice(0, 40));
  return source.slice(start, end);
}

function sampleSnapshot(overrides) {
  const snapshot = {
    version: 1,
    exportedAt: '2026-12-29T03:30:00.000Z',
    exportedAtMs: Date.parse('2026-12-29T03:30:00.000Z'),
    language: 'zh',
    theme: { htmlAttrs: { 'data-wbs-theme-id': 'dark', 'data-theme': 'dark', className: '' }, bodyAttrs: {}, rootVars: { '--wb-bg-primary': '#1f1f1f' } },
    accountLabels: { u1: '主账号' },
    token: {
      stats: {
        totals: { total: 198112, calls: 212, input: 123456, output: 23456 },
        daily: [{ day: '2026-12-28', total: 1000, calls: 3, input: 600, output: 200 }],
        dailyBreakdown: [],
        models: [{ model: 'deepseek-v4.1-flash', total: 198112, calls: 212 }],
        accounts: [{ account: 'u1', total: 198112, calls: 212 }],
      },
      accounts: [{ uid: 'u1', nickname: '主账号' }],
    },
    credit: {
      available: true,
      accounts: [{ uid: 'u1', nickname: '主账号' }],
      job: { id: 'c1', from: '2026-12-01', to: '2026-12-29', daily: [{ date: '2026-12-28', uid: 'u1', used: 12.5, count: 3, models: {} }] },
    },
    insights: {
      ok: true,
      creditDaily: [{ date: '2026-12-28', used: 12.5, count: 3 }],
      sessionDirectory: { s1: { title: '正常会话标题', workspaceName: 'WorkDaddy', workspaceKey: 'space:1' } },
    },
    initialView: { tab: 'credit', creditPeriod: '7', tokenPeriod: '7' },
  };
  return Object.assign(snapshot, overrides || {});
}

test('旧静态报表模板已移除，导出改走离线运行时接口与本地快照组装', () => {
  assert.ok(!injectSource.includes('function buildUsageReportHtml('), 'inject.js 不得再保留独立的静态月报模板');
  assert.ok(!injectSource.includes('function usageReportEsc('), 'inject.js 不得再保留独立的 usageReportEsc 模板函数');
  const start = injectSource.indexOf('      function openUsageExport() {');
  const end = injectSource.indexOf("      if (typeof MutationObserver === 'function') {", start);
  assert.ok(start > 0 && end > start, 'openUsageExport 必须存在');
  const openBlock = injectSource.slice(start, end);
  assert.ok(openBlock.includes("api('/api/usage-export-pack')"), '导出必须拉取离线运行时包');
  assert.ok(!openBlock.includes('/api/usage-report'), '前端导出不得再请求旧的 /api/usage-report 汇总接口');
  assert.ok(openBlock.includes('pack.beforeSnapshot + usageExportJsonForScript(snapshot) + pack.afterSnapshot'), '前端在本地拼装快照与运行时');
  assert.ok(injectSource.includes("wbsUsageTrack('feature', 'usage_export')"), '保留导出成功功能埋点');
  assert.ok(injectSource.includes("wbsUsageTrack('feature', 'token_stats')"), '保留打开看板埋点');
  assert.ok(injectSource.includes('data-usage-export'), '保留导出入口按钮');
  assert.ok(injectSource.includes('data-export-mask'), '导出弹窗提供敏感信息脱敏开关');
  assert.ok(profiles.BUILD_RUNTIME_FILES.includes('usage-export-pack.js'), '打包器必须进入四个产品的运行时清单');
  assert.ok(daemonSource.includes("p === '/api/usage-export-pack'"), '守护进程提供只读离线打包接口');
});

test('导出 HTML 内嵌的软件源码与当前 inject.js 逐字一致（不是另外一套）', () => {
  const pack = getUsageExportPack({ noCache: true });
  const html = renderUsageExportHtml(sampleSnapshot(), { noCache: true });
  const modalBlock = sliceBetween(injectSource, '    function onTokenStats() {', '    // ===== Tab 懒加载 =====');
  const chartStart = sliceBetween(injectSource, '    function formatTokenCount(value) {', '    // === 用量满足感洞察纯函数开始').slice(0, 2500);
  const insightBlock = sliceBetween(injectSource, '    // === 用量满足感洞察纯函数开始', '    function usageTimeSegmentHtml(kind) {');
  assert.ok(!modalBlock.toLowerCase().includes('</script'), 'onTokenStats 切片不应含闭合脚本标签');
  assert.ok(html.includes(modalBlock), '导出文件必须逐字包含 onTokenStats 原版函数');
  assert.ok(html.includes(chartStart), '导出文件必须包含原版图表辅助函数');
  assert.ok(html.includes(insightBlock), '导出文件必须包含原版满足感洞察纯函数');
  assert.ok(html.includes('function applyI18n(scope) {'), '英文模式复用原版 applyI18n');
  assert.ok(html.includes('var WBS_I18N_EN = {'), '内嵌完整英文词典');
  assert.ok(pack.css.includes('.wbs-us-badges-grid') && pack.css.includes('.wbs-heatmap-grid'), '内嵌完整 #wbs-style 与看板样式');
  assert.ok(html.includes('<style id="wbs-style">'), '样式放在原 id=wbs-style 下保持选择器一致');
});

test('导出文件为单文件离线 HTML：CSP 禁网、无外部脚本或样式引用', () => {
  const pack = getUsageExportPack({ noCache: true });
  const html = renderUsageExportHtml(sampleSnapshot(), { noCache: true });
  assert.ok(html.startsWith('<!doctype html>'));
  assert.ok(html.includes('connect-src \'none\'') && html.includes('default-src \'none\''), 'CSP 必须硬性禁止网络连接');
  assert.ok(!/<script[^>]+\bsrc\s*=/i.test(html), '不得引用外部脚本');
  assert.ok(!/<link[^>]+\bhref\s*=/i.test(html), '不得引用外部样式或资源');
  assert.ok(!/<img[^>]+\bsrc\s*=\s*["']https?:/i.test(html), '不得引用远程图片');
  assert.ok(pack.shellCss.includes('body.wbs-export-page'), '离线页外壳样式只调整容器铺法');
  assert.ok(!pack.runtimeScript.includes('buildUsageReportHtml'), '离线运行时不携带旧静态报表生成器');
});

test('快照 JSON 内嵌安全转义：用户标题或模型名无法闭合 script 执行脚本', () => {
  const attack = '</script><script>window.__wbsXssPwned = 1;</script><img src=x onerror="window.__wbsXssPwned=2">';
  const snapshot = sampleSnapshot({
    insights: { ok: true, sessionDirectory: { s1: { title: attack, workspaceName: '<b>space</b>' } } },
    token: { stats: { models: [{ model: attack, total: 10 }] }, accounts: [] },
  });
  const html = renderUsageExportHtml(snapshot, { noCache: true });
  const scriptOpens = (html.match(/<script\b/g) || []).length;
  const scriptCloses = (html.match(/<\/script>/gi) || []).length;
  assert.equal(scriptOpens, 2, '文件只应有快照与运行时两个 script 开标签');
  assert.equal(scriptCloses, 2, '攻击载荷不得增加闭合 script 标签');
  assert.ok(!html.includes('window.__wbsXssPwned = 1;</script>'), '脚本闭合载荷必须被转成 unicode 转义');
  assert.ok(html.includes('\\u003c/script>'), '小于号以 \\u003c 形式写入 JSON 阻断闭合标签');
  assert.equal(safeJsonForScript({ a: '</script>' }), '{"a":"\\u003c/script>"}');
  assert.equal(safeJsonForScript({ a: '\u2028\u2029' }), '{"a":"\\u2028\\u2029"}');
});

test('导出 HTML 在含安全桩的沙箱里可解析快照脚本且快照结构完整', () => {
  const snapshot = sampleSnapshot();
  const html = renderUsageExportHtml(snapshot, { noCache: true });
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 2, '两个内联脚本块');
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(scripts[0], sandbox);
  assert.equal(sandbox.window.__WBS_USAGE_EXPORT__.version, 1);
  assert.equal(sandbox.window.__WBS_USAGE_EXPORT__.insights.sessionDirectory.s1.title, '正常会话标题');
  assert.equal(sandbox.window.__WBS_USAGE_EXPORT__.token.stats.models[0].model, 'deepseek-v4.1-flash');
  assert.doesNotThrow(() => new vm.Script(scripts[1], { filename: 'offline-usage-runtime.js' }), '离线运行时必须是语法完整的脚本');
});

test('打包结果按文件签名缓存，assembleUsageExportHtml 与 renderUsageExportHtml 结果一致', () => {
  const a = getUsageExportPack();
  const b = getUsageExportPack();
  assert.equal(a, b, '同签名重复导出复用缓存的静态运行时');
  const snapshot = sampleSnapshot();
  assert.equal(assembleUsageExportHtml(a, snapshot), renderUsageExportHtml(snapshot));
});

test('工作区用量修复接线：后端读取 is_playground 与含软删 spaces、走空间档案，离线快照保留归属元数据', () => {
  const routeStart = daemonSource.indexOf("if (req.method === 'GET' && p === '/api/usage-insights') {");
  const routeEnd = daemonSource.indexOf("if (req.method === 'GET' && p === '/api/usage-export-pack')", routeStart);
  assert.ok(routeStart > 0 && routeEnd > routeStart);
  const route = daemonSource.slice(routeStart, routeEnd);
  assert.ok(route.includes('is_playground'), '会话查询必须带上官方 is_playground 以区分任务会话');
  assert.ok(route.includes('requestSessionFallbacks') && route.includes('readUsageChangesIndexMap'), '使用官方 requestId 账本补充精确归属');
  const daemonCodeNoComments = daemonSource.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.ok(!daemonCodeNoComments.includes('file-tree-manifests'), '绝不读取超大 file-tree-manifests');
  assert.ok(!route.includes("FROM spaces WHERE deleted_at IS NULL"), '工作区用量档案不能过滤掉软删工作区');
  assert.ok(route.includes('buildSpaceArchive') && route.includes('workspaceMeta'), '下发工作区档案元数据与空间归属解析结果');
  assert.ok(injectSource.includes("usTr('未在工作区')") && injectSource.includes("usTr('非工作区')") && injectSource.includes("esc(usTr('已删除'))"));

  const snapshot = sampleSnapshot();
  snapshot.insights.workspaceMeta = { __no_workspace__: { name: '', isSpace: false, noWorkspace: true } };
  snapshot.insights.sessionDirectory.s1 = { title: 't', workspaceKey: '__no_workspace__', noWorkspace: true, spaceDeleted: false, wsSpans: [['2026-12-01', '2026-12-20', 'space:1'], ['2026-12-21', '2026-12-28', '__no_workspace__']] };
  snapshot.insights.sessionDirectory.d1 = { title: '已删空间会话', workspaceKey: 'delws:e:/比赛/x', workspaceName: '已删项目', spaceDeleted: true, isSpace: true };
  const html = renderUsageExportHtml(snapshot, { noCache: true });
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const sb = { window: {} };
  vm.createContext(sb);
  vm.runInContext(scripts[0], sb);
  const snapOut = sb.window.__WBS_USAGE_EXPORT__;
  assert.equal(snapOut.insights.workspaceMeta.__no_workspace__.noWorkspace, true, '离线快照透传 workspaceMeta');
  assert.ok(Array.isArray(snapOut.insights.sessionDirectory.s1.wsSpans), '离线快照透传会话跨区间 wsSpans');
  assert.equal(snapOut.insights.sessionDirectory.d1.spaceDeleted, true, '离线快照透传已删工作区标识');
});

test('导出新增中英文案都有完整英文译文且无中文残留', () => {
  const i18nStart = injectSource.indexOf('var WBS_I18N_EN = {');
  const i18nEnd = injectSource.indexOf('function wbsIsBuiltinAutomation', i18nStart);
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(i18nStart, i18nEnd), sandbox);
  for (const text of ['导出交互用量看板', '与软件内一致的交互看板', '单文件离线 HTML 打开即可使用', '页签与周期切换', '图表与热力悬浮',
    '徽章与巅峰日下钻', '会话搜索与排序', '脱敏敏感信息', '勾选后手机号 会话标题 工作区名称与路径替换为占位符 方便对外分享',
    '正在汇总本地用量快照', '正在等待积分任务空闲', '正在同步积分数据', '正在生成离线看板文件', '导出资源不可用 请重启软件后重试',
    '未在工作区', '非工作区', '未绑定项目目录的会话', '已删除工作区', '已删除工作区 保留近一年用量']) {
    const en = sandbox.wbsTranslateString(text, 'en');
    assert.ok(en && !/[\u4e00-\u9fff]/.test(en), '英文译文缺失: ' + text + ' -> ' + en);
  }
});

function createIconSandbox() {
  const sandbox = {
    Object, Array, String, Number, Math, JSON, Date, isFinite, RegExp,
    esc: (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    escAttr: (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'),
    formatTokenCount: (v) => String(Math.round(Number(v) || 0)),
    wbsTranslateString: (s) => String(s),
    // 故意不提供 window / document，验证纯函数切片在离线单测与渲染路径中不依赖 DOM 全局。
  };
  const start = injectSource.indexOf('    var usageSparkSeq = 0;');
  const end = injectSource.indexOf('    function wireUsagePies', start);
  assert.ok(start > 0 && end > start, '图标与图表切片锚点存在');
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) +
    '\nthis.__iconApi = { usagePieHtml, usageStatsSetIconCatalog, usageStatsModelIconHtml, usageStatsExportModelIcons, usageStatsRefreshIconSlots };', sandbox);
  return sandbox.__iconApi;
}

const ICON_SVG_A = '<svg viewBox="0 0 16 16"><path d="M1 1h6v6H1z" fill="#3970FB"/></svg>';
const ICON_SVG_B = '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5" fill="#10A37F"/></svg>';

test('模型图标前端目录：位点分级、XSS 拒绝、currentColor 去变量、品牌族兜底与导出往返', () => {
  const api = createIconSandbox();
  const rows = [{ label: 'minimax-m3', value: 10, calls: 2 }];
  const fiveArg = api.usagePieHtml(rows, '模型用量', '积分', String, '空');
  const sixArg = api.usagePieHtml(rows, '模型用量', '积分', String, '空', true);
  assert.ok(!fiveArg.includes('data-us-icon-label') && !fiveArg.includes('wbs-us-model-ico'), '账号卡（5 参）不带模型图标位');
  assert.ok(sixArg.includes('data-us-icon-label="minimax-m3"') && sixArg.includes('wbs-us-model-ico is-letter'), '模型卡（6 参 true）带图标位，无目录时先渲染字母占位');

  for (const bad of [
    { type: 'svg', markup: '<svg onload="alert(1)"></svg>' },
    { type: 'svg', markup: '<svg><script>alert(1)</script></svg>' },
    { type: 'svg', markup: '<svg><a href="https://evil.example">x</a></svg>' },
    { type: 'svg', markup: '<svg><path fill="url(http://evil.example/x)"/></svg>' },
    { type: 'img', src: 'https://evil.example/x.png' },
    { type: 'img', src: 'file:///C:/x.png' },
  ]) {
    assert.equal(api.usageStatsSetIconCatalog({ version: 9, models: { m: { icon: bad } }, families: {}, icons: {} }), true);
    const html = api.usageStatsModelIconHtml('m', '');
    assert.ok(!html.includes('onload') && !html.includes('<script') && !html.includes('evil.example') && !html.includes('file:') && !html.includes('is-img'), '危险图标描述符被拒绝并回退: ' + html);
  }

  const png = 'data:image/png;base64,iVBORw0KGgo=';
  assert.equal(api.usageStatsSetIconCatalog({
    ok: true, version: 10,
    icons: {
      i1: { type: 'svg', markup: '<svg viewBox="0 0 16 16"><path d="M2 2h5v5H2z" fill="var(--cb-text)"/></svg>' },
      i2: { type: 'svg', markup: ICON_SVG_B },
      i3: { type: 'img', src: png },
      bad1: { type: 'svg', markup: '<svg onload="x"></svg>' },
    },
    models: {
      'deepseek-v4.1-flash': { i: 'i1', k: '' },
      'pic-model': { i: 'i3', k: '' },
      'bad-ref': { i: 'bad1', k: '' },
      'kimi-k2.7': { i: '', k: 'kimi' },
    },
    families: { kimi: 'i2', minimax: { type: 'svg', markup: ICON_SVG_A }, hunyuan: 'i2', default: 'i2' },
  }), true);

  const ds = api.usageStatsModelIconHtml('deepseek-v4.1-flash', '');
  assert.ok(ds.includes('is-svg') && ds.includes('<svg') && !ds.includes('var(') && ds.includes('currentColor'), 'CSS var 剥离为 currentColor 且补齐根 fill');
  assert.ok(api.usageStatsModelIconHtml('pic-model', '').includes('<img src="' + png + '" alt="" />'), 'base64 位图渲染安全 <img>');
  const badRefHtml = api.usageStatsModelIconHtml('bad-ref', '');
  assert.ok(!badRefHtml.includes('onload') && badRefHtml.includes('cx="8"'), '被拒 ref 不渲染恶意 SVG，回退 default 族图标');

  // 下架与未知模型：品牌族兜底（minimax / hunyuan->hy）、iconKey 兜底、colon 尾段、default 兜底
  const mm = api.usageStatsModelIconHtml('minimax-m9-never-listed', '');
  assert.ok(mm.includes('M1 1h6v6H1z'), '未直接收录的 minimax 新型号用 minimax 品牌族图标');
  assert.ok(api.usageStatsModelIconHtml('hy4.1-flash', '').length > 0 && !api.usageStatsModelIconHtml('hy4.1-flash', '').includes('is-letter'), 'hy 短前缀映射到 hunyuan');
  assert.ok(api.usageStatsModelIconHtml('vendor:kimi-k3', '').includes('10A37F') || api.usageStatsModelIconHtml('vendor:kimi-k3', '').includes('is-svg'), 'colon 尾段命中品牌');
  const unknown = api.usageStatsModelIconHtml('totally-unknown-xyz', '');
  assert.ok(unknown.includes('10A37F') || unknown.includes('fill="currentColor"'), '未知型号回退 default 图标');

  const exportShape = api.usageStatsExportModelIcons();
  const fresh = createIconSandbox();
  assert.equal(fresh.usageStatsSetIconCatalog(JSON.parse(JSON.stringify(exportShape))), true, '导出快照图标目录可无损重放');
  assert.equal(fresh.usageStatsModelIconHtml('deepseek-v4.1-flash', ''), ds, '离线重放后与软件内渲染一致');
  assert.equal(fresh.usageStatsModelIconHtml('minimax-m9-never-listed', ''), mm, '离线重放后品牌族一致');

  // 纯无目录环境：字母兜底防 XSS，绝不拼接原始标签
  const bare = createIconSandbox();
  const xssLetter = bare.usageStatsModelIconHtml('<img src=x onerror=alert(1)>', '');
  assert.ok(!xssLetter.includes('<img') && !xssLetter.includes('onerror') && xssLetter.includes('>I</span>'), '字母兜底只取白名单字母数字');
  assert.ok(bare.usageStatsModelIconHtml('###', '').includes('>?<'), '无有效首字符回退 ?');
});

test('图标位就地刷新只改 innerHTML 变化的位点，保留 DOM 节点与展开状态', () => {
  const api = createIconSandbox();
  api.usageStatsSetIconCatalog({ ok: true, version: 1, icons: { a: { type: 'svg', markup: ICON_SVG_A } }, models: { m1: { i: 'a', k: '' }, m2: { i: 'a', k: '' } }, families: {} });
  const currentHtml = api.usageStatsModelIconHtml('m1', '');
  let writes1 = 0, writes2 = 0;
  const slot1 = { getAttribute: (k) => (k === 'data-us-icon-label' ? 'm1' : ''), _h: 'stale' };
  Object.defineProperty(slot1, 'innerHTML', { get() { return this._h; }, set(v) { writes1++; this._h = v; } });
  const slot2 = { getAttribute: (k) => (k === 'data-us-icon-label' ? 'm2' : ''), _h: currentHtml };
  Object.defineProperty(slot2, 'innerHTML', { get() { return this._h; }, set(v) { writes2++; this._h = v; } });
  const root = { querySelectorAll: (sel) => (sel === '[data-us-icon-label]' ? [slot1, slot2] : []) };
  assert.equal(api.usageStatsRefreshIconSlots(root), 1);
  assert.equal(writes1, 1, '内容变化的槽位更新一次');
  assert.equal(writes2, 0, '已是最新的槽位绝不重写 innerHTML（避免闪烁/丢焦点）');
  assert.equal(api.usageStatsRefreshIconSlots(root), 0, '再次刷新零写入');
  assert.equal(api.usageStatsRefreshIconSlots(null), 0, '空根节点安全返回 0');
});

test('离线导出携带内嵌模型图标目录，CSP/脚本数量/离线适配器保持契约', () => {
  const modelIcons = {
    version: 123,
    models: { 'deepseek-v4.1-flash': { i: 'e1', k: '' } },
    icons: { e1: { type: 'svg', markup: ICON_SVG_A } },
    families: { deepseek: { type: 'svg', markup: ICON_SVG_A } },
  };
  const html = renderUsageExportHtml(sampleSnapshot({ modelIcons }), { noCache: true });
  assert.equal((html.match(/<script\b/g) || []).length, 2, '内嵌图标后仍只有两个 script 开标签');
  assert.equal((html.match(/<\/script>/gi) || []).length, 2);
  assert.ok(html.includes('img-src data: blob:'), 'CSP 允许 data: 图片且不允许 http 图片');
  assert.ok(html.includes('window.__WBS_USAGE_MODEL_ICONS__ = SNAP.modelIcons || null;'));
  assert.ok(html.includes('window.__WBS_USAGE_ICONS_OFFLINE__ = true;'), '离线环境显式开启离线图标模式');
  assert.ok(html.includes("if (clean === '/api/model-icons')"), '离线 api() 本地应答 /api/model-icons');
  assert.ok(!/<img[^>]+\bsrc\s*=\s*["']https?:/i.test(html), '静态 HTML 不含 http 图片');
  assert.ok(!html.includes('<img src="https:'), '图标目录内联 JSON 不包含远程图片');

  const pack = getUsageExportPack({ noCache: true });
  assert.ok(pack.runtimeScript.includes('function usageStatsModelIconHtml('), '运行时逐字包含图标渲染函数');
  const modalBlock = sliceBetween(injectSource, '    function onTokenStats() {', '    // ===== Tab 懒加载 =====');
  assert.ok(pack.runtimeScript.includes(modalBlock), '运行时逐字包含带图标刷新的 onTokenStats');
});

test('模型图标位点分级与生命周期源码契约：只挂模型位、关闭清定时器、手动刷新强拉、离线不轮询', () => {
  assert.ok(injectSource.includes("'模型用量', '积分', fmtCredits, '暂无模型数据', true)"), '积分模型卡开启图标');
  assert.ok(injectSource.includes("'账号用量', '积分', fmtCredits, '暂无账号数据')"), '积分账号卡保持 5 参');
  assert.ok(injectSource.includes("'模型用量', 'Token', formatTokenCount, '暂无模型数据', true)"), 'Token 模型卡开启图标');
  assert.ok(injectSource.includes("'账号用量', 'Token', formatTokenCount, '暂无账号数据')"), 'Token 账号卡保持 5 参');
  assert.ok(!injectSource.includes("'暂无账号数据', true)"), '积分/Token 账号排行均不带模型图标');
  assert.ok(injectSource.includes("mode === 'model' && group.key") && injectSource.includes("iconLabel: mode === 'model' ? group.key : ''"), '趋势仅按模型模式给图例与 tooltip 图标标识');
  assert.ok(injectSource.includes('(!line.merged && line.key)') && injectSource.includes("(!series[s].merged && series[s].key) ? series[s].key : ''"), '堆叠图与 tooltip 排除合并的其他行');

  const peakFn = sliceBetween(injectSource, '      function usPeakDayDetailHtml(', '      function ');
  const modelIdx = peakFn.indexOf('data-us-icon-label');
  const sessIdx = peakFn.indexOf('sessRows');
  assert.ok(modelIdx > 0 && sessIdx > modelIdx, '巅峰日下钻图标位在 modelRows 段');
  assert.ok(!peakFn.slice(sessIdx).includes('data-us-icon-label'), '巅峰日会话行不带模型图标');

  const closeFn = sliceBetween(injectSource, '      function closeStats() {', '      mask.__wbsClose = closeStats;');
  assert.ok(closeFn.includes('clearInterval(modelIconPollTimer)') && closeFn.includes('clearTimeout(modelIconRetryTimer)'), '关闭看板清理图标轮询与重试定时器');
  const modalBlock = sliceBetween(injectSource, '    function onTokenStats() {', '    // ===== Tab 懒加载 =====');
  assert.ok(modalBlock.includes("refreshModelIcons(true);\n        loadUsageInsights(true);"), '手动刷新按钮强制重拉图标准确');
  assert.ok(modalBlock.includes("if (!usageStatsIconsOfflineMode() && typeof api === 'function') {\n        modelIconPollTimer = setInterval("), '仅在线模式启动 30s 图标轮询');
  assert.ok(modalBlock.includes('modelIcons: usageStatsExportModelIcons(),'), '导出快照内嵌当前图标目录');
  assert.ok(modalBlock.includes('iconCatalogPromise') && modalBlock.includes("api('/api/model-icons')"), '导出前补齐未加载的图标目录');
  const cssPart = sliceBetween(injectSource, "    '.wbs-us-ico-slot{", "].join('');");
  assert.ok(cssPart.includes('.wbs-us-model-ico{') && cssPart.includes('color:var(--us-text-1)') && !cssPart.includes('--wb-bg-primary:'), '图标样式使用 --us-* 主题变量且不写死颜色');
});
