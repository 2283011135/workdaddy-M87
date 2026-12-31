'use strict';

// 用量洞察纯函数模块：不依赖 lib.js / daemon.js，不访问网络、不读写磁盘。
// 空间解析 resolveSpace 与工作区规范化 canonicalWorkspace 由调用方注入，保证四产品口径一致。

const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

function pad2(value) { return String(value).padStart(2, '0'); }

function round2(value) { return Math.round((Number(value) || 0) * 100) / 100; }

function round4(value) { return Math.round((Number(value) || 0) * 10000) / 10000; }

function dateKeyLocal(input) {
  const date = input instanceof Date ? new Date(input.getTime()) : new Date(Number(input));
  if (!Number.isFinite(date.getTime())) return '';
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function parseDateKey(key) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, 0, 0, 0);
  return dateKeyLocal(date) === String(key) ? date : null;
}

function addDays(key, delta) {
  const date = parseDateKey(key);
  if (!date) return '';
  date.setDate(date.getDate() + Number(delta || 0));
  return dateKeyLocal(date);
}

function diffDays(fromKey, toKey) {
  const from = parseDateKey(fromKey), to = parseDateKey(toKey);
  if (!from || !to) return NaN;
  // 用 UTC 日历日差避免夏令时切换导致 23/25 小时日差算错
  const a = Date.UTC(from.getFullYear(), from.getMonth(), from.getDate());
  const b = Date.UTC(to.getFullYear(), to.getMonth(), to.getDate());
  return Math.round((b - a) / DAY_MS);
}

function dayKeysBetween(fromKey, toKey) {
  const start = parseDateKey(fromKey), end = parseDateKey(toKey);
  if (!start || !end || start.getTime() > end.getTime()) return [];
  const keys = [];
  for (let cursor = new Date(start); cursor.getTime() <= end.getTime() && keys.length < 4000; cursor.setDate(cursor.getDate() + 1)) {
    keys.push(dateKeyLocal(cursor));
  }
  return keys;
}

// 与官方侧边栏 shortWs 完全一致：最后两段路径拼接，避免工作区名称和官方分组标题不一致。
function shortWorkspaceLabel(cwd) {
  const raw = String(cwd || '');
  const parts = raw.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join('/') : raw;
}

function defaultCanonical(cwd) {
  const parts = String(cwd || '').trim().replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.join('/');
}

