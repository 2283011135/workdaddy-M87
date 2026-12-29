'use strict';

// 匿名使用统计（客户端）：只上报匿名安装标识、产品版本、平台架构、每日活跃与功能使用次数。
// 不上报账号、会话、提示词、路径或任何文件内容；关于页有总开关，关闭后立即停止上传并清空待发队列。
// 计数按天累计保存在内存中并防抖落盘；上传只发送自上次确认后有变化的字段，服务端对同一天同一项取最大值（幂等）。
// 首次安装启动后立即注册上报（0–3 秒抖动）；之后同一安装两次上传至少间隔 30 分钟并加 ±20% 抖动。
// 唯一用户按 (product, id) 去重；安装标识保存在应用数据目录之外，卸载重装后保持不变。

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { telemetryEnabled } = require('./sentry-report.js');

const SCHEMA_VERSION = 1;
const DAY_MS = 24 * 3600 * 1000;
const KEEP_DAYS = 14;
const REQUEST_TIMEOUT_MS = 10000;
// 合并上报窗口与最小发送间隔：首次变化 30 秒内发一次，之后同一安装至少间隔 30 分钟并加 ±20% 抖动，
// 避免上万用户同时在线时每个点击都触发一次请求。
const FLUSH_DEBOUNCE_MS = 30000;
const MIN_SEND_INTERVAL_MS = 30 * 60 * 1000;
const MIN_SEND_JITTER_RATIO = 0.2;
// 全新安装首次启动后 0–3 秒内立即上报安装标识与当天活跃，不依赖面板打开或任何功能使用。
const INSTALL_FLUSH_JITTER_MS = 3000;
const STARTUP_FLUSH_DELAY_MS = 5000;
const STARTUP_JITTER_MS = 40000;
const PERIODIC_FLUSH_MS = 30 * 60 * 1000;
const PERSIST_DEBOUNCE_MS = 1000;
const RETRY_BASE_MS = 5 * 60 * 1000;
const RETRY_MAX_MS = 60 * 60 * 1000;
const RETRY_JITTER_RATIO = 0.2;
// 400/401/403/404/413/415/422 属于永久性拒绝 重试只会浪费流量 保留本地数据但暂停自动重试。
const PERMANENT_STATUSES = new Set([400, 401, 403, 404, 413, 415, 422]);

// 接收地址走 HTTPS 443，证书是服务器上的自签 IP 证书；这里固定信任它的签发 CA（usage-collector-ca.pem），
// 不依赖系统证书库。留空表示不上传；本地调试或自托管可用环境变量 WORKDADDY_USAGE_ENDPOINT 覆盖。
const DEFAULT_ENDPOINT = 'https://140.143.246.193/usage/v1/events';
const PINNED_HOST = '140.143.246.193';
const PINNED_CA_FILE = path.join(__dirname, 'usage-collector-ca.pem');

const PRODUCTS = Object.freeze(['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl']);
// 功能名白名单：客户端只发这些稳定短名，服务端也只接受这些名字。
const FEATURES = Object.freeze([
  'account_switch', 'account_login', 'account_export', 'account_import', 'session_copy',
  'session_delete', 'session_export', 'session_import', 'session_dedupe', 'session_pool',
  'session_sync', 'session_search', 'session_restore', 'session_cleanup',
  'automation_run', 'automation_save', 'automation_import', 'automation_export',
  'theme_apply', 'theme_save', 'wallpaper_set', 'wallpaper_rotation', 'language_switch',
  'storage_cleanup', 'update_install', 'sleep_mode', 'growth_claim',
  'token_stats', 'usage_export', 'auto_renew',
]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function usageDay(time) {
  return new Date(Number(time) + 8 * 3600000).toISOString().slice(0, 10);
}

function normalizeEndpoint(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  let url;
  try { url = new URL(raw); } catch (_) { return ''; }
  if (url.protocol !== 'https:') {
    const local = url.protocol === 'http:' && /^(127\.0\.0\.1|localhost|\[::1\])$/i.test(url.hostname);
    if (!local) return '';
  }
  if (url.username || url.password) return '';
  return url.toString();
}

function resolveEndpoint(env = process.env) {
  const override = env && env.WORKDADDY_USAGE_ENDPOINT;
  return normalizeEndpoint(override !== undefined && override !== '' ? override : DEFAULT_ENDPOINT);
}

// 安装标识放在应用数据目录之外，卸载、清理数据目录或重装都不会换新：
// Windows  %LOCALAPPDATA%\WorkDaddy\usage-client-id（安装目录在 Programs 下，数据目录在 Roaming）
// macOS    ~/Library/Application Support/WorkDaddyUsage/client-id
// Linux    $XDG_STATE_HOME/WorkDaddy/usage-client-id（默认 ~/.local/state）
function usageClientIdPath(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const home = options.home || os.homedir();
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return path.join(base, 'WorkDaddy', 'usage-client-id');
  }
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'WorkDaddyUsage', 'client-id');
  }
  const base = env.XDG_STATE_HOME || path.join(home, '.local', 'state');
  return path.join(base, 'WorkDaddy', 'usage-client-id');
}

