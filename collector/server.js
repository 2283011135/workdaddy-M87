#!/usr/bin/env node
'use strict';

// WorkDaddy / CodeDaddy 匿名使用统计接收端（零第三方依赖，Node.js >= 22.5，使用内置 node:sqlite）。
//
// 启动：
//   ADMIN_TOKEN=替换成你的管理令牌 PORT=8787 HOST=127.0.0.1 node collector/server.js
// 看板：
//   http://127.0.0.1:8787/admin?token=<ADMIN_TOKEN>
// 客户端上报：
//   POST /v1/events   成功返回 204 + X-WorkDaddy-Usage: 1
//
// 只保存匿名安装标识、产品、版本、系统、页签点击与功能使用次数；不保存 IP、账号、会话或任何文件内容。
// 计数采用「按天累计 + 取最大值」幂等写入，客户端重试或重装后重复上报都不会放大计数。
// 生产部署请放在 HTTPS 反向代理（Caddy / Nginx）后面，并把 HOST 保持为 127.0.0.1。

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const DAY_MS = 24 * 3600 * 1000;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_DAYS_PER_PAYLOAD = 40;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX_REQUESTS = 120;
// 写入批处理：同一时刻到达的上报合并成一个 SQLite 事务，避免上万用户并发时频繁提交卡死事件循环。
const INGEST_BATCH_SIZE = 400;
const INGEST_FLUSH_DELAY_MS = 25;
const MAX_RATE_BUCKETS = 200000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// 与 scripts/usage-analytics.js 的白名单保持一致（collector.test.js 会校验两边不漂移）。
const PRODUCTS = Object.freeze(['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl']);
const TABS = Object.freeze(['account', 'theme', 'sessions', 'automations', 'pc', 'about']);
const FEATURES = Object.freeze([
  'account_switch', 'account_login', 'account_export', 'account_import', 'session_copy',
  'session_delete', 'session_export', 'session_import', 'session_dedupe', 'session_pool',
  'session_sync', 'session_search', 'automation_run', 'automation_save', 'automation_import',
  'automation_export', 'theme_apply', 'wallpaper_set', 'language_switch', 'storage_cleanup',
  'update_install', 'sleep_mode', 'growth_claim',
]);

function usageDay(time) {
  return new Date(Number(time) + 8 * 3600000).toISOString().slice(0, 10);
}

function dayOffset(day, delta) {
  const match = DAY_PATTERN.exec(String(day || ''));
  if (!match) return day;
  const ms = Date.parse(day + 'T00:00:00.000Z');
  return new Date(ms + delta * DAY_MS).toISOString().slice(0, 10);
}

function badRequest(message, status) {
  const error = new Error(message);
  error.status = status || 400;
  return error;
}

function cleanText(value, maxLength) {
  return String(value == null ? '' : value).replace(/[^\x20-\x7e]/g, '').trim().slice(0, maxLength);
}

function cleanCounters(value, allowlist) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [name, raw] of Object.entries(value)) {
    if (!allowlist.includes(name)) continue;
    const count = Math.floor(Number(raw));
    if (!Number.isFinite(count) || count <= 0) continue;
    out[name] = Math.min(1000000, count);
  }
  return out;
}

function tokenMatches(provided, expected) {
  if (!expected) return false;
  const left = Buffer.from(String(provided || ''), 'utf8');
  const right = Buffer.from(String(expected), 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let size = 0;
    const chunks = [];
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        fail(badRequest('payload too large', 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (_) {
        reject(badRequest('invalid json'));
      }
    });
    req.on('error', () => fail(badRequest('request error')));
  });
}

function sendJson(res, status, payload, extraHeaders) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {}),
  });
  res.end(body);
}