// 合并 JSON 历史日汇总缓存与 SQLite 永久明细汇总：
// 1) 两者并集，任何一边有该自然日记录就不丢天；
// 2) SQLite credit_history_days 已确认完整的天优先用 SQLite（永久存储，不受 JSON 滚动影响）；
// 3) SQLite 仅有滚动窗口部分明细（complete=false）时不覆盖官方整日汇总 JSON。
function mergeCreditDaily(jsonRows, sqliteRows, options = {}) {
  const uidFilter = options.uids ? new Set(Array.from(options.uids).map(String)) : null;
  const fromKey = options.from || '', toKey = options.to || '';
  const map = new Map();
  const inScope = (uid, date) => (!uidFilter || uidFilter.has(String(uid))) &&
    (!fromKey || date >= fromKey) && (!toKey || date <= toKey);
  for (const row of Array.isArray(jsonRows) ? jsonRows : []) {
    if (!row || typeof row.uid !== 'string' || !parseDateKey(row.date)) continue;
    const used = Number(row.used), count = Number(row.count);
    if (!Number.isFinite(used) || used < 0 || !Number.isSafeInteger(count) || count < 0) continue;
    if (!inScope(row.uid, row.date)) continue;
    map.set(row.uid + ':' + row.date, {
      uid: row.uid, date: row.date, used: round2(used), count,
      models: row.models && typeof row.models === 'object' && !Array.isArray(row.models) ? row.models : {},
      complete: !!row.final, final: !!row.final, queriedAt: Number(row.queriedAt) || 0,
    });
  }
  for (const row of Array.isArray(sqliteRows) ? sqliteRows : []) {
    if (!row || !row.uid || !parseDateKey(row.date)) continue;
    const used = Number(row.used), count = Number(row.count);
    if (!Number.isFinite(used) || used < 0 || !Number.isFinite(count) || count < 0) continue;
    if (!inScope(String(row.uid), row.date)) continue;
    const k = String(row.uid) + ':' + row.date;
    const cur = map.get(k);
    if (!cur) {
      map.set(k, {
        uid: String(row.uid), date: String(row.date), used: round2(used), count: Math.round(count),
        models: {}, complete: !!row.complete, final: !!row.complete, queriedAt: Number(row.syncedAt) || 0,
      });
      continue;
    }
    if (row.complete) {
      cur.used = round2(used); cur.count = Math.round(count);
      cur.complete = true; cur.final = true; cur.queriedAt = Math.max(cur.queriedAt, Number(row.syncedAt) || 0);
    } else if (!cur.final && (Number(row.syncedAt) || 0) > cur.queriedAt) {
      cur.used = round2(used); cur.count = Math.round(count); cur.queriedAt = Number(row.syncedAt) || 0;
    }
  }
  return Array.from(map.values())
    .map(row => ({ uid: row.uid, date: row.date, used: row.used, count: row.count, models: row.models, complete: row.complete }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.uid.localeCompare(b.uid));
}

// 满足感核心指标：活跃天数、连续使用（今天还没用时保留昨天连击不断）、最长连续、巅峰日与日均倍数。
// items: [{ date: 'YYYY-MM-DD', value: number, count: number }]（同一日期多条会先聚合）。
function computeDailyDelight(items, options = {}) {
  const nowMs = options.now instanceof Date ? options.now.getTime() : (Number(options.now) || Date.now());
  const todayKey = dateKeyLocal(nowMs);
  const byDay = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || !parseDateKey(item.date)) continue;
    if (options.fromKey && item.date < options.fromKey) continue;
    if (options.toKey && item.date > options.toKey) continue;
    const cur = byDay.get(item.date) || { date: item.date, value: 0, count: 0 };
    cur.value += Number(item.value) || 0;
    cur.count += Number(item.count) || 0;
    byDay.set(item.date, cur);
  }
  const rows = Array.from(byDay.values()).sort((a, b) => a.date.localeCompare(b.date));
  // 活跃判定同时看用量与调用次数：免费模型可能 0 积分但确实使用了产品
  const isActive = (row) => !!row && (row.value > 0 || row.count > 0);
  const activeMap = new Map(rows.map(row => [row.date, isActive(row)]));
  let activeDays = 0, totalValue = 0, totalCount = 0;
  for (const row of rows) {
    totalValue += row.value;
    totalCount += row.count;
    if (isActive(row)) activeDays++;
  }
  totalValue = round4(totalValue);

  // 当前连击：今天已活跃从今天往前数；今天尚未活跃则从昨天往前数（宽限规则，早上打开不清零成就感）
  let currentStreak = 0;
  let cursor = activeMap.get(todayKey) ? todayKey : addDays(todayKey, -1);
  while (cursor && activeMap.get(cursor)) {
    currentStreak++;
    cursor = addDays(cursor, -1);
  }
  let longestStreak = 0, run = 0, prevKey = '';
  for (const row of rows) {
    if (isActive(row)) {
      run = prevKey && diffDays(prevKey, row.date) === 1 ? run + 1 : 1;
      prevKey = row.date;
      if (run > longestStreak) longestStreak = run;
    } else {
      run = 0;
      prevKey = '';
    }
  }

  const spanKeys = options.fromKey && options.toKey ? dayKeysBetween(options.fromKey, options.toKey) : [];
  const calendarDays = spanKeys.length || rows.length || 1;
  const avgPerCalendarDay = calendarDays > 0 ? totalValue / calendarDays : 0;
  const avgPerActiveDay = activeDays > 0 ? totalValue / activeDays : 0;

  const positive = rows.filter(row => row.value > 0).sort((a, b) => b.value - a.value || b.date.localeCompare(a.date));
  const toTop = (row) => ({
    date: row.date, value: round4(row.value), count: row.count,
    share: totalValue > 0 ? round4(row.value / totalValue) : 0,
    multiple: avgPerCalendarDay > 0 ? Math.round((row.value / avgPerCalendarDay) * 10) / 10 : 0,
  });
  const topLimit = Math.max(1, Math.min(20, Number(options.topLimit) || 5));
  const topDays = positive.slice(0, topLimit).map(toTop);
  const peak = topDays.length ? Object.assign({}, topDays[0], {
    activeMultiple: avgPerActiveDay > 0 ? Math.round((topDays[0].value / avgPerActiveDay) * 10) / 10 : 0,
  }) : null;

  return {
    fromKey: options.fromKey || (rows.length ? rows[0].date : todayKey),
    toKey: options.toKey || todayKey,
    activeDays,
    totalValue,
    totalCount,
    avgPerCalendarDay: round4(avgPerCalendarDay),
    avgPerActiveDay: round4(avgPerActiveDay),
    currentStreak,
    longestStreak: Math.max(longestStreak, currentStreak),
    peak,
    topDays,
  };
}

// 24 小时使用节律：纯数据计算，返回小时分布、四时段占比、最佳 3 小时连续窗口与人群画像键（文案交给前端 i18n）。
function computeHourlyRhythm(hourlyRows, options = {}) {
  const valueOf = typeof options.valueOf === 'function'
    ? options.valueOf
    : (row) => (row.total !== undefined ? Number(row.total) : Number(row.value || row.credit || 0));
  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, value: 0, calls: 0, share: 0 }));
  for (const row of Array.isArray(hourlyRows) ? hourlyRows : []) {
    if (!row) continue;
    if (options.fromKey && row.day && row.day < options.fromKey) continue;
    if (options.toKey && row.day && row.day > options.toKey) continue;
    const hour = Number(row.hour);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) continue;
    const value = Number(valueOf(row)) || 0;
    hours[hour].value += value;
    hours[hour].calls += Number(row.calls) || 0;
  }
  let totalValue = 0, totalCalls = 0, peakHour = -1, peakValue = 0;
  for (const item of hours) {
    item.value = round4(item.value);
    totalValue += item.value;
    totalCalls += item.calls;
    if (item.value > peakValue) { peakValue = item.value; peakHour = item.hour; }
  }
  for (const item of hours) item.share = totalValue > 0 ? round4(item.value / totalValue) : 0;
  totalValue = round4(totalValue);

  const sumRange = (start, end) => round4(hours.slice(start, end).reduce((sum, item) => sum + item.value, 0));
  const segDefs = [
    { key: 'night', startHour: 0, endHour: 6 },
    { key: 'morning', startHour: 6, endHour: 12 },
    { key: 'afternoon', startHour: 12, endHour: 18 },
    { key: 'evening', startHour: 18, endHour: 24 },
  ];
  const segments = segDefs.map(seg => {
    const value = sumRange(seg.startHour, seg.endHour);
    return { ...seg, value, share: totalValue > 0 ? round4(value / totalValue) : 0 };
  });
  const earlyBirdValue = sumRange(5, 9);
  const workValue = sumRange(9, 18);
  const shareOf = (value) => (totalValue > 0 ? value / totalValue : 0);

  // 循环 3 小时窗口（允许跨午夜 23-1 点），找出投入最多的连续 3 小时
  let bestWindow = null;
  if (totalValue > 0) {
    let bestSum = -1;
    for (let start = 0; start < 24; start++) {
      const sum = hours[start].value + hours[(start + 1) % 24].value + hours[(start + 2) % 24].value;
      if (sum > bestSum) {
        bestSum = sum;
        bestWindow = {
          startHour: start,
          endHour: (start + 3) % 24,
          value: round4(sum),
          share: round4(sum / totalValue),
        };
      }
    }
  }

  let persona = 'idle';
  if (totalValue > 0) {
    if (shareOf(segments[0].value) >= 0.25) persona = 'night-owl';
    else if (shareOf(earlyBirdValue) >= 0.25) persona = 'early-bird';
    else if (shareOf(workValue) >= 0.6) persona = 'workday-focus';
    else if (shareOf(segments[3].value) >= 0.4) persona = 'evening-focus';
    else persona = 'all-day';
  }
  return { hours, totalValue, totalCalls, peakHour, peakShare: totalValue > 0 ? round4(peakValue / totalValue) : 0, segments, bestWindow, persona };
}