function readClientIdFile(file) {
  try {
    const value = fs.readFileSync(file, 'utf8').trim().toLowerCase();
    if (!UUID_PATTERN.test(value)) return null;
    try { fs.chmodSync(file, 0o600); } catch (_) {}
    return value;
  } catch (_) {
    return null;
  }
}

function persistClientId(file, id) {
  let temp = '';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const existing = readClientIdFile(file);
    if (existing) return existing;
    temp = `${file}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(temp, id + '\n', { flag: 'wx', mode: 0o600 });
    try {
      // 原子发布：两个产品同时首次启动时只有一个能创建成功，另一个读取赢家的值。
      fs.linkSync(temp, file);
    } catch (error) {
      if (!error || error.code !== 'EEXIST') {
        try {
          fs.writeFileSync(file, id + '\n', { flag: 'wx', mode: 0o600 });
        } catch (fallbackError) {
          if (!fallbackError || fallbackError.code !== 'EEXIST') throw fallbackError;
        }
      }
    }
    try { fs.chmodSync(file, 0o600); } catch (_) {}
    return readClientIdFile(file);
  } catch (_) {
    return null;
  } finally {
    if (temp) try { fs.unlinkSync(temp); } catch (_) {}
  }
}

function readOrCreateClientId(options = {}) {
  const provided = String(options.clientId || '').trim().toLowerCase();
  if (UUID_PATTERN.test(provided)) return { id: provided, persistent: true, created: false };
  const file = options.idFile || usageClientIdPath(options);
  const existing = readClientIdFile(file);
  if (existing) return { id: existing, persistent: true, created: false };
  // 兼容旧版共享数据目录里的 installation-id：老用户沿用原值，不因升级多算一个用户。
  const legacyFiles = Array.isArray(options.legacyIdFiles) ? options.legacyIdFiles : [];
  for (const legacy of legacyFiles) {
    const legacyId = readClientIdFile(legacy);
    if (!legacyId) continue;
    const persisted = persistClientId(file, legacyId);
    return { id: persisted || legacyId, persistent: true, created: false };
  }
  const generated = crypto.randomUUID().toLowerCase();
  const persisted = persistClientId(file, generated);
  if (persisted) return { id: persisted, persistent: true, created: true };
  // 无法落盘时只返回临时标识；上报前会检查 persistent，避免重装后重复计数。
  return { id: generated, persistent: false, created: true };
}

let pinnedCaCache = null;
let pinnedCaLoaded = false;
function pinnedCaFor(hostname) {
  if (String(hostname || '').toLowerCase() !== PINNED_HOST) return undefined;
  if (pinnedCaLoaded) return pinnedCaCache;
  pinnedCaLoaded = true;
  try {
    const pem = fs.readFileSync(PINNED_CA_FILE, 'utf8');
    pinnedCaCache = /-----BEGIN CERTIFICATE-----/.test(pem) ? pem : undefined;
  } catch (_) {
    pinnedCaCache = undefined;
  }
  return pinnedCaCache;
}

function postUsage(endpoint, payload) {
  return new Promise((resolve) => {
    let url;
    try { url = new URL(endpoint); } catch (_) { resolve({ ok: false, status: 0 }); return; }
    const lib = url.protocol === 'https:' ? https : http;
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const ca = url.protocol === 'https:' ? pinnedCaFor(hostname) : undefined;
    const data = Buffer.from(JSON.stringify(payload), 'utf8');
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let req;
    try {
      req = lib.request({
        protocol: url.protocol,
        hostname,
        port: url.port || undefined,
        path: url.pathname + url.search,
        method: 'POST',
        ...(ca ? { ca } : {}),
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': data.length,
          'X-WorkDaddy-Usage': '1',
          'User-Agent': 'workdaddy-usage/1',
        },
      }, (res) => {
        const ok = (res.statusCode === 200 || res.statusCode === 204) &&
          String(res.headers['x-workdaddy-usage'] || '') === '1';
        const retryAfterSeconds = Math.max(0, Math.min(86400, parseInt(String(res.headers['retry-after'] || ''), 10) || 0));
        res.resume();
        res.on('end', () => finish({ ok, status: res.statusCode, retryAfterMs: retryAfterSeconds * 1000 }));
        res.on('error', () => finish({ ok: false, status: res.statusCode, retryAfterMs: retryAfterSeconds * 1000 }));
      });
    } catch (_) {
      finish({ ok: false, status: 0 });
      return;
    }
    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      try { req.destroy(new Error('usage request timeout')); } catch (_) {}
      finish({ ok: false, status: 0 });
    });
    req.on('error', () => finish({ ok: false, status: 0 }));
    req.end(data);
  });
}

function cleanCounterMap(value, allowlist) {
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

function cleanDayMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [day, bucket] of Object.entries(raw)) {
    if (!DAY_PATTERN.test(day) || !bucket || typeof bucket !== 'object') continue;
    const features = cleanCounterMap(bucket.features, FEATURES);
    const active = bucket.active ? 1 : 0;
    if (!active && !Object.keys(features).length) continue;
    const entry = {};
    if (active) entry.active = 1;
    if (Object.keys(features).length) entry.features = features;
    out[day] = entry;
  }
  return out;
}

function sanitizeState(raw) {
  const state = {
    v: SCHEMA_VERSION, days: {}, acked: {}, registered: false, blocked: false,
    lastSentAt: 0, nextSendAt: 0, retryDelayMs: 0, retryAt: 0,
  };
  if (!raw || typeof raw !== 'object') return state;
  if (Number.isFinite(Number(raw.lastSentAt))) state.lastSentAt = Number(raw.lastSentAt);
  if (Number.isFinite(Number(raw.nextSendAt))) state.nextSendAt = Math.max(0, Number(raw.nextSendAt));
  if (Number.isFinite(Number(raw.retryDelayMs))) state.retryDelayMs = Math.max(0, Number(raw.retryDelayMs));
  if (Number.isFinite(Number(raw.retryAt))) state.retryAt = Math.max(0, Number(raw.retryAt));
  state.blocked = raw.blocked === true;
  state.days = cleanDayMap(raw.days);
  state.acked = cleanDayMap(raw.acked);
  // 旧版状态没有 registered 字段：有历史计数或发送记录的老用户视为已注册，升级不触发立即上报。
  state.registered = raw.registered === true || Object.keys(state.days).length > 0 ||
    state.lastSentAt > 0 || DAY_PATTERN.test(String(raw.lastSentDay || ''));
  return state;
}

function createUsageAnalytics(options = {}) {
  const dataDir = options.dataDir;
  if (!dataDir) throw new TypeError('usage analytics requires dataDir');
  const stateFile = path.join(dataDir, 'usage-analytics.json');
  const profile = String(options.profile || '');
  const version = String(options.version || '');
  const env = options.env || process.env;
  const endpoint = normalizeEndpoint(options.endpoint !== undefined ? options.endpoint : resolveEndpoint(env));
  const now = options.now || Date.now;
  const random = typeof options.random === 'function' ? options.random : Math.random;
  const send = options.send || postUsage;
  const isEnabled = options.enabled || (() => telemetryEnabled(env));
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const getIdentity = options.identity || (() => readOrCreateClientId({
    idFile: options.idFile,
    clientId: options.clientId,
    legacyIdFiles: options.legacyIdFiles,
    platform,
    env,
    home: options.home,
  }));

  let stateCache = null;
  let persistTimer = null;
  let flushTimer = null;
  let flushTimerDue = 0;
  let periodicTimer = null;
  let inFlight = null;
  let generation = 0;
  let started = false;
  let freshInstallCache = null;

  // 首次安装判定：安装标识首次创建才算全新安装；老用户升级或卸载重装沿用原标识，不重复弹首启告知。
  function firstInstall() {
    if (freshInstallCache === null) freshInstallCache = !!getIdentity().created;
    return freshInstallCache;
  }

  function loadState() {
    try {
      return sanitizeState(JSON.parse(fs.readFileSync(stateFile, 'utf8')));
    } catch (_) {
      return sanitizeState(null);
    }
  }

  function saveState(state) {
    const temp = `${stateFile}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
    try {
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(temp, JSON.stringify(state) + '\n', { mode: 0o600 });
      try {
        fs.renameSync(temp, stateFile);
      } catch (error) {
        // Windows 覆盖已有文件时 rename 可能失败；统计状态非敏感，退回复制覆盖。
        if (error && (error.code === 'EEXIST' || error.code === 'EPERM' || error.code === 'ENOTEMPTY')) {
          fs.copyFileSync(temp, stateFile);
          try { fs.unlinkSync(temp); } catch (_) {}
        } else {
          throw error;
        }
      }
      try { fs.chmodSync(stateFile, 0o600); } catch (_) {}
    } catch (_) {
      try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch (_) {}
    }
  }

  function getState() {
    if (!stateCache) stateCache = loadState();
    return stateCache;
  }

  function persistNow() {
    if (!stateCache) return;
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
    saveState(stateCache);
  }

  // 状态常驻内存，磁盘写入合并到 1 秒窗口；上报前与停止时强制落盘，崩溃最多丢 1 秒内的计数。
  function persistSoon() {
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      if (stateCache) saveState(stateCache);
    }, PERSIST_DEBOUNCE_MS);
    if (persistTimer.unref) persistTimer.unref();
  }

  function pruneDays(state) {
    const cutoff = usageDay(now() - (KEEP_DAYS - 1) * DAY_MS);
    const today = usageDay(now());
    for (const day of Object.keys(state.days)) {
      if (day < cutoff || day > today) delete state.days[day];
    }
    for (const day of Object.keys(state.acked)) {
      if (!state.days[day]) delete state.acked[day];
    }
  }

  function jitterDelay(baseMs, ratio) {
    const base = Math.max(0, Number(baseMs) || 0);
    const r = Math.min(1, Math.max(0, Number(random()) || 0));
    return Math.round(base * (1 - ratio + r * ratio * 2));
  }

  function clearTimers() {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; flushTimerDue = 0; }
    if (periodicTimer) { clearInterval(periodicTimer); periodicTimer = null; }
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  }

  function gateFor(state) {
    const minGate = Number(state.nextSendAt) || ((Number(state.lastSentAt) || 0) + MIN_SEND_INTERVAL_MS);
    return Math.max(minGate, Number(state.retryAt) || 0);
  }

  function scheduleFlush(delay, gateAt) {
    if (!isEnabled()) return;
    const wait = Math.max(0, Number(delay) || 0);
    const due = Math.max(Date.now() + wait, Number(gateAt) || 0);
    if (flushTimer && flushTimerDue <= due) return;
    if (flushTimer) clearTimeout(flushTimer);
    flushTimerDue = due;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushTimerDue = 0;
      flush().catch(() => {});
    }, Math.max(0, due - Date.now()));
    if (flushTimer.unref) flushTimer.unref();
  }

  function dayBucket(state, day) {
    let bucket = state.days[day];
    if (!bucket) {
      bucket = { active: 1, features: {} };
      state.days[day] = bucket;
    }
    bucket.active = 1;
    if (!bucket.features) bucket.features = {};
    return bucket;
  }

  // 只取「当前累计值 > 上次已确认值」的字段：仍发累计值，服务端取最大值即可幂等。
  function buildChanges(state) {
    const changes = {};
    for (const [day, bucket] of Object.entries(state.days)) {
      const acked = state.acked[day] || {};
      const out = {};
      if (bucket.active && !acked.active) out.active = 1;
      const features = {};
      for (const [name, count] of Object.entries(bucket.features || {})) {
        const sent = Number(acked.features && acked.features[name]) || 0;
        if (count > sent) features[name] = count;
      }
      if (Object.keys(features).length) out.features = features;
      if (out.active || out.features) changes[day] = out;
    }
    return changes;
  }

  function track(kind, name, count) {
    if (!isEnabled()) return false;
    if (kind !== 'feature') return false;
    const clean = String(name || '');
    if (!FEATURES.includes(clean)) return false;
    const add = Math.max(1, Math.min(100, Math.floor(Number(count) || 1)));
    const state = getState();
    pruneDays(state);
    const bucket = dayBucket(state, usageDay(now()));
    bucket.features[clean] = Math.min(1000000, (bucket.features[clean] || 0) + add);
    state.blocked = false;
    persistSoon();
    scheduleFlush(FLUSH_DEBOUNCE_MS, gateFor(state));
    return true;
  }

  function active() {
    if (!isEnabled()) return false;
    const state = getState();
    pruneDays(state);
    dayBucket(state, usageDay(now()));
    state.blocked = false;
    persistSoon();
    scheduleFlush(FLUSH_DEBOUNCE_MS, gateFor(state));
    return true;
  }

  // 全新安装首次启动：写入当天活跃并立即安排上报（0–3 秒随机抖动），不等面板打开或任何功能使用。
  function register() {
    if (!isEnabled()) return false;
    const state = getState();
    pruneDays(state);
    if (state.registered) return false;
    state.registered = true;
    dayBucket(state, usageDay(now()));
    state.blocked = false;
    persistNow();
    scheduleFlush(Math.round(Math.min(1, Math.max(0, Number(random()) || 0)) * INSTALL_FLUSH_JITTER_MS), 0);
    return true;
  }

  function flush() {
    if (!isEnabled()) return Promise.resolve({ skipped: 'disabled' });
    if (!endpoint) return Promise.resolve({ skipped: 'no-endpoint' });
    if (!PRODUCTS.includes(profile)) return Promise.resolve({ skipped: 'profile' });
    if (inFlight) return inFlight;
    const gen = generation;
    inFlight = (async () => {
      const identity = getIdentity();
      // 临时标识无法跨重装保持，不上报，避免卸载重装被重复计为新用户。
      if (!identity || !identity.id || !identity.persistent) return { skipped: 'no-persistent-id' };
      let state = getState();
      pruneDays(state);
      if (state.blocked) return { skipped: 'unchanged' };
      const changes = buildChanges(state);
      if (!Object.keys(changes).length) return { skipped: 'unchanged' };
      // 最小发送间隔与失败退避统一在 flush 内把关 周期任务 启动补发 面板手动触发都不能绕过。
      const gateAt = gateFor(state);
      if (now() < gateAt) return { skipped: 'throttled', retryInMs: gateAt - now() };
      persistNow();
      const payload = {
        v: SCHEMA_VERSION,
        id: identity.id,
        product: profile,
        version,
        platform,
        arch,
        days: changes,
      };
      let result;
      try { result = await send(endpoint, payload); } catch (_) { result = { ok: false, status: 0 }; }
      if (gen !== generation || !isEnabled()) return { skipped: 'disabled' };
      // 等待响应期间 track/active 可能已写入新计数或跨天数据：必须重读最新状态再合并 不能拿旧快照覆盖。
      state = getState();
      pruneDays(state);
      const status = (result && result.status) || 0;
      if (result && result.ok) {
        const today = usageDay(now());
        for (const [day, sent] of Object.entries(changes)) {
          const ack = state.acked[day] || (state.acked[day] = {});
          if (sent.active) ack.active = 1;
          if (sent.features) {
            if (!ack.features) ack.features = {};
            for (const [name, value] of Object.entries(sent.features)) {
              ack.features[name] = Math.max(Number(ack.features[name]) || 0, value);
            }
          }
        }
        for (const day of Object.keys(state.days)) {
          if (day >= today) continue;
          const remaining = buildChanges({ days: { [day]: state.days[day] }, acked: { [day]: state.acked[day] || {} } });
          // 历史日期服务端已定稿：没有发送期间新增的变化就删除，有变化则保留待下一轮补发。
          if (!Object.keys(remaining).length) {
            delete state.days[day];
            delete state.acked[day];
          }
        }
        state.lastSentAt = now();
        state.nextSendAt = state.lastSentAt + jitterDelay(MIN_SEND_INTERVAL_MS, MIN_SEND_JITTER_RATIO);
        state.retryAt = 0;
        state.retryDelayMs = 0;
        persistNow();
        if (Object.keys(buildChanges(state)).length) scheduleFlush(0, state.nextSendAt);
        return { sent: true, status: status || 204 };
      }
      if (PERMANENT_STATUSES.has(status)) {
        // 载荷或白名单不匹配属于永久拒绝：暂停自动重试 等本地出现新变化再试 避免无限重试流量。
        state.blocked = true;
        state.retryAt = 0;
        state.retryDelayMs = 0;
        persistNow();
        return { sent: false, status, permanent: true };
      }
      const nextBase = Math.min(RETRY_MAX_MS, Math.max(RETRY_BASE_MS, (state.retryDelayMs || 0) * 2));
      let delay = Math.min(RETRY_MAX_MS, Math.max(1000, jitterDelay(nextBase, RETRY_JITTER_RATIO)));
      if (Number(result && result.retryAfterMs) > 0) delay = Math.min(RETRY_MAX_MS, Math.max(delay, Number(result.retryAfterMs)));
      state.retryDelayMs = delay;
      state.retryAt = now() + delay;
      persistNow();
      scheduleFlush(delay, state.retryAt);
      return { sent: false, status };
    })().catch(() => ({ sent: false, status: 0 })).finally(() => { inFlight = null; });
    return inFlight;
  }

  function onSettingChanged(enabled) {
    generation += 1;
    if (!enabled) {
      clearTimers();
      const state = getState();
      state.days = {};
      state.acked = {};
      state.blocked = false;
      state.lastSentAt = 0;
      state.nextSendAt = 0;
      state.retryAt = 0;
      state.retryDelayMs = 0;
      persistNow();
      return;
    }
    const state = getState();
    if (!state.registered) register();
    else scheduleFlush(1500, 0);
  }

  function start() {
    if (started) return;
    started = true;
    const state = getState();
    // 全新安装先安排 0–3 秒内立即注册上报；老用户维持 5–45 秒错峰启动补发。
    register();
    // 启动后随机延迟 5-45 秒再首次补发 把大量客户端的启动流量摊开。
    scheduleFlush(STARTUP_FLUSH_DELAY_MS + Math.round(Math.min(1, Math.max(0, Number(random()) || 0)) * STARTUP_JITTER_MS), gateFor(state));
    periodicTimer = setInterval(() => { flush().catch(() => {}); }, PERIODIC_FLUSH_MS);
    if (periodicTimer.unref) periodicTimer.unref();
  }

  function stop() {
    started = false;
    if (stateCache) persistNow();
    clearTimers();
  }

  function status() {
    const state = getState();
    return {
      enabled: !!isEnabled(),
      endpointConfigured: !!endpoint,
      pendingDays: Object.keys(buildChanges(state)).length,
      registered: !!state.registered,
      lastSentAt: Number(state.lastSentAt) || 0,
    };
  }

  return {
    track,
    active,
    register,
    flush,
    start,
    stop,
    onSettingChanged,
    status,
    firstInstall,
    endpoint: () => endpoint,
  };
}

module.exports = {
  SCHEMA_VERSION,
  KEEP_DAYS,
  DEFAULT_ENDPOINT,
  PINNED_HOST,
  PINNED_CA_FILE,
  PRODUCTS,
  FEATURES,
  usageDay,
  normalizeEndpoint,
  resolveEndpoint,
  pinnedCaFor,
  usageClientIdPath,
  readOrCreateClientId,
  postUsage,
  createUsageAnalytics,
};
