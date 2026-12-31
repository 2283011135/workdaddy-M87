'use strict';
// 用量统计周期六档与「全部」历史：前端切换、后端起点解析、自动化发现弹窗大窗尺寸。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8');
const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8');

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, '缺少起点: ' + startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, '缺少终点: ' + endMarker);
  return source.slice(start, end);
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdd-period-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('用量统计时间切换为六档 默认近 7 天且全部历史有英文译文', () => {
  const fn = sliceBetween(injectSource, '    function usageTimeSegmentHtml(kind) {', '    function onTokenStats() {');
  const sb = { esc: (v) => String(v) };
  vm.createContext(sb);
  vm.runInContext(fn + '\nthis.__html = usageTimeSegmentHtml("credit");', sb);
  const labels = [...sb.__html.matchAll(/data-credit-period="([^"]+)"[^>]*>([^<]+)<\/button>/g)]
    .map((m) => [m[1], m[2]]);
  assert.deepEqual(labels, [
    ['1', '今天'], ['7', '近 7 天'], ['30', '近 30 天'], ['month', '本月'], ['year', '本年'], ['all', '全部'],
  ], '周期顺序与文案固定为六档');
  assert.match(sb.__html, /data-credit-period="7" aria-pressed="true" class="active"/, '默认近 7 天');

  const i18nStart = injectSource.indexOf('var WBS_I18N_EN = {');
  const i18nEnd = injectSource.indexOf('  function wbsSystemLanguage(', i18nStart);
  const dict = {};
  vm.createContext(dict);
  vm.runInContext(injectSource.slice(i18nStart, i18nEnd) + '\nthis.__d = WBS_I18N_EN;', dict);
  for (const key of ['今天', '近 7 天', '近 30 天', '本月', '本年', '全部']) {
    assert.ok(dict.__d[key], '英文词典缺少: ' + key);
  }
});

test('全部周期按本机已加载记录的最早日期展开天数', () => {
  const fn = sliceBetween(injectSource, '      function usageDays(kind) {', '      var overlay = mask.querySelector');
  const sb = { creditData: null, tokenYearStats: null };
  vm.createContext(sb);
  vm.runInContext(fn + '\nthis.__usageDays = usageDays;', sb);
  const mask = {
    querySelector: (sel) => {
      const m = /\[data-(credit|token)-period\]\[aria-pressed="true"\]/.exec(sel);
      return m ? { getAttribute: () => sb.__period } : null;
    },
  };
  sb.mask = mask;
  sb.__period = 'all';
  sb.creditData = { from: '2024-06-01', daily: [] };
  assert.ok(sb.__usageDays('credit') > 365, '全部周期超过一年时天数不受 365 限制');
  sb.creditData = { daily: [{ date: '2025-03-10' }, { date: '2026-12-20' }] };
  assert.ok(sb.__usageDays('credit') > 365, '缺少 from 时从每日记录取最早日期');
  sb.__period = '30';
  assert.equal(sb.__usageDays('credit'), 30);
});

test('后端全部周期按本机缓存与 SQLite 最早日期解析 不截断到一年', async (t) => {
  const dir = tempDir(t);
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'credit-stats-cache.json'), JSON.stringify({
    version: 2,
    daily: [
      { uid: 'u1', date: '2024-03-05', used: 1, count: 1, final: true, queriedAt: 1 },
      { uid: 'u1', date: '2026-12-20', used: 2, count: 1, final: true, queriedAt: 1 },
    ],
  }));
  const bounds = sliceBetween(daemonSource, '  function usageHistoryEarliestDay(now = new Date()) {', '  // 积分历史查询：');
  const range = sliceBetween(daemonSource, '  async function creditStatsRange(source) {', '  if (req.method === \'GET\' && p === \'/api/credit-stats\')');
  const { historyRange, rangeFromDates } = require('../credit-history-sync.js');
  const sb = {
    fs, path, DATA_DIR: dataDir, codeBuddyFiles: null,
    PROFILE: { dataRoot: path.join(dir, 'missing-root') },
    todayStr: (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
    startOfLocalDay: (d) => { const r = new Date(d); r.setHours(0, 0, 0, 0); return r; },
    CREDIT_USAGE_STORE: { earliestUsageDate: async () => '2022-08-11' },
    historyRange, rangeFromDates,
  };
  vm.createContext(sb);
  vm.runInContext(bounds + '\n' + range + '\nthis.__api = { usageHistoryEarliestDay, creditStatsRange };', sb);
  assert.equal(sb.__api.usageHistoryEarliestDay(new Date(2026, 11, 29, 10, 0, 0)), '2024-03-05');
  const resolved = await sb.__api.creditStatsRange({ days: 'all' });
  assert.equal(resolved.from, '2022-08-11', 'SQLite 永久明细早于 JSON 缓存时按永久明细展开');
  assert.equal(resolved.to, sb.todayStr(new Date()));
  assert.ok(resolved.days > 365, '全部跨度超过一年');
  sb.CREDIT_USAGE_STORE.earliestUsageDate = async () => '';
  assert.equal((await sb.__api.creditStatsRange({ days: 'all' })).from, '2024-03-05');
});

test('发现更多自动化任务弹窗与用量统计弹窗同为大窗尺寸', () => {
  const discovery = [...injectSource.matchAll(/\.wbs-modal\.wbs-auto-discovery-modal\{([^}]+)\}/g)];
  assert.ok(discovery.length, '存在自动化发现弹窗尺寸规则');
  const desktop = discovery.filter((rule) => !/calc\(100vw - 24px\)/.test(rule[1]));
  assert.ok(desktop.length, '存在桌面端尺寸规则');
  for (const rule of desktop) {
    assert.match(rule[1], /width:min\(1280px,calc\(100vw - 40px\)\)/, '大窗宽度与用量统计一致');
    assert.match(rule[1], /height:min\(88vh,900px\)/, '大窗高度与用量统计一致');
  }
  const stats = /'#wbs-token-stats-modal \.wbs-token-stats-modal\{([^']+)\}'/.exec(injectSource);
  assert.ok(stats, '存在用量统计弹窗尺寸规则');
  assert.match(stats[1], /width:min\(1280px,calc\(100vw - 40px\)\)/);
  assert.match(stats[1], /height:min\(88vh,900px\)/);
});