const NO_WORKSPACE_KEY = '__no_workspace__';
const SPACE_DETACH_WINDOW_MS = 10 * 1000;
const SPACE_CREATE_GRACE_MS = 60 * 60 * 1000;
const NO_WORKSPACE_DESC = Object.freeze({
  key: NO_WORKSPACE_KEY, name: '', path: '', isSpace: false, spaceDeleted: false, noWorkspace: true,
});

function isSpaceRowDeleted(row) {
  if (!row) return false;
  const raw = row.deleted_at;
  if (raw === null || raw === undefined || raw === '') return false;
  return Number(raw) > 0;
}

function readPlaygroundFlag(row, fallback) {
  const num = (obj) => obj && obj.is_playground !== undefined && obj.is_playground !== null && obj.is_playground !== ''
    ? Number(obj.is_playground) : NaN;
  const a = num(row), b = num(fallback);
  if (a === 1 || b === 1) return true;
  if (a === 0 || b === 0) return false;
  return null;
}

// 默认会话目录特征（仅在官方 is_playground 未知且目录不属于任何已知空间时使用）：
// 官方普通工作区也可能建在 WorkBuddy/时间戳 目录下，因此 is_playground === 0 时绝不靠目录名否决。
function looksLikeDefaultSessionDir(cwd) {
  const raw = String(cwd || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!raw) return false;
  const parts = raw.split('/').filter(Boolean);
  if (!parts.length) return false;
  const leaf = parts[parts.length - 1];
  const parent = parts.length >= 2 ? parts[parts.length - 2].toLowerCase() : '';
  const tsLeaf = /^\d{4}[-_]\d{2}[-_]\d{2}([-_]\d{2}[-_:]\d{2}[-_:]\d{2})?$/.test(leaf) || /^automation-\d{4}[-_]\d{2}[-_]\d{2}/i.test(leaf);
  if (!tsLeaf) return false;
  if (parent === 'spaces' || parent === '.workbuddy' || parent === 'workbuddy' || parent === 'workbuddy ai') return true;
  return parts.length >= 3 && parts[parts.length - 3].toLowerCase() === 'users';
}

function isManagedSpacePath(p) {
  const s = String(p || '').replace(/\\/g, '/');
  if (!s) return false;
  return /\/\.workbuddy\/spaces\//i.test(s) || /\/spaces\/\d{4}[-_]\d{2}[-_]\d{2}/i.test(s) || looksLikeDefaultSessionDir(s);
}

function endOfDayMs(key) {
  const date = parseDateKey(key);
  if (!date) return 0;
  date.setHours(23, 59, 59, 999);
  return date.getTime();
}

function timelineSpaceAt(tl, tsMs) {
  if (!Array.isArray(tl) || !tl.length) return null;
  if (!(tsMs > 0)) return tl[tl.length - 1];
  let lo = 0, hi = tl.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (tl[mid].at <= tsMs) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  if (ans >= 0) return tl[ans];
  // space-history 的 create 记录可能略晚于首条消息几秒，首条归属允许同自然日或 1 小时内的向前宽限；
  // 后续的 detach 是精确切换点，绝不向后宽限。
  if (tl[0].at - tsMs <= SPACE_CREATE_GRACE_MS || dateKeyLocal(tl[0].at) === dateKeyLocal(tsMs)) return tl[0];
  return null;
}

