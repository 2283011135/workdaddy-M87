'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { fetchUsageSinceAnchor, startOfLocalDay } = require('./credit-request-usage.js');

const CREDIT_HISTORY_CACHE_VERSION = 2;
// 本机用量明细永久保存，历史查询不按一年截断；上限 10 年只用于防止异常日期区间拖垮同步。
const MAX_HISTORY_DAYS = 3650;
// 单次向官方接口拉取的日期跨度：年度查询按月左右分块，避免单个缺口分页超过 100 页上限。
const FETCH_CHUNK_DAYS = 31;
const DAY_MS = 24 * 3600 * 1000;

function dateString(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function parseLocalDate(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text || ''));
  if (!match) return null;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const date = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date;
}

function historyRange(days = 7, now = new Date()) {
  days = Number(days);
  if (!Number.isSafeInteger(days) || days < 1) throw new Error('用量日期范围无效');
  days = Math.min(MAX_HISTORY_DAYS, days);
  const endTime = new Date(now);
  const startTime = startOfLocalDay(endTime);
  startTime.setDate(startTime.getDate() - days + 1);
  return { days, startTime, endTime, from: dateString(startTime), to: dateString(endTime) };
}

// 任意自然日期区间（含首尾），结束时间不超过当前时刻；最大跨度 3650 天。
function rangeFromDates(from, to, now = new Date()) {
  const startTime = parseLocalDate(from);
  const endDay = parseLocalDate(to);
  if (!startTime || !endDay) throw new Error('用量日期范围无效');
  if (startTime.getTime() > endDay.getTime()) throw new Error('用量日期范围无效');
  const endTime = new Date(endDay);
  endTime.setHours(23, 59, 59, 999);
  const cappedEnd = new Date(Math.min(endTime.getTime(), new Date(now).getTime()));
  if (cappedEnd.getTime() < startTime.getTime()) throw new Error('用量日期范围无效');
  if (cappedEnd.getTime() - startTime.getTime() > MAX_HISTORY_DAYS * DAY_MS) throw new Error(`用量日期范围不能超过 ${MAX_HISTORY_DAYS} 天`);
  const days = Math.floor((startOfLocalDay(cappedEnd).getTime() - startTime.getTime()) / DAY_MS) + 1;
  return { days, startTime, endTime: cappedEnd, from: dateString(startTime), to: dateString(cappedEnd) };
}

function resolveRange(options, now) {
  if (options && options.from && options.to) return rangeFromDates(options.from, options.to, now);
  return historyRange(options && options.days !== undefined ? options.days : 7, now);
}

