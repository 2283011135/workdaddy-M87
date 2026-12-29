'use strict';
// 用量图表行为契约：堆叠分桶补齐空桶与归并、热力图日周汇总与渲染。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8')
  .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

function extract(startMarker, endMarker, expose, extra) {
  const start = injectSource.indexOf(startMarker);
  const end = injectSource.indexOf(endMarker, start);
  assert.ok(start > 0 && end > start, '源码切片缺失: ' + startMarker);
  const sandbox = { module: { exports: {} }, Object, Array, String, Number, Math, JSON, Date, isFinite, ...(extra || {}) };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\n' + expose, sandbox);
  return sandbox.__api;
}

const stackApi = () => extract('function usageStackBuckets', 'function conversationUsageHeadline', 'this.__api = { usageStackBuckets };');
const heatApi = () => extract('function tokenDaysFromStats', 'function heatCellDetailText',
  'this.__api = { tokenDaysFromStats, usageHeatmapData, usageHeatmapWeeksData, usageHeatLevel };');

const days = [
  { title: '2026-12-01', label: '12-01' }, { title: '2026-12-02', label: '12-02' },
  { title: '2026-12-03', label: '12-03' }, { title: '2026-12-04', label: '12-04' },
];

test('堆叠分桶补齐空桶，日/周/月共用同一份汇总', () => {
  const api = stackApi();
  const data = api.usageStackBuckets(days, [
    { day: '2026-12-01', model: 'model-a', value: 10 },
    { day: '2026-12-03', model: 'model-b', value: 5 },
  ], 'day', 6);
  assert.equal(data.buckets.length, 4);
  assert.equal(data.buckets.map((bucket) => bucket.label).join(','), '12-01,12-02,12-03,12-04');
  assert.equal(data.buckets[1].total, 0, '没有调用的日子保留为 0');
  assert.equal(data.buckets[0].values['model-a'], 10);
  assert.equal(data.buckets[0].values['model-b'], undefined, '桶内只保留当天出现的模型');

  const records = [{ day: '2026-12-01', model: 'model-a', value: 10 }, { day: '2026-12-04', model: 'model-a', value: 20 }];
  const week = api.usageStackBuckets(days, records, 'week', 6);
  assert.equal(week.buckets.length, 1);
  assert.equal(week.buckets[0].key, '2026-11-30', '2026-12-01 属于 11-30 起的一周');
  assert.equal(week.buckets[0].total, 30);
  const month = api.usageStackBuckets(days, records, 'month', 6);
  assert.equal(month.buckets.length, 1);
  assert.equal(month.buckets[0].key, '2026-12');
  assert.equal(month.buckets[0].label, '2026-12');
});

test('模型超过 6 个并入其他，空模型名归未识别，区间外记录不新增桶', () => {
  const api = stackApi();
  const records = Array.from({ length: 9 }, (_, index) => ({ day: '2026-12-02', model: 'model-' + index, value: index + 1 }));
  const data = api.usageStackBuckets(days, records, 'day', 6);
  assert.equal(data.series.length, 7, '6 个模型加其他');
  assert.equal(data.series[6].label, '其他');
  assert.equal(data.series[6].value, 6, '尾部三个模型并入其他');
  assert.equal(data.buckets[1].values[data.series[6].key], 6, '其他也参与桶内堆叠');
  assert.equal(data.buckets[1].total, 45, '总量不受归并影响');

  const sparse = api.usageStackBuckets(days, [
    { day: '2026-12-01', model: '', value: 7 }, { day: '2026-11-20', model: 'old-model', value: 99 },
  ], 'day', 6);
  assert.equal(sparse.series.length, 1);
  assert.equal(sparse.series[0].label, '未识别模型');
  assert.equal(sparse.buckets.length, 4, '区间外记录不能新增桶');
});