// 工作区归属档案（纯函数）：综合 spaces 表（含软删 deleted_at > 0）、space_folders、
// 官方 space-history 空间快照（含已从 spaces 表清除的历史 spaceId）与会话 spaceIdHistory。
// 1) 官方 is_playground === 1 永远是非工作区会话（未在工作区）；
// 2) 删除空间触发的自动 detached（与该空间 softDelete 相差 10 秒内）不算移出空间，会话仍归属该已删除工作区；
// 3) 已清除 spaceId 的目录若与现行活跃空间目录一致则并入现行活跃空间，否则按真实主目录合并为 delws: 工作区组；
// 4) 全程不虚构名称：已删工作区名称取 spaces.name（多次同名目录取最近更新者），无记录时退回目录名。
function buildSpaceArchive(options = {}) {
  const canonical = typeof options.canonicalWorkspace === 'function' ? options.canonicalWorkspace : defaultCanonical;
  const canon = (p) => {
    const s = String(p || '').trim();
    if (!s) return '';
    return canonical(s) || defaultCanonical(s);
  };
  const pathKey = (p) => canon(p).toLowerCase();
  const baseName = (p) => {
    const parts = canon(p).split('/').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
  };
  const spaceRows = Array.isArray(options.spaces) ? options.spaces : [];
  const folderRows = Array.isArray(options.folders) ? options.folders : [];
  const spaceSnapshots = options.spaceSnapshots && typeof options.spaceSnapshots === 'object' ? options.spaceSnapshots : {};
  const conversationHistory = options.conversationHistory && typeof options.conversationHistory === 'object' ? options.conversationHistory : {};

  const rowById = Object.create(null);
  for (const r of spaceRows) {
    const id = String((r && r.id) || '').trim();
    if (id && !rowById[id]) rowById[id] = r;
  }
  const foldersBySpaceId = Object.create(null);
  for (const f of folderRows) {
    const id = String((f && f.space_id) || '').trim();
    if (!id) continue;
    (foldersBySpaceId[id] || (foldersBySpaceId[id] = [])).push(f.path);
  }
  const snapPrimary = (s) => canon(s && s.primaryFolderPath);
  const snapExtraFolders = (s) => {
    const out = [];
    if (!s || !Array.isArray(s.folders)) return out;
    for (const f of s.folders) {
      const p = canon(typeof f === 'string' ? f : (f && (f.path || f.folderPath)));
      if (p) out.push(p);
    }
    return out;
  };
  const candidatesCache = Object.create(null);
  const spaceCandidatePaths = (id) => {
    if (Object.prototype.hasOwnProperty.call(candidatesCache, id)) return candidatesCache[id];
    const list = [];
    const push = (p) => { const c = canon(p); if (c && !list.includes(c)) list.push(c); };
    const row = rowById[id];
    if (row) push(row.primary_folder_path);
    const snaps = Array.isArray(spaceSnapshots[id]) ? spaceSnapshots[id] : [];
    for (const s of snaps) push(snapPrimary(s));
    if (row) push(row.create_folder_path);
    for (const s of snaps) for (const fp of snapExtraFolders(s)) push(fp);
    for (const fp of (foldersBySpaceId[id] || [])) push(fp);
    candidatesCache[id] = list;
    return list;
  };

  const softTimesById = Object.create(null);
  const softTimesByPk = new Map();
  const recordSoftTime = (id, atRaw) => {
    const at = Number(atRaw);
    if (!id || !(at > 0)) return;
    (softTimesById[id] || (softTimesById[id] = [])).push(at);
    for (const c of spaceCandidatePaths(id)) {
      const pk = pathKey(c);
      if (!softTimesByPk.has(pk)) softTimesByPk.set(pk, []);
      softTimesByPk.get(pk).push(at);
    }
  };
  for (const r of spaceRows) {
    if (isSpaceRowDeleted(r)) recordSoftTime(String(r.id || '').trim(), r.deleted_at);
  }
  for (const [id, snaps] of Object.entries(spaceSnapshots)) {
    if (!Array.isArray(snaps)) continue;
    for (const s of snaps) if (s && s.reason === 'softDelete') recordSoftTime(id, s.at);
  }
  const within = (times, at) => Array.isArray(times) && times.some(t => Math.abs(t - at) <= SPACE_DETACH_WINDOW_MS);
  const nearSoftDelete = (spaceId, at) => {
    if (within(softTimesById[spaceId], at)) return true;
    for (const c of spaceCandidatePaths(spaceId)) if (within(softTimesByPk.get(pathKey(c)), at)) return true;
    return false;
  };

  // 活跃空间：官方 spaces 行中 deleted_at 为 null / -1 / 0 的行
  const activeDescById = Object.create(null);
  const activePkToId = new Map();
  for (const r of spaceRows) {
    const id = String((r && r.id) || '').trim();
    if (!id || isSpaceRowDeleted(r) || activeDescById[id]) continue;
    const cands = spaceCandidatePaths(id);
    const primary = canon(r.primary_folder_path) || canon(r.create_folder_path) || cands[0] || '';
    activeDescById[id] = {
      key: 'space:' + id,
      name: String(r.name || '').trim() || shortWorkspaceLabel(primary),
      path: primary,
      isSpace: true,
      spaceDeleted: false,
      noWorkspace: false,
    };
    for (const p of cands) {
      const pk = pathKey(p);
      if (pk && !activePkToId.has(pk)) activePkToId.set(pk, id);
    }
  }
  const activePathList = Array.from(activePkToId.entries())
    .map(([pk, id]) => ({ pk, len: pk.length, desc: activeDescById[id] }))
    .sort((a, b) => b.len - a.len);

  // 非活跃 spaceId → 活跃空间或已删除工作区分组
  const spaceDescById = Object.assign(Object.create(null), activeDescById);
  const nonActiveIds = new Set();
  for (const r of spaceRows) if (isSpaceRowDeleted(r)) nonActiveIds.add(String(r.id || '').trim());
  for (const id of Object.keys(spaceSnapshots)) nonActiveIds.add(String(id));
  for (const list of Object.values(conversationHistory)) {
    if (!Array.isArray(list)) continue;
    for (const e of list) {
      const sp = String((e && e.spaceId) || '').trim();
      if (sp && sp !== '-1') nonActiveIds.add(sp);
    }
  }
  nonActiveIds.delete('');
  for (const id of Object.keys(activeDescById)) nonActiveIds.delete(id);

  const delGroupByPk = new Map();
  const groupBestName = new Map();
  const nonActiveGroup = []; // { id, desc }
  for (const id of nonActiveIds) {
    if (!id || activeDescById[id]) continue;
    const cands = spaceCandidatePaths(id);
    let activeId = '';
    for (const c of cands) {
      const hit = activePkToId.get(pathKey(c));
      if (hit) { activeId = hit; break; }
    }
    if (activeId) {
      spaceDescById[id] = activeDescById[activeId];
      continue;
    }
    const primary = cands.find(p => !isManagedSpacePath(p)) || cands[0] || '';
    const pk = primary ? pathKey(primary) : '';
    const groupKey = pk ? 'delws:' + pk : 'delid:' + id;
    let groupDesc = pk ? delGroupByPk.get(pk) : null;
    if (!groupDesc) {
      groupDesc = { key: groupKey, name: '', path: primary, isSpace: true, spaceDeleted: true, noWorkspace: false };
      if (pk) delGroupByPk.set(pk, groupDesc);
    }
    const row = rowById[id];
    const nm = String((row && row.name) || '').trim();
    const score = Number(row && (row.updated_at || row.deleted_at || row.created_at)) || 0;
    const best = groupBestName.get(groupKey);
    if (nm && (!best || score >= best.score)) groupBestName.set(groupKey, { score, name: nm });
    spaceDescById[id] = groupDesc;
    nonActiveGroup.push({ id, desc: groupDesc });
  }
  for (const groupDesc of delGroupByPk.values()) {
    const best = groupBestName.get(groupDesc.key);
    groupDesc.name = (best && best.name) || baseName(groupDesc.path) || '';
  }
  for (const { desc } of nonActiveGroup) if (!desc.name) desc.name = baseName(desc.path);

  const delFolderOwner = new Map();
  for (const { desc } of nonActiveGroup) {
    if (desc.path) delFolderOwner.set(pathKey(desc.path), desc);
  }
  for (const { id, desc } of nonActiveGroup) {
    for (const c of spaceCandidatePaths(id)) {
      const pk = pathKey(c);
      if (pk && !delFolderOwner.has(pk)) delFolderOwner.set(pk, desc);
    }
  }
  const deletedPathList = Array.from(delFolderOwner.entries())
    .map(([pk, desc]) => ({ pk, len: pk.length, desc }))
    .sort((a, b) => b.len - a.len);

  const descriptorForSpaceId = (id) => {
    if (spaceDescById[id]) return spaceDescById[id];
    const cands = spaceCandidatePaths(id);
    const primary = cands.find(p => !isManagedSpacePath(p)) || cands[0] || '';
    const desc = {
      key: primary ? 'delws:' + pathKey(primary) : 'delid:' + id,
      name: baseName(primary), path: primary, isSpace: true, spaceDeleted: true, noWorkspace: false,
    };
    spaceDescById[id] = desc;
    return desc;
  };

  // 会话历史归属时间线：reason=create 建绑定；detached 且 10s 内该空间 softDelete 视为随空间删除保留归属，
  // 其余 detached（手动移出空间）记录 spaceId='' 表示从该时刻起不在任何空间内。
  const convTimeline = Object.create(null);
  for (const [sid, list] of Object.entries(conversationHistory)) {
    if (!Array.isArray(list)) continue;
    const raw = list.map(e => ({
      at: Number(e && e.at) || 0,
      spaceId: String((e && e.spaceId != null) ? e.spaceId : '').trim(),
      reason: String((e && e.reason) || ''),
    })).filter(e => e.at > 0).sort((a, b) => a.at - b.at);
    const tl = [];
    for (const e of raw) {
      let sp = (e.spaceId === '-1') ? '' : e.spaceId;
      if (e.reason === 'detached' || !e.spaceId || e.spaceId === '-1') {
        const prevSp = tl.length ? tl[tl.length - 1].spaceId : '';
        if (e.reason === 'detached' && prevSp && nearSoftDelete(prevSp, e.at)) continue;
        sp = '';
      }
      if (tl.length && tl[tl.length - 1].spaceId === sp) continue;
      tl.push({ at: e.at, spaceId: sp });
    }
    if (tl.length) convTimeline[sid] = tl;
  }

  const matchPathList = (ck, list) => {
    if (!ck) return null;
    for (const item of list) {
      if (ck === item.pk || ck.startsWith(item.pk + '/')) return item.desc;
    }
    return null;
  };
  const cwdDescriptor = (cwd) => ({
    key: 'cwd:' + pathKey(cwd), name: shortWorkspaceLabel(cwd), path: canon(cwd),
    isSpace: false, spaceDeleted: false, noWorkspace: false,
  });
  const matchFilePaths = (filePaths) => {
    if (!Array.isArray(filePaths) || !filePaths.length) return null;
    const tally = new Map();
    for (const fp of filePaths.slice(0, 80)) {
      const ck = pathKey(fp);
      const desc = matchPathList(ck, activePathList) || matchPathList(ck, deletedPathList);
      if (!desc) continue;
      tally.set(desc, (tally.get(desc) || 0) + 1);
    }
    let best = null, bestCount = 0;
    for (const [desc, count] of tally.entries()) {
      if (count > bestCount) { best = desc; bestCount = count; }
    }
    return best;
  };

  const resolveAt = (sid, tsMs, row, fallback) => {
    if (readPlaygroundFlag(row, fallback) === true) return NO_WORKSPACE_DESC;
    const tl = convTimeline[String(sid || '')];
    if (tl) {
      const hit = timelineSpaceAt(tl, tsMs);
      if (hit && hit.spaceId) return descriptorForSpaceId(hit.spaceId);
      // 时间线明确不在空间内或用量早于首次入空间：不回落到当前 row.space_id，继续看目录/编辑文件
    } else {
      const rawSpaceId = String((row && row.space_id) || (fallback && fallback.space_id) || '').trim();
      if (rawSpaceId && rawSpaceId !== '-1') return descriptorForSpaceId(rawSpaceId);
    }
    const cwd = String((row && row.cwd) || (fallback && fallback.cwd) || '').trim();
    if (cwd) {
      const ck = pathKey(cwd);
      const activeHit = matchPathList(ck, activePathList);
      if (activeHit) return activeHit;
      const delHit = matchPathList(ck, deletedPathList);
      if (delHit) return delHit;
      if (readPlaygroundFlag(row, fallback) !== false && looksLikeDefaultSessionDir(cwd)) return NO_WORKSPACE_DESC;
      return cwdDescriptor(cwd);
    }
    const fileHit = matchFilePaths(fallback && fallback.filePaths);
    if (fileHit) return fileHit;
    return NO_WORKSPACE_DESC;
  };

  return { resolve: resolveAt };
}