// Only validated daily API totals are persisted, including verified zero days.
// Today's snapshot expires briefly; after midnight its unfinished day is fetched
// once more before becoming immutable history. Never reuse the today-usage anchor.
function createCreditHistorySync(options) {
  const cache = new Map();
  const clock = options.now || (() => new Date());
  const todayTtl = options.todayTtlMs || 60000;
  const key = (uid, date) => uid + ':' + date;
  try {
    const stored = JSON.parse(fs.readFileSync(options.cacheFile, 'utf8'));
    if (stored.version === CREDIT_HISTORY_CACHE_VERSION && Array.isArray(stored.daily)) for (const row of stored.daily) {
      if (typeof row.uid !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(row.date) ||
          !Number.isFinite(row.used) || row.used < 0 || !Number.isSafeInteger(row.count) || row.count < 0 ||
          !Number.isFinite(row.queriedAt) || typeof row.final !== 'boolean') continue;
      const models = row.models && typeof row.models === 'object' && !Array.isArray(row.models) ? row.models : {};
      cache.set(key(row.uid, row.date), { ...row, models });
    }
  } catch (_) { /* Absent or invalid cache: query the official API. */ }
  const persistIntervalMs = Number.isFinite(options.persistIntervalMs) && options.persistIntervalMs >= 0
    ? options.persistIntervalMs : 2000;
  let lastPersistAt = 0;
  // Rewriting the whole cache after every gap is cheap for a few accounts but
  // repeats a multi-megabyte write for dozens of them. Throttle it and force
  // one write at the end of the job: a crash then only loses the last seconds.
  function persist(force) {
    if (!options.cacheFile) return;
    const at = clock().getTime();
    if (!force && lastPersistAt && at - lastPersistAt < persistIntervalMs) return;
    lastPersistAt = at;
    const tmp = options.cacheFile + '.tmp-' + process.pid + '-' + randomUUID().slice(0, 8);
    try {
      fs.mkdirSync(path.dirname(options.cacheFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, JSON.stringify({ version: CREDIT_HISTORY_CACHE_VERSION, daily: Array.from(cache.values()) }), { mode: 0o600 });
      fs.renameSync(tmp, options.cacheFile);
    } catch (_) {
      try { fs.unlinkSync(tmp); } catch (_) {}
      /* In-memory results remain usable if disk is unavailable. */
    }
  }
  let job = null;
  let completion = Promise.resolve({ running: false });
  function status() { return job ? JSON.parse(JSON.stringify(job)) : { running: false }; }

  // 上一周期的汇总只读缓存、不额外请求官方接口；缓存不完整时 complete=false。
  function summarizeCached(selected, fromDate, toDate) {
    if (!selected.length || fromDate.getTime() > toDate.getTime()) return null;
    let used = 0, calls = 0, expected = 0, found = 0;
    for (const account of selected) {
      for (const date = new Date(fromDate); date.getTime() <= toDate.getTime(); date.setDate(date.getDate() + 1)) {
        expected += 1;
        const row = cache.get(key(account.uid, dateString(date)));
        if (!row) continue;
        found += 1;
        used += Number(row.used) || 0;
        calls += Number(row.count) || 0;
      }
    }
    if (!expected) return null;
    return { from: dateString(fromDate), to: dateString(toDate), used: Math.round(used * 100) / 100, calls, complete: found === expected };
  }

  function start(request = {}) {
    const range = resolveRange(request, clock());
    const detailOnly = request.detail === true;
    const nowTime = clock().getTime();
    const accounts = Array.isArray(request.accounts) ? request.accounts : [];
    const selected = Array.from(new Map(accounts.map(a => [a.uid, { uid: a.uid, nickname: a.nickname || a.uid }])).values());
    const sameScope = job && job.from === range.from && job.to === range.to &&
      !!job.detailOnly === detailOnly &&
      job.accounts.map(a => a.uid).sort().join(',') === selected.map(a => a.uid).sort().join(',');
    if (job && job.running) {
      if (sameScope) return status();
      const error = new Error('另一个积分查询正在进行 请稍后重试');
      error.status = 409;
      throw error;
    }
    // 保留窗口始终以当前时刻为基准：查询历史旧区间时不能把刚查好的近期缓存清掉；
    // 同时不再按 range.endTime 清理 queriedAt。物理多留 1 天边界，返回 daily 仍按请求区间截取。
    const cutoffDate = startOfLocalDay(new Date(nowTime));
    cutoffDate.setDate(cutoffDate.getDate() - MAX_HISTORY_DAYS);
    const cutoff = dateString(cutoffDate);
    const todayKey = dateString(new Date(nowTime));
    for (const [id, row] of cache) if (row.date < cutoff || row.date > todayKey) cache.delete(id);
    const dates = [];
    for (const date = new Date(range.startTime); date.getTime() <= range.endTime.getTime(); date.setDate(date.getDate() + 1)) dates.push(new Date(date));
    const fresh = row => row && (row.final || (row.date === range.to && range.endTime.getTime() - row.queriedAt < todayTtl));
    const detailSynced = typeof options.isDetailSynced === 'function' ? options.isDetailSynced : null;
    const plans = selected.map(account => {
      const gaps = [];
      let current = null;
      for (const date of dates) {
        const dayKey = dateString(date);
        const hasDay = fresh(cache.get(key(account.uid, dayKey)));
        const hasDetail = !detailOnly || !detailSynced || detailSynced(account.uid, dayKey);
        if (hasDay && hasDetail) { current = null; continue; }
        const end = new Date(date); end.setDate(end.getDate() + 1); end.setSeconds(end.getSeconds() - 1);
        const endTime = new Date(Math.min(end.getTime(), range.endTime.getTime()));
        if (current && current.endTime.getTime() + 1000 === date.getTime() && current.days < FETCH_CHUNK_DAYS) {
          current.endTime = endTime;
          current.days += 1;
        } else {
          current = { startTime: new Date(date), endTime, days: 1 };
          gaps.push(current);
        }
      }
      return { account, gaps };
    });
    function readDaily() {
      return selected.flatMap(a => dates.map(date => cache.get(key(a.uid, dateString(date)))).filter(Boolean)
        .map(row => ({ uid: row.uid, date: row.date, used: row.used, count: row.count, models: row.models || {}, complete: true })));
    }
    const initial = readDaily();
    const cacheHit = plans.every(plan => !plan.gaps.length);
    const prevEnd = new Date(range.startTime); prevEnd.setDate(prevEnd.getDate() - 1); prevEnd.setHours(0, 0, 0, 0);
    const prevStart = new Date(range.startTime); prevStart.setDate(prevStart.getDate() - range.days);
    const previous = summarizeCached(selected, prevStart, prevEnd);
    job = { id: randomUUID(), running: !cacheHit, detailOnly, from: range.from, to: range.to,
      source: 'server', accounts: selected, daily: initial, queriedAt: range.endTime.getTime(),
      cacheHit, hasCachedData: initial.length > 0, total: selected.length, previous,
      completed: 0, synced: 0, failures: [], current: '', page: 0, pages: 0, records: 0, percent: 0 };
    const active = job;
    if (cacheHit) {
      Object.assign(active, { completed: selected.length, synced: selected.length, percent: 100 });
      completion = Promise.resolve(status());
      return status();
    }
    async function run() {
      for (const { account, gaps } of plans) {
        active.current = account.nickname;
        active.page = 0; active.pages = 0; active.records = 0;
        try {
          const accessToken = gaps.length ? await options.getAccessToken(account.uid) : '';
          if (gaps.length && !accessToken) throw new Error('账号凭据不可用');
          for (let i = 0; i < gaps.length; i++) {
            const gap = gaps[i];
            // apiHost 允许传函数：同一账号池里新旧链的 token 签发域可能不同，按本次 token 选 host。
            const apiHost = typeof options.apiHost === 'function'
              ? options.apiHost(account.uid, accessToken)
              : options.apiHost;
            const result = await (options.fetchUsage || fetchUsageSinceAnchor)({
              accessToken, apiHost, ...gap,
              onProgress: ({ page, pages, records }) => {
                active.page = page; active.pages = pages; active.records = records;
                active.percent = Math.min(99, Math.floor((active.completed + (i + (pages ? page / pages : 0)) / gaps.length) / active.total * 100));
              },
            });
            const daily = new Map();
            for (const date = new Date(gap.startTime); date.getTime() <= gap.endTime.getTime(); date.setDate(date.getDate() + 1)) {
              const day = dateString(date);
              daily.set(day, { uid: account.uid, date: day, used: 0, count: 0, models: {},
                queriedAt: range.endTime.getTime(), final: day < range.to });
            }
            const seen = new Set();
            const recordedDays = new Set();
            for (const record of result.records) {
              const day = daily.get(record.usageDate);
              if (!day || seen.has(record.requestId)) continue;
              recordedDays.add(record.usageDate);
              seen.add(record.requestId);
              day.used += record.credit; day.count++;
              const model = String(record.model || '').trim();
              if (model) {
                const modelUsage = day.models[model] || (day.models[model] = { used: 0, count: 0 });
                modelUsage.used += record.credit;
                modelUsage.count++;
              }
            }
            for (const day of daily.values()) {
              day.used = Math.round(day.used * 100) / 100;
              Object.values(day.models).forEach(modelUsage => {
                modelUsage.used = Math.round(modelUsage.used * 100) / 100;
              });
              // 官方账单对超出保留期的历史可能返回空列表：官方没有该日记录时不能把已缓存的真实消耗改写成 0。
              // 同时把该日标记为已查完，否则每次「全部」都会重复拉取同一批过期日期。
              const previous = cache.get(key(day.uid, day.date));
              if (!recordedDays.has(day.date) && previous && (Number(previous.used) > 0 || Number(previous.count) > 0)) {
                previous.final = true;
                previous.queriedAt = range.endTime.getTime();
                continue;
              }
              cache.set(key(day.uid, day.date), day);
            }
            // 请求级明细同步写入 SQLite（含 credit_history_days 完成标记），长期保存不随 JSON 滚动丢失。
            // 今天尚未结束：请求行照常 upsert，但完成标记最多只打到昨天，下次明细同步仍会刷新今天。
            if (typeof options.saveHistoryUsage === 'function') {
              try {
                const yesterday = startOfLocalDay(new Date(nowTime));
                yesterday.setDate(yesterday.getDate() - 1);
                await options.saveHistoryUsage({
                  uid: account.uid,
                  records: result.records || [],
                  from: dateString(gap.startTime),
                  to: dateString(gap.endTime),
                  markThrough: dateString(yesterday),
                  syncedAt: nowTime,
                });
              } catch (_) { /* 本地明细落盘失败不影响本次官方日汇总返回 */ }
            }
            persist();
          }
          active.synced++;
        } catch (error) {
          const text = String(error && error.message || '');
          const reason = /401|403|凭据|accessToken|token/i.test(text) ? '登录身份过期或不可用 请重新登录后重试' :
            /超时|timeout/i.test(text) ? '请求超时 请稍后重试' : '记录未完整获取 请稍后重试';
          active.failures.push({ uid: account.uid, nickname: account.nickname, error: reason });
        }
        active.daily = readDaily();
        active.completed++;
        active.percent = Math.floor(active.completed / active.total * 100);
      }
      persist(true);
      active.running = false;
      active.current = '';
      active.percent = 100;
      return JSON.parse(JSON.stringify(active));
    }
    completion = run();
    return status();
  }
  return { start, status, wait: () => completion };
}

module.exports = { createCreditHistorySync, historyRange, rangeFromDates, MAX_HISTORY_DAYS };