test('热力图数据铺平、按周合并与分级', () => {
  const api = heatApi();
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  const todayKey = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
  const filled = api.tokenDaysFromStats({
    daily: [{ day: todayKey, calls: 2, input: 10, output: 5, cacheRead: 7, cacheWrite: 3, total: 18 }],
  }, 3);
  assert.equal(filled.length, 3);
  assert.equal(filled[2].title, todayKey, '最后一天是今天');
  assert.ok(filled[0].title < filled[1].title && filled[1].title < filled[2].title);
  assert.equal(filled[2].value, 18, 'total 优先');
  assert.equal(filled[2].calls, 2);
  assert.equal(filled[2].cacheRead, 7);
  assert.equal(filled[0].value, 0, '没有记录的日子补 0');

  const weeks = api.usageHeatmapWeeksData([
    { title: '2026-11-30', value: 10, calls: 1, input: 6, output: 2, cacheRead: 2, cacheWrite: 0 },
    { title: '2026-12-06', value: 20, calls: 2, input: 12, output: 4, cacheRead: 4, cacheWrite: 0 },
    { title: '2026-12-07', value: 5, calls: 1, input: 3, output: 1, cacheRead: 1, cacheWrite: 0 },
  ]);
  assert.equal(weeks.total, 2, '周一到周日算一周');
  assert.equal(weeks.weeks[0].key, '2026-11-30');
  assert.equal(weeks.weeks[0].value, 30);
  assert.equal(weeks.weeks[0].activeDays, 2);
  assert.equal(weeks.weeks[1].key, '2026-12-07');
  assert.equal(weeks.activeWeeks, 2);
  assert.equal(weeks.peak.key, '2026-11-30', '最高单周取总量最大的一周');

  [0, 1, 2, 3, 4].forEach((level, index) => assert.equal(api.usageHeatLevel([0, 1, 30, 60, 100][index], 100), level));
});

test('日视图与周视图渲染出可悬停的格子', () => {
  const api = extract('function tokenDaysFromStats', 'function renderUsageStack(',
    'this.__api = { renderUsageHeatmap, renderUsageWeeklyHeatmap };', {
      esc: (value) => String(value == null ? '' : value), escAttr: (value) => String(value == null ? '' : value),
      formatTokenCount: (value) => String(value == null ? 0 : value), window: { innerWidth: 1440, innerHeight: 900 },
    });
  const container = () => ({ innerHTML: '', querySelector() { return null; }, addEventListener() {}, closest() { return null; } });
  const daily = container();
  api.renderUsageHeatmap(daily, [
    { title: '2026-11-30', value: 10, calls: 1, input: 6, output: 2, cacheRead: 2, cacheWrite: 0 },
    { title: '2026-12-01', value: 0 },
    { title: '2026-12-06', value: 20, calls: 2, input: 12, output: 4, cacheRead: 4, cacheWrite: 0 },
  ], (value) => String(value));
  assert.match(daily.innerHTML, /活跃天数<\/span><strong>2 \/ 3/);
  assert.match(daily.innerHTML, /data-heat-level="4"/, '最高单日是最深一级');
  assert.match(daily.innerHTML, /data-heat-detail="调用 1 输入 6 输出 2 缓存读取 2 缓存写入 0"/, '悬浮详情带四项构成');
  assert.match(daily.innerHTML, /data-heat-label="2026-12-06"/);

  const weekly = container();
  api.renderUsageWeeklyHeatmap(weekly, [
    { title: '2026-11-30', value: 10, calls: 1, input: 6, output: 2, cacheRead: 2, cacheWrite: 0 },
    { title: '2026-12-06', value: 20, calls: 2, input: 12, output: 4, cacheRead: 4, cacheWrite: 0 },
    { title: '2026-12-07', value: 5, calls: 1, input: 3, output: 1, cacheRead: 1, cacheWrite: 0 },
  ], (value) => String(value));
  assert.match(weekly.innerHTML, /wbs-heatmap-weekcell/, '周视图一格一周');
  assert.match(weekly.innerHTML, /活跃周数<\/span><strong>2 \/ 2/);
  assert.match(weekly.innerHTML, /最高单周<\/span><strong>11-30 起 30/);
});

test('热力图保留期覆盖一年，浮层不再残留热力图档位', () => {
  const tokenStats = fs.readFileSync(path.join(__dirname, '..', 'token-stats.js'), 'utf8');
  assert.match(tokenStats, /const MAX_CACHE_DAYS = 366;/, '保留期覆盖一年');
  assert.doesNotMatch(injectSource, /data-overlay-heat-range|function renderOverlayHeat|function loadOverlayHeat/, '浮层热力图整段移除');
});