// 会话目录：标题优先 custom_title 再 title；已软删会话同样保留标题（不能过滤 deleted_at）；
// 未传 spaceArchive 时保持原口径（官方 spaces.name 优先，回退 cwd）；传入 spaceArchive 时按官方
// is_playground、space-history 归属时间线与已删空间档案逐日解析，支持会话跨工作区/未在工作区的 wsSpans。
function buildSessionDirectory(rows, options = {}) {
  const canonical = typeof options.canonicalWorkspace === 'function' ? options.canonicalWorkspace : defaultCanonical;
  const resolveSpace = typeof options.resolveSpace === 'function' ? options.resolveSpace : () => null;
  const fallbacks = options.fallbacks && typeof options.fallbacks === 'object' ? options.fallbacks : {};
  const wanted = options.wantedIds instanceof Set ? options.wantedIds : null;
  const spaceArchive = options.spaceArchive && typeof options.spaceArchive.resolve === 'function' ? options.spaceArchive : null;
  const usageDaysBySession = options.usageDaysBySession && typeof options.usageDaysBySession === 'object' ? options.usageDaysBySession : null;
  const metaOut = options.workspaceMeta && typeof options.workspaceMeta === 'object' ? options.workspaceMeta : null;
  const result = Object.create(null);

  const recordMeta = (desc) => {
    if (!metaOut || !desc || !desc.key || metaOut[desc.key]) return;
    metaOut[desc.key] = {
      name: desc.name || '', path: desc.path || '', isSpace: !!desc.isSpace,
      spaceDeleted: !!desc.spaceDeleted, noWorkspace: !!desc.noWorkspace,
    };
  };

  const put = (id, row, fallback) => {
    if (!id || (wanted && !wanted.has(id))) return;
    const cwd = String((row && row.cwd) || (fallback && fallback.cwd) || '').trim();
    const account = String((row && row.user_id) || (fallback && fallback.account) || '');
    const deletedRaw = row && row.deleted_at;
    const deleted = deletedRaw !== null && deletedRaw !== undefined && deletedRaw !== '' && Number(deletedRaw) !== 0;
    const title = (String((row && row.custom_title) || '').trim() || String((row && row.title) || '').trim()).slice(0, 200);
    const createdAt = Number((row && row.created_at) || 0) || 0;
    const lastAt = Number((row && (row.last_activity_at || row.updated_at || row.created_at)) || (fallback && fallback.lastAt) || 0) || 0;

    if (spaceArchive) {
      const days = usageDaysBySession && Array.isArray(usageDaysBySession[id])
        ? usageDaysBySession[id].filter(k => !!parseDateKey(k)).sort()
        : [];
      const spans = [];
      for (const day of days) {
        const ts = lastAt > 0 && dateKeyLocal(lastAt) === day ? lastAt : endOfDayMs(day);
        const desc = spaceArchive.resolve(id, ts, row, fallback);
        recordMeta(desc);
        const last = spans[spans.length - 1];
        if (last && last.key === desc.key) last.to = day;
        else spans.push({ from: day, to: day, key: desc.key, desc });
      }
      for (let i = 0; i < spans.length - 1; i++) {
        const prevDay = addDays(spans[i + 1].from, -1);
        if (prevDay && prevDay > spans[i].to) spans[i].to = prevDay;
      }
      const finalDesc = spans.length ? spans[spans.length - 1].desc : spaceArchive.resolve(id, lastAt, row, fallback);
      recordMeta(finalDesc);
      const entry = {
        title, cwd,
        workspaceKey: finalDesc.key,
        workspaceName: finalDesc.name || '',
        workspacePath: finalDesc.path || '',
        isSpace: !!finalDesc.isSpace,
        spaceDeleted: !!finalDesc.spaceDeleted,
        noWorkspace: !!finalDesc.noWorkspace || finalDesc.key === NO_WORKSPACE_KEY,
        account,
        deleted: !!deleted,
        createdAt,
        lastAt,
      };
      if (spans.length > 1) entry.wsSpans = spans.map(s => [s.from, s.to, s.key]);
      result[id] = entry;
      return;
    }

    let workspaceKey = '', workspaceName = '', workspacePath = '', isSpace = false;
    const spaceRow = {
      space_id: row && row.space_id ? row.space_id : '',
      cwd,
      user_id: account,
    };
    let space = null;
    try { space = resolveSpace(spaceRow) || null; } catch (_) { space = null; }
    const pg = readPlaygroundFlag(row, fallback);
    if (pg === true) {
      workspaceKey = NO_WORKSPACE_KEY;
    } else if (space && space.id) {
      workspaceKey = 'space:' + String(space.id);
      workspaceName = String(space.name || '').trim() || shortWorkspaceLabel(space.path || cwd);
      workspacePath = String(space.path || cwd || '');
      isSpace = true;
    } else if (cwd) {
      const canon = canonical(cwd) || cwd;
      workspaceKey = 'cwd:' + canon.toLowerCase();
      workspaceName = shortWorkspaceLabel(cwd);
      workspacePath = canon;
    } else {
      workspaceKey = 'cwd:';
    }
    result[id] = {
      title,
      cwd,
      workspaceKey,
      workspaceName,
      workspacePath,
      isSpace,
      spaceDeleted: false,
      noWorkspace: workspaceKey === NO_WORKSPACE_KEY,
      account,
      deleted: !!deleted,
      createdAt,
      lastAt,
    };
  };

  for (const row of Array.isArray(rows) ? rows : []) {
    const id = String((row && row.id) || '').trim();
    if (id) put(id, row, fallbacks[id] || null);
  }
  for (const [id, fb] of Object.entries(fallbacks)) {
    if (Object.prototype.hasOwnProperty.call(result, id)) continue;
    put(id, null, fb || {});
  }
  return result;
}

