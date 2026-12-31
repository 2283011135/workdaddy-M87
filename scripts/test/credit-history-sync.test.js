'use strict';
// 积分历史同步：3650 天范围、任意日期区间、按月分块拉取、缓存命中与上一周期汇总。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createCreditHistorySync, historyRange, rangeFromDates, MAX_HISTORY_DAYS } = require('../credit-history-sync.js');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdd-credit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('积分历史支持超过一年的任意自然日区间 超出 3650 天被拒绝', () => {
  const now = new Date(2026, 11, 28, 10, 0, 0);
  const year = historyRange(365, now);
  assert.equal(MAX_HISTORY_DAYS, 3650);
  assert.equal(year.days, 365);
  assert.equal(year.to, '2026-12-28');
  assert.equal(year.from, '2025-12-29');
  assert.equal(historyRange(400, now).days, 400, '超过一年不再按 365 天截断');
  const fullNow = new Date(2027, 0, 2, 10, 0, 0);
  const range = rangeFromDates('2026-01-01', '2026-12-31', fullNow);
  assert.equal(range.from, '2026-01-01');
  assert.equal(range.to, '2026-12-31');
  assert.equal(range.days, 365);
  const multiYear = rangeFromDates('2023-01-01', '2026-12-28', now);
  assert.equal(multiYear.days, 1458, '跨年区间完整保留');
  const partial = rangeFromDates('2026-01-01', '2026-12-31', now);
  assert.equal(partial.to, '2026-12-28', '结束日期超过当前时刻时截到今天');
  assert.throws(() => rangeFromDates('2026-01-01', '2026-02-30', now), /用量日期范围无效/);
  assert.throws(() => rangeFromDates('2010-01-01', '2026-12-28', now), /不能超过 3650 天/);
  assert.throws(() => historyRange(0, now), /用量日期范围无效/);
});

test('年度区间按月分块拉取 每个缺口不超过 31 天 完成后缓存命中', async (t) => {
  const dir = tempDir(t);
  const now = new Date(2026, 11, 28, 10, 0, 0);
  const calls = [];
  const sync = createCreditHistorySync({
    cacheFile: path.join(dir, 'credit-cache.json'),
    now: () => now,
    getAccessToken: async () => 'token',
    apiHost: 'https://api.example.test',
    fetchUsage: async (options) => {
      calls.push({ start: options.startTime.getTime(), end: options.endTime.getTime() });
      return { records: [] };
    },
  });
  const accounts = [{ uid: 'u1', nickname: '主账号' }];
  const first = sync.start({ accounts, from: '2026-10-01', to: '2026-12-28' });
  assert.equal(first.running, true);
  await sync.wait();
  const job = sync.status();
  assert.equal(job.running, false);
  assert.equal(job.daily.length, 89, '10-01 至 12-28 共 89 天每天一条');
  assert.ok(job.daily.every((row) => row.complete === true && row.uid === 'u1'));
  assert.equal(calls.length, 3, '89 天拆成 31 + 31 + 27 三块');
  for (const call of calls) {
    assert.ok(call.end - call.start <= 31 * 86400000, '单块跨度不超过 31 天');
  }
  assert.equal(calls[0].start, new Date(2026, 9, 1, 0, 0, 0, 0).getTime());
  assert.equal(calls[2].end, new Date(2026, 11, 28, 10, 0, 0, 0).getTime(), '最后一块截到当前时刻');

  const second = sync.start({ accounts, from: '2026-10-01', to: '2026-12-28' });
  assert.equal(second.running, false);
  assert.equal(second.cacheHit, true);
  assert.equal(calls.length, 3, '缓存命中后不再请求官方接口');
});