function createCollector(options = {}) {
  const dataDir = options.dataDir || process.env.COLLECTOR_DATA_DIR || path.join(__dirname, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = options.dbPath || path.join(dataDir, 'usage.db');
  const adminToken = String(options.adminToken != null ? options.adminToken : (process.env.ADMIN_TOKEN || ''));
  const adminOpen = options.adminOpen === true || process.env.ADMIN_OPEN === '1';
  const localOpen = options.localOpen !== false;
  const now = options.now || Date.now;
  const rateLimitEnabled = options.rateLimit !== false;
  const trustProxy = options.trustProxy !== false;
  const db = new DatabaseSync(dbPath);
  let dataVersion = 0;
  const statsCache = new Map();
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA temp_store = MEMORY;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      product TEXT NOT NULL,
      id TEXT NOT NULL,
      first_seen TEXT NOT NULL,
      last_seen TEXT NOT NULL,
      version TEXT NOT NULL DEFAULT '',
      platform TEXT NOT NULL DEFAULT '',
      arch TEXT NOT NULL DEFAULT '',
      os_release TEXT NOT NULL DEFAULT '',
      locale TEXT NOT NULL DEFAULT 'zh',
      mode TEXT NOT NULL DEFAULT 'host',
      theme TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (product, id)
    );
    CREATE TABLE IF NOT EXISTS daily_active (
      product TEXT NOT NULL,
      id TEXT NOT NULL,
      day TEXT NOT NULL,
      PRIMARY KEY (product, id, day)
    );
    CREATE TABLE IF NOT EXISTS counters (
      product TEXT NOT NULL,
      id TEXT NOT NULL,
      day TEXT NOT NULL,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      count INTEGER NOT NULL,
      PRIMARY KEY (product, id, day, kind, name)
    );
    CREATE INDEX IF NOT EXISTS idx_daily_active_day ON daily_active(day, product);
    CREATE INDEX IF NOT EXISTS idx_counters_day ON counters(day, kind, name);
    CREATE INDEX IF NOT EXISTS idx_users_first_seen ON users(first_seen);
  `);

  const upsertUser = db.prepare(`
    INSERT INTO users (product, id, first_seen, last_seen, version, platform, arch, os_release, locale, mode, theme)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(product, id) DO UPDATE SET
      first_seen = CASE WHEN excluded.first_seen < users.first_seen THEN excluded.first_seen ELSE users.first_seen END,
      last_seen = CASE WHEN excluded.last_seen > users.last_seen THEN excluded.last_seen ELSE users.last_seen END,
      version = CASE WHEN excluded.last_seen >= users.last_seen THEN excluded.version ELSE users.version END,
      platform = CASE WHEN excluded.last_seen >= users.last_seen THEN excluded.platform ELSE users.platform END,
      arch = CASE WHEN excluded.last_seen >= users.last_seen THEN excluded.arch ELSE users.arch END,
      os_release = CASE WHEN excluded.last_seen >= users.last_seen THEN excluded.os_release ELSE users.os_release END,
      locale = CASE WHEN excluded.last_seen >= users.last_seen THEN excluded.locale ELSE users.locale END,
      mode = CASE WHEN excluded.last_seen >= users.last_seen THEN excluded.mode ELSE users.mode END,
      theme = CASE WHEN excluded.last_seen >= users.last_seen AND excluded.theme <> '' THEN excluded.theme ELSE users.theme END
  `);
  const insertActive = db.prepare('INSERT OR IGNORE INTO daily_active (product, id, day) VALUES (?, ?, ?)');
  const upsertCounter = db.prepare(`
    INSERT INTO counters (product, id, day, kind, name, count)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(product, id, day, kind, name) DO UPDATE SET count = MAX(counters.count, excluded.count)
  `);

  function normalizePayload(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw badRequest('invalid payload');
    if (payload.v !== 1) throw badRequest('unsupported schema');
    const id = String(payload.id || '').trim().toLowerCase();
    if (!UUID_PATTERN.test(id)) throw badRequest('invalid id');
    const product = String(payload.product || '');
    if (!PRODUCTS.includes(product)) throw badRequest('invalid product');
    const version = cleanText(payload.version, 24) || 'unknown';
    const platform = ['win32', 'darwin', 'linux'].includes(payload.platform) ? payload.platform : 'unknown';
    const arch = cleanText(payload.arch, 16) || 'unknown';
    const osRelease = cleanText(payload.osRelease, 40);
    const locale = payload.locale === 'en' ? 'en' : 'zh';
    const mode = payload.mode === 'standalone' ? 'standalone' : 'host';
    let theme = cleanText(payload.theme, 24).toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (!payload.days || typeof payload.days !== 'object' || Array.isArray(payload.days)) throw badRequest('invalid days');

    const today = usageDay(now());
    const minDay = dayOffset(today, -31);
    const maxDay = dayOffset(today, 1);
    const entries = [];
    for (const [day, raw] of Object.entries(payload.days).slice(0, MAX_DAYS_PER_PAYLOAD)) {
      if (!DAY_PATTERN.test(day) || day < minDay || day > maxDay) continue;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const active = raw.active === 1 || raw.active === true;
      const tabs = cleanCounters(raw.tabs, TABS);
      const features = cleanCounters(raw.features, FEATURES);
      const meta = {};
      if (raw.meta && typeof raw.meta === 'object') {
        if (raw.meta.locale === 'en' || raw.meta.locale === 'zh') meta.locale = raw.meta.locale;
        const rawTheme = cleanText(raw.meta.theme, 24).toLowerCase().replace(/[^a-z0-9_-]/g, '');
        if (rawTheme) meta.theme = rawTheme;
      }
      if (!active && !Object.keys(tabs).length && !Object.keys(features).length) continue;
      entries.push({ day, tabs, features, meta });
    }
    if (!entries.length) throw badRequest('empty days');
    entries.sort((left, right) => left.day.localeCompare(right.day));
    const firstDay = entries[0].day;
    const lastDay = entries[entries.length - 1].day;
    for (const entry of entries) {
      if (entry.meta.theme) theme = entry.meta.theme;
    }
    return { product, id, firstDay, lastDay, version, platform, arch, osRelease, locale, mode, theme, entries };
  }

  function writeRecords(records) {
    if (!records.length) return;
    db.exec('BEGIN');
    try {
      for (const record of records) {
        upsertUser.run(record.product, record.id, record.firstDay, record.lastDay, record.version, record.platform,
          record.arch, record.osRelease, record.locale, record.mode, record.theme);
        for (const entry of record.entries) {
          insertActive.run(record.product, record.id, entry.day);
          for (const [name, count] of Object.entries(entry.tabs)) {
            upsertCounter.run(record.product, record.id, entry.day, 'tab', name, count);
          }
          for (const [name, count] of Object.entries(entry.features)) {
            upsertCounter.run(record.product, record.id, entry.day, 'feature', name, count);
          }
        }
      }
      db.exec('COMMIT');
      dataVersion += 1;
      statsCache.clear();
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch (_) {}
      throw error;
    }
  }

  function ingest(payload) {
    writeRecords([normalizePayload(payload)]);
    return { ok: true };
  }

  const pendingWrites = [];
  let pendingTimer = null;
  function flushPendingWrites() {
    if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
    if (!pendingWrites.length) return;
    const batch = pendingWrites.splice(0, INGEST_BATCH_SIZE);
    try {
      writeRecords(batch.map((item) => item.record));
      for (const item of batch) item.resolve({ ok: true });
    } catch (error) {
      for (const item of batch) item.reject(error);
    }
    if (pendingWrites.length) {
      pendingTimer = setTimeout(flushPendingWrites, 0);
      if (pendingTimer.unref) pendingTimer.unref();
    }
  }

  function enqueuePayload(payload) {
    const record = normalizePayload(payload);
    return new Promise((resolve, reject) => {
      pendingWrites.push({ record, resolve, reject });
      if (pendingWrites.length >= INGEST_BATCH_SIZE * 4) {
        flushPendingWrites();
        return;
      }
      if (!pendingTimer) {
        pendingTimer = setTimeout(flushPendingWrites, INGEST_FLUSH_DELAY_MS);
        if (pendingTimer.unref) pendingTimer.unref();
      }
    });
  }

  function scoped(product, column) {
    if (product === 'all') return { sql: '', params: [] };
    return { sql: ` AND ${column} = ?`, params: [product] };
  }

  function scalar(sql, params) {
    const row = db.prepare(sql).get(...params);
    if (!row) return 0;
    const value = Object.values(row)[0];
    return Number(value) || 0;
  }

  function computeStats(query = {}) {
    const product = query.product === undefined ? 'all' : String(query.product || 'all');
    if (product !== 'all' && !PRODUCTS.includes(product)) throw badRequest('invalid product');
    const days = Math.max(1, Math.min(180, parseInt(query.days, 10) || 30));
    const today = usageDay(now());
    const startDay = dayOffset(today, -(days - 1));
    const weekAgo = dayOffset(today, -6);
    const monthAgo = dayOffset(today, -29);
    const productScope = scoped(product, 'product');
    const userScope = scoped(product, 'u.product');
    const scopeProducts = product === 'all' ? PRODUCTS : [product];

    const users = product === 'all'
      ? scalar('SELECT COUNT(DISTINCT id) AS c FROM users', [])
      : scalar('SELECT COUNT(*) AS c FROM users WHERE product = ?', [product]);
    const new7 = scalar('SELECT COUNT(DISTINCT id) AS c FROM users WHERE first_seen >= ?' + productScope.sql, [weekAgo, ...productScope.params]);
    const new30 = scalar('SELECT COUNT(DISTINCT id) AS c FROM users WHERE first_seen >= ?' + productScope.sql, [monthAgo, ...productScope.params]);
    const activeToday = scalar('SELECT COUNT(DISTINCT id) AS c FROM daily_active WHERE day = ?' + productScope.sql, [today, ...productScope.params]);
    const wau = scalar('SELECT COUNT(DISTINCT id) AS c FROM daily_active WHERE day >= ?' + productScope.sql, [weekAgo, ...productScope.params]);
    const mau = scalar('SELECT COUNT(DISTINCT id) AS c FROM daily_active WHERE day >= ?' + productScope.sql, [monthAgo, ...productScope.params]);

    function retention(daysLater) {
      const eligibleDay = dayOffset(today, -daysLater);
      const modifier = `+${daysLater} day`;
      const rows = db.prepare(`
        SELECT COUNT(*) AS total,
          COALESCE(SUM(CASE WHEN EXISTS (
            SELECT 1 FROM daily_active a
            WHERE a.product = u.product AND a.id = u.id AND a.day = date(u.first_seen, '${modifier}')
          ) THEN 1 ELSE 0 END), 0) AS retained
        FROM users u WHERE u.first_seen <= ?${userScope.sql}
      `).all(eligibleDay, ...userScope.params);
      const total = Number(rows[0] && rows[0].total) || 0;
      const retained = Number(rows[0] && rows[0].retained) || 0;
      return { total, retained, rate: total > 0 ? retained / total : null };
    }

    const summaryRows = db.prepare(`
      SELECT product, COUNT(*) AS users,
        SUM(CASE WHEN first_seen >= ? THEN 1 ELSE 0 END) AS new7,
        SUM(CASE WHEN first_seen >= ? THEN 1 ELSE 0 END) AS new30
      FROM users GROUP BY product
    `).all(weekAgo, monthAgo);
    const summaryByProduct = new Map(summaryRows.map((row) => [row.product, row]));
    const activeRows = db.prepare(`
      SELECT product,
        COUNT(DISTINCT CASE WHEN day = ? THEN id END) AS activeToday,
        COUNT(DISTINCT CASE WHEN day >= ? THEN id END) AS wau,
        COUNT(DISTINCT id) AS mau
      FROM daily_active WHERE day >= ? GROUP BY product
    `).all(today, weekAgo, monthAgo);
    const activeByProduct = new Map(activeRows.map((row) => [row.product, row]));
    const versionRows = db.prepare('SELECT product, version, COUNT(*) AS users FROM users GROUP BY product, version ORDER BY users DESC').all();
    const platformRows = db.prepare('SELECT product, platform, COUNT(*) AS users FROM users GROUP BY product, platform ORDER BY users DESC').all();
    const topByProduct = (rows) => {
      const out = {};
      for (const row of rows) {
        if (!out[row.product]) out[row.product] = [];
        if (out[row.product].length < 3) out[row.product].push({ name: row.version || row.platform || 'unknown', users: Number(row.users) || 0 });
      }
      return out;
    };
    const versionsByProduct = topByProduct(versionRows);
    const platformsByProduct = topByProduct(platformRows);

    const products = scopeProducts.map((id) => {
      const summary = summaryByProduct.get(id) || {};
      const active = activeByProduct.get(id) || {};
      return {
        product: id,
        users: Number(summary.users) || 0,
        new7: Number(summary.new7) || 0,
        new30: Number(summary.new30) || 0,
        activeToday: Number(active.activeToday) || 0,
        wau: Number(active.wau) || 0,
        mau: Number(active.mau) || 0,
        versions: (versionsByProduct[id] || []).map((item) => item),
        platforms: (platformsByProduct[id] || []).map((item) => item),
      };
    });

    const activeDaily = db.prepare(`
      SELECT day, product, COUNT(DISTINCT id) AS active
      FROM daily_active WHERE day >= ?${productScope.sql}
      GROUP BY day, product
    `).all(startDay, ...productScope.params);
    const newDaily = db.prepare(`
      SELECT first_seen AS day, COUNT(DISTINCT id) AS users
      FROM users WHERE first_seen >= ?${productScope.sql}
      GROUP BY first_seen
    `).all(startDay, ...productScope.params);
    const activeMap = new Map();
    for (const row of activeDaily) {
      if (!activeMap.has(row.day)) activeMap.set(row.day, {});
      activeMap.get(row.day)[row.product] = Number(row.active) || 0;
    }
    const newMap = new Map(newDaily.map((row) => [row.day, Number(row.users) || 0]));
    const daily = [];
    for (let offset = -(days - 1); offset <= 0; offset += 1) {
      const day = dayOffset(today, offset);
      const byProduct = activeMap.get(day) || {};
      const productsMap = {};
      let total = 0;
      for (const id of scopeProducts) {
        const count = Number(byProduct[id]) || 0;
        productsMap[id] = count;
        total += count;
      }
      daily.push({ day, total, newUsers: newMap.get(day) || 0, products: productsMap });
    }

    const counterRows = (kind) => db.prepare(`
      SELECT name, SUM(count) AS clicks, COUNT(DISTINCT id) AS users
      FROM counters WHERE kind = ? AND day >= ?${productScope.sql}
      GROUP BY name ORDER BY clicks DESC, users DESC, name ASC
    `).all(kind, startDay, ...productScope.params).map((row) => ({
      name: row.name,
      clicks: Number(row.clicks) || 0,
      users: Number(row.users) || 0,
    }));

    const distribution = (column, extraWhere) => db.prepare(`
      SELECT ${column} AS name, COUNT(*) AS users FROM users
      WHERE 1 = 1${extraWhere || ''}${productScope.sql}
      GROUP BY ${column} ORDER BY users DESC
    `).all(...productScope.params).map((row) => ({ name: row.name || 'unknown', users: Number(row.users) || 0 }));

    return {
      ok: true,
      generatedAt: new Date(now()).toISOString(),
      range: { days, from: startDay, to: today, product },
      totals: {
        users, new7, new30, activeToday, wau, mau,
        d1: retention(1),
        d7: retention(7),
      },
      products,
      daily,
      tabs: counterRows('tab'),
      features: counterRows('feature'),
      meta: {
        versions: distribution('version'),
        platforms: distribution('platform'),
        locales: distribution('locale'),
        modes: distribution('mode'),
        themes: distribution('theme', " AND theme <> ''"),
      },
    };
  }

  // 看板轮询频繁但写入批次稀疏：按数据版本缓存统计结果 避免重复全表扫描阻塞上报写入。
  function getStats(query = {}) {
    const product = query.product === undefined ? 'all' : String(query.product || 'all');
    if (product !== 'all' && !PRODUCTS.includes(product)) throw badRequest('invalid product');
    const days = Math.max(1, Math.min(180, parseInt(query.days, 10) || 30));
    const key = product + '|' + days + '|' + usageDay(now()) + '|' + dataVersion;
    const cached = statsCache.get(key);
    if (cached) return cached;
    const result = computeStats(query);
    statsCache.clear();
    statsCache.set(key, result);
    return result;
  }

  const rateBuckets = new Map();
  let lastRateCleanup = 0;
  function isLoopbackAddress(address) {
    const value = String(address || '').toLowerCase();
    return value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1';
  }
  function clientAddress(req) {
    const remote = String((req.socket && req.socket.remoteAddress) || '');
    // 生产环境经 Caddy 反向代理时连接都来自 127.0.0.1，必须按 X-Forwarded-For 区分真实客户端，
    // 否则所有用户共用同一个限流桶；直连且非回环来源时不信任代理头。
    if (trustProxy && isLoopbackAddress(remote)) {
      const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      if (forwarded) return forwarded;
      const real = String(req.headers['x-real-ip'] || '').trim();
      if (real) return real;
    }
    return remote || 'unknown';
  }
  // 本机直连（未经过反向代理）打开看板免令牌：看板只在本机/部署机使用，公网代理入口仍要令牌。
  function isLocalDirect(req) {
    const remote = String((req.socket && req.socket.remoteAddress) || '');
    if (!isLoopbackAddress(remote)) return false;
    const headers = req.headers || {};
    return !headers['x-forwarded-for'] && !headers['x-real-ip'] && !headers.forwarded;
  }
  function cleanupRateBuckets(time) {
    if (time - lastRateCleanup < RATE_WINDOW_MS) return;
    lastRateCleanup = time;
    for (const [entryKey, entry] of rateBuckets) {
      if (time - entry.start >= RATE_WINDOW_MS) rateBuckets.delete(entryKey);
    }
    // 极端伪造大量来源时保护内存：清空后重新计数，避免 Map 无限增长。
    if (rateBuckets.size > MAX_RATE_BUCKETS) rateBuckets.clear();
  }
  function allowRequest(ip) {
    if (!rateLimitEnabled) return true;
    const key = String(ip || 'unknown');
    const time = now();
    cleanupRateBuckets(time);
    const bucket = rateBuckets.get(key);
    if (!bucket || time - bucket.start >= RATE_WINDOW_MS) {
      // 新来源也要立即限容：只靠每分钟清理的话 伪造大量来源的 60 秒内仍可能把 Map 撑大。
      if (!bucket && rateBuckets.size >= MAX_RATE_BUCKETS) {
        for (const [entryKey, entry] of rateBuckets) {
          if (time - entry.start >= RATE_WINDOW_MS) rateBuckets.delete(entryKey);
        }
        if (rateBuckets.size >= MAX_RATE_BUCKETS) rateBuckets.clear();
      }
      rateBuckets.set(key, { start: time, count: 1 });
      return true;
    }
    bucket.count += 1;
    return bucket.count <= RATE_MAX_REQUESTS;
  }

  const server = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); } catch (_) { return sendJson(res, 400, { ok: false, error: 'bad url' }); }
    const pathname = url.pathname;
    if (req.method === 'GET' && pathname === '/healthz') return sendJson(res, 200, { ok: true });
    // 客户端默认上报地址是 /usage/v1/events（反向代理按前缀转发时不剥前缀），
    // 同时保留 /v1/events 供直连与自托管使用。
    if (req.method === 'POST' && (pathname === '/v1/events' || pathname === '/usage/v1/events')) {
      const declaredLength = Number(req.headers['content-length'] || 0);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
        return sendJson(res, 413, { ok: false, error: 'payload too large' });
      }
      if (!allowRequest(clientAddress(req))) {
        return sendJson(res, 429, { ok: false, error: 'rate limited' }, { 'Retry-After': String(Math.ceil(RATE_WINDOW_MS / 1000)) });
      }
      return readJsonBody(req, MAX_BODY_BYTES).then((payload) => {
        let pending;
        try {
          pending = enqueuePayload(payload);
        } catch (error) {
          return sendJson(res, error.status || 400, { ok: false, error: error.message || 'invalid payload' });
        }
        return pending.then(() => {
          if (res.writableEnded) return;
          res.writeHead(204, { 'X-WorkDaddy-Usage': '1', 'Cache-Control': 'no-store' });
          res.end();
        }, (error) => sendJson(res, error.status || 500, { ok: false, error: error.message || 'write failed' }));
      }).catch((error) => sendJson(res, error.status || 400, { ok: false, error: error.message || 'invalid payload' }));
    }
    if (req.method === 'GET' && pathname === '/api/stats') {
      const header = String(req.headers.authorization || '');
      const token = header.startsWith('Bearer ') ? header.slice(7).trim() : String(url.searchParams.get('token') || '');
      if (!(adminOpen || (localOpen && isLocalDirect(req))) && !tokenMatches(token, adminToken)) {
        return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      }
      try {
        return sendJson(res, 200, getStats({ product: url.searchParams.get('product') || 'all', days: url.searchParams.get('days') || 30 }));
      } catch (error) {
        return sendJson(res, error.status || 400, { ok: false, error: error.message || 'bad request' });
      }
    }
    if (req.method === 'GET' && (pathname === '/' || pathname === '/admin' || pathname === '/admin/')) {
      try {
        const html = fs.readFileSync(path.join(__dirname, 'dashboard.html'));
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        });
        return res.end(html);
      } catch (_) {
        return sendJson(res, 500, { ok: false, error: 'dashboard missing' });
      }
    }
    return sendJson(res, 404, { ok: false, error: 'not found' });
  });

  // 防止慢连接与半开连接长期占用资源。
  server.headersTimeout = 15000;
  server.requestTimeout = 20000;
  server.keepAliveTimeout = 65000;

  function drainPendingWrites() {
    if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
    while (pendingWrites.length) {
      const batch = pendingWrites.splice(0, INGEST_BATCH_SIZE);
      try {
        writeRecords(batch.map((item) => item.record));
        for (const item of batch) item.resolve({ ok: true });
      } catch (error) {
        for (const item of batch) item.reject(error);
      }
    }
  }

  function close() {
    // 关闭前把队列里的所有批次写完再关库 否则剩余批次会写到已关闭的数据库而丢失。
    try { drainPendingWrites(); } catch (_) {}
    try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch (_) {}
    try { server.close(); } catch (_) {}
    try { db.close(); } catch (_) {}
  }

  return { server, db, close, ingest, getStats, adminToken };
}

if (require.main === module) {
  const generatedToken = !process.env.ADMIN_TOKEN;
  const adminToken = process.env.ADMIN_TOKEN || crypto.randomBytes(18).toString('hex');
  const openAccess = process.env.ADMIN_OPEN === '1';
  const port = parseInt(process.env.PORT || '8787', 10);
  const host = process.env.HOST || '127.0.0.1';
  const collector = createCollector({ adminToken });
  collector.server.listen(port, host, 4096, () => {
    const shownHost = host === '0.0.0.0' ? '127.0.0.1' : host;
    process.stdout.write(`[collector] listening on http://${host}:${port}\n`);
    process.stdout.write(`[collector] dashboard: http://${shownHost}:${port}/admin\n`);
    if (openAccess) process.stdout.write('[collector] ADMIN_OPEN=1 已开启免令牌访问 任何能访问该地址的人都能查看统计\n');
    else if (generatedToken) process.stdout.write('[collector] ADMIN_TOKEN 未设置 已生成随机令牌 经反向代理访问时需要\n');
  });
  const shutdown = () => {
    try { collector.close(); } catch (_) {}
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createCollector, usageDay, dayOffset, PRODUCTS, TABS, FEATURES };