function lowerBoundMinute(timeline, targetMinute) {
  let lo = 0, hi = timeline.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (timeline[mid][0] < targetMinute) lo = mid + 1; else hi = mid;
  }
  return lo;
}

// 积分请求 → 会话归属（绝不按总额比例虚构摊派）：
// 1) requestId 精确命中本地 conversationRequestId 映射，或官方账本补充精确映射（session_usage / changes-index 等 requestSessionFallbacks）；
// 2) 辅助调用（摘要/标题生成/压缩）无独立 requestId 时，若发生在活跃会话 10 分钟内则归入该分钟最活跃会话；
// 3) 其余如实计入 unattributed（其他设备、其他客户端或已清理转录产生的消耗）。
function attributeCreditsToSessions(rows, options = {}) {
  const requestSessions = options.requestSessions || {};
  const requestFallbacks = options.requestSessionFallbacks || null;
  const timeline = Array.isArray(options.minuteTimeline) ? options.minuteTimeline : [];
  const maxGapMs = Number.isFinite(Number(options.maxGapMs)) ? Math.max(0, Number(options.maxGapMs)) : 10 * MINUTE_MS;
  const fromKey = options.fromKey || '', toKey = options.toKey || '';
  const cellMap = new Map();
  const unattrMap = new Map();
  let totalCredit = 0, totalCalls = 0, exactCredit = 0, nearbyCredit = 0, unattributedCredit = 0;
  let exactCalls = 0, nearbyCalls = 0, unattributedCalls = 0;

  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row) continue;
    const ts = Number(row.requestTime);
    if (!Number.isFinite(ts) || ts <= 0) continue;
    const day = parseDateKey(row.usageDate) ? String(row.usageDate) : dateKeyLocal(ts);
    if (!day || (fromKey && day < fromKey) || (toKey && day > toKey)) continue;
    const credit = Number(row.credit) || 0;
    const rid = String(row.requestId || '');
    let sid = '', kind = '';
    if (rid && requestSessions[rid]) {
      sid = String(requestSessions[rid]);
      kind = 'exact';
    } else if (rid && requestFallbacks && requestFallbacks[rid]) {
      sid = String(requestFallbacks[rid]);
      kind = 'exact';
    } else if (timeline.length) {
      const targetMinute = Math.floor(ts / MINUTE_MS);
      const idx = lowerBoundMinute(timeline, targetMinute);
      const candidates = [];
      if (idx >= 0 && idx < timeline.length) candidates.push(timeline[idx]);
      if (idx - 1 >= 0) candidates.push(timeline[idx - 1]);
      let best = null, bestDist = Infinity;
      for (const entry of candidates) {
        const mStart = entry[0] * MINUTE_MS, mEnd = mStart + MINUTE_MS - 1;
        const dist = ts < mStart ? mStart - ts : (ts > mEnd ? ts - mEnd : 0);
        if (dist < bestDist) { bestDist = dist; best = entry[1]; }
      }
      if (best !== null && bestDist <= maxGapMs) {
        sid = String(best);
        kind = 'nearby';
      }
    }
    totalCredit += credit;
    totalCalls += 1;
    if (sid) {
      if (kind === 'exact') { exactCredit += credit; exactCalls++; } else { nearbyCredit += credit; nearbyCalls++; }
      const key = sid + ':' + day;
      const cell = cellMap.get(key) || { sessionId: sid, day, credit: 0, calls: 0 };
      cell.credit += credit;
      cell.calls += 1;
      cellMap.set(key, cell);
    } else {
      unattributedCredit += credit;
      unattributedCalls++;
      const cell = unattrMap.get(day) || { day, credit: 0, calls: 0 };
      cell.credit += credit;
      cell.calls += 1;
      unattrMap.set(day, cell);
    }
  }
  const sessionBreakdown = Array.from(cellMap.values())
    .map(row => ({ ...row, credit: round2(row.credit) }))
    .sort((a, b) => a.day.localeCompare(b.day) || a.sessionId.localeCompare(b.sessionId));
  const unattributedDaily = Array.from(unattrMap.values())
    .map(row => ({ ...row, credit: round2(row.credit) }))
    .sort((a, b) => a.day.localeCompare(b.day));
  const matchedCredit = exactCredit + nearbyCredit;
  const matchedCalls = exactCalls + nearbyCalls;
  return {
    sessionBreakdown,
    unattributedDaily,
    summary: {
      totalCredit: round2(totalCredit),
      totalCalls,
      exactCredit: round2(exactCredit),
      nearbyCredit: round2(nearbyCredit),
      unattributedCredit: round2(unattributedCredit),
      exactCalls,
      nearbyCalls,
      unattributedCalls,
      matchedCreditRatio: totalCredit > 0 ? round4(matchedCredit / totalCredit) : 0,
      matchedCallRatio: totalCalls > 0 ? round4(matchedCalls / totalCalls) : 0,
    },
  };
}