test('上一周期汇总只读缓存 数据完整时标记 complete', async (t) => {
  const dir = tempDir(t);
  const cacheFile = path.join(dir, 'credit-cache.json');
  const now = new Date(2026, 11, 27, 10, 0, 0);
  const cachedAt = now.getTime() - 86400000;
  const rows = [];
  for (const date of ['2026-12-22', '2026-12-23', '2026-12-24']) {
    rows.push({ uid: 'u1', date, used: 1.5, count: 2, models: {}, queriedAt: cachedAt, final: true });
  }
  fs.writeFileSync(cacheFile, JSON.stringify({ version: 2, daily: rows }));
  const sync = createCreditHistorySync({
    cacheFile,
    now: () => now,
    getAccessToken: async () => 'token',
    apiHost: 'https://api.example.test',
    fetchUsage: async () => ({ records: [] }),
  });
  sync.start({ accounts: [{ uid: 'u1', nickname: '主账号' }], from: '2026-12-25', to: '2026-12-27' });
  await sync.wait();
  const job = sync.status();
  assert.deepEqual(job.previous, { from: '2026-12-22', to: '2026-12-24', used: 4.5, calls: 6, complete: true });

  const missing = createCreditHistorySync({
    cacheFile: path.join(dir, 'empty-cache.json'),
    now: () => now,
    getAccessToken: async () => 'token',
    apiHost: 'https://api.example.test',
    fetchUsage: async () => ({ records: [] }),
  });
  missing.start({ accounts: [{ uid: 'u1', nickname: '主账号' }], from: '2026-12-25', to: '2026-12-27' });
  await missing.wait();
  assert.equal(missing.status().previous.complete, false, '上一周期缓存缺失时不冒充完整数据');
});

test('近 365 天查询按 31 天分块 不触发官方分页上限', async (t) => {
  const dir = tempDir(t);
  const now = new Date(2026, 11, 28, 10, 0, 0);
  const calls = [];
  const sync = createCreditHistorySync({
    cacheFile: path.join(dir, 'credit-cache.json'),
    now: () => now,
    getAccessToken: async () => 'token',
    apiHost: 'https://api.example.test',
    fetchUsage: async (options) => {
      calls.push({ start: options.startTime.getTime(), end: options.endTime.getTime() });
      return { records: [] };
    },
  });
  sync.start({ accounts: [{ uid: 'u1', nickname: '主账号' }], days: 365 });
  await sync.wait();
  assert.equal(calls.length, Math.ceil(365 / 31));
  assert.equal(sync.status().daily.length, 365);
  assert.ok(calls.every((call) => call.end - call.start <= 31 * 86400000));
});

test('官方对超出保留期的历史返回空列表时 不把已缓存的真实消耗改写成 0', async (t) => {
  const dir = tempDir(t);
  const cacheFile = path.join(dir, 'credit-cache.json');
  const now = new Date(2026, 11, 28, 10, 0, 0);
  fs.writeFileSync(cacheFile, JSON.stringify({ version: 2, daily: [
    { uid: 'u1', date: '2026-12-20', used: 12.5, count: 3, models: {}, queriedAt: 1, final: false },
  ] }));
  const sync = createCreditHistorySync({
    cacheFile,
    now: () => now,
    getAccessToken: async () => 'token',
    apiHost: 'https://api.example.test',
    fetchUsage: async () => ({ records: [] }),
  });
  sync.start({ accounts: [{ uid: 'u1', nickname: '主账号' }], from: '2026-12-20', to: '2026-12-28' });
  await sync.wait();
  const row = sync.status().daily.find(item => item.date === '2026-12-20');
  assert.equal(row.used, 12.5, '历史非零消耗不被空账单清零');
  assert.equal(row.count, 3);
  const persisted = JSON.parse(fs.readFileSync(cacheFile, 'utf8')).daily.find(item => item.date === '2026-12-20');
  assert.equal(persisted.final, true, '超保留期日期标记已查完 避免每次全部周期重复拉取');
  sync.start({ accounts: [{ uid: 'u1', nickname: '主账号' }], from: '2026-12-20', to: '2026-12-28' });
  await sync.wait();
  assert.equal(sync.status().cacheHit, true, '再次查询直接命中缓存');
});