const chartApi = () => extract('    var usageSparkSeq = 0;', '    function wireUsagePies',
  'this.__api = { usageNiceScale, usageAxisTickText, usageRgba, usageMonotoneSegments, usageTraceMonotone, usageSparklineSvg, usageDeltaChipHtml, usageTrendChartHtml, usageStackHtml, usageHeatSectionHtml, usagePieData, usagePieHtml };',
  {
    esc: (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    escAttr: (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'),
    formatTokenCount: (v) => String(Math.round(Number(v) || 0)),
    wbsTranslateString: (s) => String(s).replace('展开其余 ', 'Show ').replace(/ 个$/, ' more'),
  });

test('Y 轴刻度采用统一量级后缀且不重叠，数值刻度四舍五入干净', () => {
  const api = chartApi();
  assert.deepEqual(JSON.parse(JSON.stringify(api.usageNiceScale(0))), { step: 1, yMax: 1, ticks: [0, 1] });
  [6e8, 4e8, 1.25e9, 5993, 0.6, 173].forEach((max) => {
    const scale = api.usageNiceScale(max);
    assert.ok(scale.yMax >= max, 'yMax 必须容纳最大值: ' + max);
    assert.ok(scale.ticks.length - 1 <= 4, '最多 4 个间隔避免标签拥挤');
    const labels = scale.ticks.map((t) => api.usageAxisTickText(t, scale.step, scale.yMax));
    assert.equal(new Set(labels).size, labels.length, '相邻刻度文案不得重复: ' + labels.join(','));
  });
  assert.deepEqual(JSON.parse(JSON.stringify(api.usageNiceScale(6e8).ticks.map((t) => api.usageAxisTickText(t, 2e8, 6e8)))), ['0', '200M', '400M', '600M'], '6 亿以内用 M 而不是 0.2B');
  assert.equal(api.usageAxisTickText(0.5, 0.25, 1), '0.5');
  assert.equal(api.usageAxisTickText(1, 0.25, 1), '1', '整数刻度去掉小数尾零');
});

test('画布颜色解析拒绝 var/color-mix，折线单调插值与迷你图不产生 NaN', () => {
  const api = chartApi();
  assert.equal(api.usageRgba('var(--us-series-1)', 0.5), '');
  assert.equal(api.usageRgba('color-mix(in srgb, #000 50%, #fff)', 0.5), '');
  assert.equal(api.usageRgba('#d97757', 0.2), 'rgba(217,119,87,0.2)');
  assert.equal(api.usageRgba('rgba(16, 24, 40, 0.5)'), 'rgba(16,24,40,0.5)', '未指定 alpha 时保留原透明度');
  const coords = [[0, 180], [60, 40], [120, 90], [180, 10], [240, 175]];
  const segs = api.usageMonotoneSegments(coords);
  assert.equal(segs.length, coords.length - 1);
  segs.forEach((s) => Object.keys(s).forEach((k) => assert.ok(Number.isFinite(s[k]), '贝塞尔控制点不能是 NaN')));
  const calls = [];
  api.usageTraceMonotone({ moveTo: (...a) => calls.push(a), bezierCurveTo: (...a) => calls.push(a) }, coords);
  assert.equal(calls.length, coords.length);
  calls.flat().forEach((n) => assert.ok(Number.isFinite(n)));

  const spark = api.usageSparklineSvg([3, 9, 2, 12], 'var(--us-series-1)');
  assert.match(spark, /^<svg class="wbs-us-spark"/);
  assert.match(spark, /vector-effect="non-scaling-stroke"/);
  assert.ok(!spark.includes('NaN'), '迷你图路径无 NaN');
  assert.equal(api.usageSparklineSvg([], 'var(--us-series-1)'), '');
});

test('环比徽标抑制零基数并封顶，多序列浮层列对齐，展开排行默认收起第七名之后', () => {
  const api = chartApi();
  assert.equal(api.usageDeltaChipHtml(100, 0, '对比昨日'), '', '上期为 0 不显示环比');
  assert.equal(api.usageDeltaChipHtml(1100, 1, '对比昨日').includes('999%+'), true, '极端涨幅封顶');
  assert.match(api.usageDeltaChipHtml(101, 100, ''), /▲ 1\.0%/);
  assert.match(api.usageDeltaChipHtml(100, 100, ''), /is-flat/);

  const html = api.usagePieHtml(Array.from({ length: 10 }, (_, i) => ({ label: 'model-' + i, value: 100 - i, calls: 10 })), '模型用量', 'Token', String, '空');
  assert.ok(!html.includes('wbs-pie-slice') && !html.includes('<svg'), '分布卡片用排行条而不是饼图');
  assert.match(html, /data-pie-index="6">/);
  assert.match(html, /data-pie-index="7" hidden>/);
  assert.match(html, /data-rest="3"/);
  assert.equal((html.match(/wbs-us-rank-row/g) || []).length, 10);
  assert.match(html, /data-wbs-i18n-skip="1"/);
  const xss = api.usagePieHtml([{ label: '<img src=x>', value: 5, calls: 1 }], '模型用量', 'Token', String, '空');
  assert.ok(!xss.includes('<img'), '模型名必须转义');

  assert.match(api.usageTrendChartHtml('趋势', true), /data-trend-mode="model"/);
  assert.match(api.usageStackHtml(), /data-stack-grain="week"/);
  assert.match(api.usageHeatSectionHtml(), /data-heat-range="180"/);
});

test('热力图月份按周代表日对齐列，星期标签落在 1/3/5 行，固定方格尺寸变量存在', () => {
  const api = extract('function tokenDaysFromStats', 'function renderUsageStack(',
    'this.__api = { renderUsageHeatmap };', {
      esc: (v) => String(v == null ? '' : v), escAttr: (v) => String(v == null ? '' : v),
      formatTokenCount: (v) => String(v == null ? 0 : v), window: { innerWidth: 1440, innerHeight: 900 },
    });
  const container = { innerHTML: '', querySelector() { return null; }, addEventListener() {}, closest() { return null; } };
  const heatDays = [];
  for (let d = new Date(2026, 11, 28); d <= new Date(2027, 0, 11); d.setDate(d.getDate() + 1)) {
    const key = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    heatDays.push({ title: key, value: key === '2027-01-01' ? 5 : 1, calls: 1 });
  }
  api.renderUsageHeatmap(container, heatDays, String);
  assert.match(container.innerHTML, /class="wbs-heatmap-grid"/);
  assert.match(container.innerHTML, /grid-column-start:1;grid-column-end:span 4">12月<\/span>/, '首周周四为 12-31 标 12 月');
  assert.match(container.innerHTML, /grid-column-start:2;grid-column-end:span 4">1月<\/span>/, '1 月从第 2 列真正开始，不错位到第 4 列');
  assert.match(container.innerHTML, /<span style="grid-row:1">一<\/span><span style="grid-row:3">三<\/span><span style="grid-row:5">五<\/span>/);
  assert.match(container.innerHTML, /--us-heat-cell:\d+(\.\d+)?px/);
});

test('用量统计外壳与积分热力单任务契约：顶栏返回、无底部关闭栏、不并发抢积分任务', () => {
  const otStart = injectSource.indexOf('    function onTokenStats() {');
  const start = injectSource.indexOf('      mask.innerHTML = ', otStart);
  const end = injectSource.indexOf('      root.appendChild(mask);', start);
  assert.ok(otStart > 0 && start > otStart && end > start, '用量统计外壳赋值片段存在');
  const shell = injectSource.slice(start, end);
  assert.match(shell, /data-token-close/);
  assert.match(shell, /data-usage-period-group="credit"/);
  assert.match(shell, /data-usage-period-group="token" hidden/);
  assert.ok(!shell.includes('wbs-modal-actions'), '底部关闭栏已移除');

  const heatStart = injectSource.indexOf('      var creditHeatState = ');
  const heatEnd = injectSource.indexOf('      function renderCredits() {', heatStart);
  assert.ok(heatStart > 0 && heatEnd > heatStart);
  assert.ok(!injectSource.slice(heatStart, heatEnd).includes('/api/credit-stats'), '积分热力只复用统一查询任务，不单独发任务抢槽位');

  const roStart = injectSource.indexOf('    function observeUsageChartResize(');
  const roEnd = injectSource.indexOf('    function usageFillTooltipRows(', roStart);
  assert.match(injectSource.slice(roStart, roEnd), /requestAnimationFrame/, 'ResizeObserver 回调必须经 rAF 延迟写布局');

  const i18nStart = injectSource.indexOf('var WBS_I18N_EN = {');
  const i18nEnd = injectSource.indexOf('function wbsIsBuiltinAutomation(');
  const sb = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(sb);
  vm.runInContext(injectSource.slice(i18nStart, i18nEnd), sb);
  assert.equal(sb.wbsTranslateString('日均 1,999.55', 'en'), 'Daily avg 1,999.55');
  assert.equal(sb.wbsTranslateString('展开其余 5 个', 'en'), 'Show 5 more');
  assert.equal(sb.wbsTranslateString('对比前 7 天', 'en'), 'vs prior 7 days');
});

const insightPureApi = () => extract('// === 用量满足感洞察纯函数开始', 'function usageTimeSegmentHtml(kind) {',
  'this.__api = { usInsightDayRange, usInsightShiftDay, usInsightWeekdayKey, usInsightFormatDayLabel, usInsightShortWs, usInsightDailyDelight, usInsightHourlyRhythm, usInsightMilestones };');

test('近一年满足感纯函数：连击宽限、最长纪录、巅峰日与十枚徽章进度', () => {
  const api = insightPureApi();
  assert.equal(api.usInsightShiftDay('2026-12-01', -1), '2026-11-30');
  assert.equal(api.usInsightFormatDayLabel('2026-12-20', false), '12 月 20 日');
  assert.equal(api.usInsightFormatDayLabel('2026-12-20', true), 'Dec 20');
  assert.equal(api.usInsightShortWs('D:\\work\\team\\demo'), 'team/demo');
  const items = [
    { date: '2026-12-01', value: 10, count: 1 }, { date: '2026-12-02', value: 90, count: 5 },
    { date: '2026-12-03', value: 40, count: 2 }, { date: '2026-12-05', value: 20, count: 1 },
  ];
  const d = api.usInsightDailyDelight(items, '2026-12-01', '2026-12-05', '2026-12-05');
  assert.equal(d.activeDays, 4);
  assert.equal(d.currentStreak, 1, '12-04 断档 12-05 有量则当前连击为 1');
  assert.equal(d.longestStreak, 3, '12-01 至 12-03 最长连续 3 天');
  assert.equal(d.peak.date, '2026-12-02');
  assert.equal(d.topDays.length, 4, '零消耗日不进入巅峰榜');
  assert.equal(d.peak.multiple, 2.8, '巅峰日相对日均的倍数');
  const grace = api.usInsightDailyDelight(items, '2026-12-01', '2026-12-06', '2026-12-06');
  assert.equal(grace.currentStreak, 1, '今天尚未使用时昨日连击保留宽限');
  const r = api.usInsightHourlyRhythm([
    { day: '2026-12-01', hour: 23, total: 40, calls: 2 }, { day: '2026-12-01', hour: 0, total: 40, calls: 2 },
    { day: '2026-12-01', hour: 1, total: 20, calls: 1 }, { day: '2025-01-01', hour: 10, total: 9999, calls: 99 },
  ], '2026-12-01', '2026-12-01', 'total');
  assert.equal(r.hours.length, 24);
  assert.equal(r.persona, 'night-owl');
  assert.deepEqual([r.bestWindow.startHour, r.bestWindow.endHour], [23, 2], '跨午夜循环 3 小时窗口');
  assert.equal(r.totalValue, 100, '区间外记录被排除');
  const m = api.usInsightMilestones({ activeDays: 7, longestStreak: 7, totalValue: 1.2e8, totalCalls: 1500, workspaceCount: 3 }, 'token');
  assert.equal(m.unlockedCount, 4);
  assert.equal(m.next.id, 'workspaces-5', '追逐最接近达成的下一枚徽章');
  assert.ok(Math.abs(m.next.ratio - 0.6) < 1e-9);
  const cm = api.usInsightMilestones({ totalValue: 12000 }, 'credit');
  assert.equal(cm.items.find((x) => x.id === 'volume-1').unlocked, true, '积分与 Token 体量徽章阈值分开校准');
});

test('积分日合并与会话目录：完整日优先、官方空间名、软删标题与路径归并', () => {
  const ui = require('../usage-insights.js');
  const { canonicalWorkspace, buildSpaceIndex, resolveSessionSpace } = require('../lib.js');
  const merged = ui.mergeCreditDaily(
    [{ uid: 'u1', date: '2026-12-01', used: 10, count: 2 }, { uid: 'u1', date: '2026-12-02', used: 20, count: 3 }],
    [{ uid: 'u1', date: '2026-12-02', used: 5, count: 1, complete: false }, { uid: 'u1', date: '2026-12-03', used: 30, count: 4, complete: true }],
  );
  const byDate = Object.fromEntries(merged.map((row) => [row.date, row]));
  assert.equal(byDate['2026-12-02'].used, 20, '非完整 SQLite 日不覆盖官方整日汇总');
  assert.equal(byDate['2026-12-03'].used, 30, '已确认完整日采用 SQLite 明细汇总');
  assert.deepEqual(merged.map((row) => row.date), ['2026-12-01', '2026-12-02', '2026-12-03'], '两年来源取并集不丢历史天');

  const index = buildSpaceIndex([{ id: 'sp1', name: '官方旗舰空间', path: 'D:/Official', user_id: 'u1' }], []);
  const dir = ui.buildSessionDirectory([
    { id: 's1', title: '自动标题', custom_title: '我的自定义标题', user_id: 'u1', space_id: 'sp1', cwd: 'D:\\Official', deleted_at: 1700000000000 },
    { id: 's2', title: '斜杠目录', custom_title: '', user_id: 'u1', cwd: 'D:\\work\\team\\demo', deleted_at: null },
    { id: 's3', title: '大小写目录', custom_title: '', user_id: 'u1', cwd: 'd:/WORK/TEAM/DEMO/', deleted_at: null },
    { id: 's4', title: '未入官方空间', custom_title: '', user_id: 'u1', cwd: 'D:\\work\\team\\other', deleted_at: null },
  ], { canonicalWorkspace, resolveSpace: (row) => resolveSessionSpace(row, index), wantedIds: new Set(['s1', 's2', 's3', 's4', 's5']), fallbacks: { s5: { cwd: 'E:/only-jsonl', lastAt: 77 } } });
  assert.equal(dir.s1.title, '我的自定义标题');
  assert.equal(dir.s1.deleted, true, '软删会话仍保留目录与标题');
  assert.equal(dir.s1.workspaceName, '官方旗舰空间', '官方 spaces.name 优先于目录 basename');
  assert.equal(dir.s1.isSpace, true);
  assert.equal(dir.s1.workspaceKey, 'space:sp1');
  assert.equal(dir.s2.workspaceKey, dir.s3.workspaceKey, 'D:\\ 与 d:/ 斜杠与大小写差异不拆成两个工作区');
  assert.equal(dir.s2.workspaceName, 'team/demo', '非空间回退官方 shortWs 末两段');
  assert.equal(dir.s5.title, '', '仅转录存在的会话无标题可编');
  assert.equal(dir.s5.lastAt, 77);
});

test('积分会话归属守恒：精确请求优先、邻近补充、其余如实记未关联', () => {
  const { attributeCreditsToSessions } = require('../usage-insights.js');
  const base = new Date(2026, 11, 20, 10, 0, 0).getTime();
  const res = attributeCreditsToSessions([
    { requestId: 'req-1', requestTime: base, credit: 10 },
    { requestId: 'aux-1', requestTime: base + 5 * 60000, credit: 4 },
    { requestId: 'far-1', requestTime: base + 3 * 3600000, credit: 6 },
  ], { requestSessions: { 'req-1': 'sess-a' }, minuteTimeline: [[Math.floor(base / 60000), 'sess-a']], fromKey: '2026-12-20', toKey: '2026-12-20' });
  const sum = (rows) => Math.round(rows.reduce((s, r) => s + r.credit, 0) * 100) / 100;
  assert.equal(res.summary.exactCredit, 10);
  assert.equal(res.summary.nearbyCredit, 4, '10 分钟内的辅助调用归入最近活跃会话');
  assert.equal(sum(res.sessionBreakdown), 14);
  assert.equal(sum(res.unattributedDaily), 6, '超窗未匹配不虚构摊派给会话');
  assert.equal(res.summary.totalCredit, 20);
  assert.equal(Math.round((res.summary.exactCredit + res.summary.nearbyCredit + res.summary.unattributedCredit - res.summary.totalCredit) * 100) / 100, 0);
});

test('积分归属补充官方精确账本：requestSessionFallbacks 优先于时间邻近且不超总额', () => {
  const { attributeCreditsToSessions } = require('../usage-insights.js');
  const base = new Date(2026, 11, 21, 9, 0, 0).getTime();
  const rows = [
    { requestId: 'r-tok', requestTime: base, credit: 10 },
    { requestId: 'r-ledger', requestTime: base + 60000, credit: 20 },
    { requestId: 'r-aux', requestTime: base + 120000, credit: 5 },
    { requestId: 'r-none', requestTime: base + 9 * 3600000, credit: 8 },
  ];
  const res = attributeCreditsToSessions(rows, {
    requestSessions: { 'r-tok': 'sess-transcript' },
    requestSessionFallbacks: { 'r-tok': 'sess-wrong-ignored', 'r-ledger': 'sess-deleted', 'r-aux': 'sess-aux-exact' },
    minuteTimeline: [[Math.floor((base + 60000) / 60000), 'sess-nearby']],
    fromKey: '2026-12-21', toKey: '2026-12-21',
  });
  assert.equal(res.summary.exactCredit, 35, 'r-tok 转录优先、r-ledger 与 r-aux 走官方账本精确归属');
  assert.equal(res.summary.nearbyCredit, 0);
  assert.equal(res.summary.unattributedCredit, 8, '未命中精确账本且超 10 分钟邻近窗口的 r-none 仍如实记未关联');
  assert.equal(Math.round((res.summary.exactCredit + res.summary.nearbyCredit + res.summary.unattributedCredit - res.summary.totalCredit) * 100) / 100, 0);
});

test('一年期洞察接线契约：卡槽、365 天维度、单任务互斥与英文词典完整', () => {
  const cStart = injectSource.indexOf('      function renderCredits() {');
  const cEnd = injectSource.indexOf('      function setCreditBusy(', cStart);
  const creditBlock = injectSource.slice(cStart, cEnd);
  assert.ok(creditBlock.includes('data-us-slot="hero"') && creditBlock.includes('data-us-slot="usage"'), '积分页挂载满足感与会话/工作区卡槽');
  assert.ok(creditBlock.indexOf('data-us-slot="hero"') < creditBlock.indexOf('每日积分趋势'), '满足感总览置于趋势图上方');
  assert.ok(creditBlock.includes("renderUsageInsightSlots('credit')"));
  const tStart = injectSource.indexOf('      function renderTokenStats() {');
  const tEnd = injectSource.indexOf('      function usageExportRange(', tStart);
  const tokenBlock = injectSource.slice(tStart, tEnd);
  assert.ok(tokenBlock.includes('data-us-slot="hero"') && tokenBlock.includes('data-us-slot="usage"'));
  assert.ok(tokenBlock.includes("renderUsageInsightSlots('token')"));
  assert.ok(tokenBlock.includes('/api/token-stats?days=365&dimensions=1'), 'Token 一次拉取 365 天含会话与小时维度');
  assert.match(injectSource, /var creditHeatState = \{ grain: 'day', range: 'year' \};/, '积分热力默认近一年');
  assert.match(injectSource, /detail: true \}\)/, '全年明细回填走 detail 参数');
  const syncSrc = fs.readFileSync(path.join(__dirname, '..', 'credit-history-sync.js'), 'utf8');
  assert.ok(syncSrc.includes('markThrough'), '后端同步以昨日为完整日边界');
  const i18nStart = injectSource.indexOf('var WBS_I18N_EN = {');
  const i18nEnd = injectSource.indexOf('function wbsTranslateString', i18nStart);
  const sb = {};
  vm.createContext(sb);
  vm.runInContext(injectSource.slice(i18nStart, i18nEnd) + '\n' + injectSource.slice(i18nEnd, injectSource.indexOf('\n  function ', i18nEnd + 10)), sb);
  const samples = ['近一年足迹', '巅峰时刻', '24 小时节律', '会话用量', '工作区用量', '同步全年明细', '近一年积分明细已永久保存在本机',
    '未关联积分', '今天未用 连击保留中', '积分含精确匹配与活跃时段邻近匹配', '最高产时段 14 点到 17 点 占全天 42.0%', '展开其余 9 个', '同步中 60%',
    '未在工作区', '非工作区', '未绑定项目目录的会话', '已删除工作区', '已删除工作区 保留近一年用量', '已删除'];
  for (const text of samples) assert.ok(!/[\u4e00-\u9fff]/.test(sb.wbsTranslateString(text, 'en')), '英文翻译残留中文: ' + text + ' -> ' + sb.wbsTranslateString(text, 'en'));
});