// 里程碑徽章：一旦解锁不因后续断签而回退（连击类用 longestStreak 判定），保证收集成就感。
const MILESTONE_DEFS = [
  { id: 'first-spark', icon: 'spark', metric: 'activeDays', target: 1, title: '初次启程', desc: '近一年至少活跃 1 天' },
  { id: 'streak-7', icon: 'flame', metric: 'longestStreak', target: 7, title: '七日连击', desc: '最长连续使用达到 7 天' },
  { id: 'days-30', icon: 'calendar', metric: 'activeDays', target: 30, title: '月度同行', desc: '近一年累计活跃 30 天' },
  { id: 'streak-30', icon: 'crown', metric: 'longestStreak', target: 30, title: '持之以恒', desc: '最长连续使用达到 30 天' },
  { id: 'days-100', icon: 'gem', metric: 'activeDays', target: 100, title: '百日相伴', desc: '近一年累计活跃 100 天' },
  { id: 'calls-1000', icon: 'compass', metric: 'totalCalls', target: 1000, title: '千次对话', desc: '近一年累计调用达到 1000 次' },
  { id: 'workspaces-5', icon: 'layers', metric: 'workspaceCount', target: 5, title: '纵横空间', desc: '近一年用量覆盖 5 个工作区' },
  {
    id: 'volume-1', icon: 'medal', metric: 'totalValue',
    targets: { credit: 10000, token: 100000000 }, title: '小有所成',
    descByKind: { credit: '近一年累计消耗达到 1 万积分', token: '近一年累计 Token 达到 1 亿' },
  },
  {
    id: 'volume-2', icon: 'rocket', metric: 'totalValue',
    targets: { credit: 50000, token: 1000000000 }, title: '厚积薄发',
    descByKind: { credit: '近一年累计消耗达到 5 万积分', token: '近一年累计 Token 达到 10 亿' },
  },
  {
    id: 'volume-3', icon: 'trophy', metric: 'totalValue',
    targets: { credit: 200000, token: 10000000000 }, title: '登峰造极',
    descByKind: { credit: '近一年累计消耗达到 20 万积分', token: '近一年累计 Token 达到 100 亿' },
  },
];

function computeMilestones(stats = {}, options = {}) {
  const kind = options.kind === 'credit' ? 'credit' : 'token';
  const items = MILESTONE_DEFS.map(def => {
    const current = Math.max(0, Number(stats[def.metric]) || 0);
    const target = def.targets ? def.targets[kind] : def.target;
    const ratio = Math.max(0, Math.min(1, Math.round((current / target) * 1000) / 1000));
    return {
      id: def.id, icon: def.icon, metric: def.metric, title: def.title,
      desc: def.descByKind ? def.descByKind[kind] : def.desc,
      current: Math.round(current * 100) / 100,
      target,
      ratio,
      unlocked: current >= target,
    };
  });
  const unlockedCount = items.filter(item => item.unlocked).length;
  const locked = items.filter(item => !item.unlocked).sort((a, b) => b.ratio - a.ratio || items.indexOf(a) - items.indexOf(b));
  return { items, unlockedCount, totalCount: items.length, next: locked.length ? locked[0] : null };
}

module.exports = {
  dateKeyLocal,
  addDays,
  diffDays,
  dayKeysBetween,
  shortWorkspaceLabel,
  mergeCreditDaily,
  computeDailyDelight,
  computeHourlyRhythm,
  buildSessionDirectory,
  buildSpaceArchive,
  looksLikeDefaultSessionDir,
  NO_WORKSPACE_KEY,
  attributeCreditsToSessions,
  computeMilestones,
};
