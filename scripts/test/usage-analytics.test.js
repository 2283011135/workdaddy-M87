'use strict';
// 匿名使用统计客户端：安装标识跨重装保持、安装即注册、增量上报、30 分钟节流、关闭清空与白名单校验。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const {
  usageDay,
  normalizeEndpoint,
  usageClientIdPath,
  readOrCreateClientId,
  createUsageAnalytics,
  PRODUCTS,
  FEATURES,
} = require('../usage-analytics.js');

const UUID_A = '11111111-2222-4333-8444-555555555555';
const UUID_B = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const T0 = Date.parse('2026-12-27T02:00:00Z');
const MIN = 60 * 1000;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdd-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function memoryAnalytics(t, overrides = {}) {
  const dir = overrides.dataDir || tempDir(t);
  const sent = [];
  let enabled = overrides.enabled !== false;
  let time = overrides.time || T0;
  const analytics = createUsageAnalytics({
    dataDir: dir,
    profile: overrides.profile || 'workbuddy-cn',
    version: '5.2.0.24',
    endpoint: overrides.endpoint !== undefined ? overrides.endpoint : 'https://usage.example.test/v1/events',
    enabled: () => enabled,
    now: () => time,
    random: overrides.random || (() => 0.5),
    identity: overrides.identity || (() => ({ id: UUID_A, persistent: true })),
    platform: 'win32',
    arch: 'x64',
    send: overrides.send || (async (endpoint, payload) => {
      sent.push({ endpoint, payload });
      return { ok: true, status: 204 };
    }),
  });
  t.after(() => analytics.stop());
  return {
    analytics,
    sent,
    dir,
    setEnabled(value) { enabled = value; },
    setTime(value) { time = value; },
  };
}

test('安装标识写入数据目录之外 重装或清理数据目录后保持不变', (t) => {
  const base = tempDir(t);
  const idFile = path.join(base, 'stable', 'usage-client-id');
  const first = readOrCreateClientId({ idFile });
  assert.equal(first.persistent, true);
  assert.match(first.id, /^[0-9a-f-]{36}$/);
  // 删除产品数据目录再读取（模拟卸载重装）：标识仍在原位且值不变。
  const dataDir = path.join(base, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
  const second = readOrCreateClientId({ idFile });
  assert.equal(second.id, first.id);
  assert.equal(second.created, false);
  assert.equal(fs.readFileSync(idFile, 'utf8').trim(), first.id);
});

test('安装标识按平台落在应用数据目录之外 并兼容旧版 installation-id', (t) => {
  const base = tempDir(t);
  assert.equal(usageClientIdPath({ platform: 'win32', env: { LOCALAPPDATA: base }, home: base }),
    path.join(base, 'WorkDaddy', 'usage-client-id'));
  assert.equal(usageClientIdPath({ platform: 'darwin', env: {}, home: base }),
    path.join(base, 'Library', 'Application Support', 'WorkDaddyUsage', 'client-id'));
  assert.equal(usageClientIdPath({ platform: 'linux', env: { XDG_STATE_HOME: base }, home: base }),
    path.join(base, 'WorkDaddy', 'usage-client-id'));
  const legacy = path.join(base, 'legacy-installation-id');
  fs.writeFileSync(legacy, UUID_B + '\n');
  const idFile = path.join(base, 'stable', 'usage-client-id');
  const migrated = readOrCreateClientId({ idFile, legacyIdFiles: [legacy] });
  assert.equal(migrated.id, UUID_B);
  assert.equal(migrated.persistent, true);
  assert.equal(fs.readFileSync(idFile, 'utf8').trim(), UUID_B);
});

test('只记功能使用 载荷不含页签与偏好字段 同天只补发变化字段', async (t) => {
  const { analytics, sent, setTime, dir } = memoryAnalytics(t);
  assert.equal(analytics.track('tab', 'account'), false, '页签点击不再记录');
  assert.equal(analytics.track('feature', 'account_switch'), true);
  assert.equal(analytics.track('feature', 'account_switch'), true);
  assert.equal(analytics.track('feature', 'token_stats'), true);
  assert.equal(analytics.track('feature', 'unknown_feature'), false);
  assert.equal(analytics.active(), true);

  const first = await analytics.flush();
  assert.equal(first.sent, true);
  assert.equal(sent.length, 1);
  const payload = sent[0].payload;
  assert.equal(payload.v, 1);
  assert.equal(payload.id, UUID_A);
  assert.equal(payload.product, 'workbuddy-cn');
  assert.equal(payload.version, '5.2.0.24');
  assert.equal(payload.mode, undefined);
  assert.equal(payload.locale, undefined);
  assert.equal(payload.theme, undefined);
  assert.equal(payload.osRelease, undefined);
  const today = usageDay(T0);
  assert.deepEqual(payload.days[today], { active: 1, features: { account_switch: 2, token_stats: 1 } });
  assert.equal(payload.days[today].tabs, undefined);

  // 同一天继续使用：只发有变化的字段（仍为累计值），已确认的 active 与 token_stats 不再重发。
  setTime(T0 + 31 * MIN);
  analytics.track('feature', 'account_switch');
  const second = await analytics.flush();
  assert.equal(second.sent, true);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].payload.days[today], { features: { account_switch: 3 } });
  assert.equal((await analytics.flush()).skipped, 'unchanged', '没有变化不得重复发送');

  // 状态落盘：flush 后文件里只保留当天桶与已确认快照。
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'usage-analytics.json'), 'utf8'));
  assert.deepEqual(Object.keys(state.days), [today]);
  assert.equal(state.acked[today].active, 1);
  assert.equal(state.acked[today].features.account_switch, 3);
});

test('跨天后历史日期在成功后清理 未确认的历史变化会补发', async (t) => {
  const { analytics, sent, setTime, dir } = memoryAnalytics(t);
  analytics.track('feature', 'account_switch');
  await analytics.flush();
  const day1 = usageDay(T0);
  // 当天发送后又新增一次但未到发送间隔：跨天后再发必须带上昨天的增量。
  analytics.track('feature', 'session_search');
  setTime(Date.parse('2026-12-28T02:00:00Z'));
  analytics.track('feature', 'token_stats');
  const result = await analytics.flush();
  assert.equal(result.sent, true);
  const payload = sent[1].payload;
  assert.deepEqual(payload.days[day1], { features: { session_search: 1 } }, '昨天未确认的变化继续补发');
  assert.deepEqual(payload.days['2026-12-28'], { active: 1, features: { token_stats: 1 } });
  const remaining = JSON.parse(fs.readFileSync(path.join(dir, 'usage-analytics.json'), 'utf8'));
  assert.deepEqual(Object.keys(remaining.days), ['2026-12-28'], '历史日期发送成功后删除');
});

test('全新安装首次启动立即注册上报 升级老用户不触发立即上报', async (t) => {
  const fresh = memoryAnalytics(t, { random: () => 0 });
  fresh.analytics.start();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(fresh.sent.length, 1, '全新安装 0–3 秒内立即上报');
  const payload = fresh.sent[0].payload;
  assert.deepEqual(payload.days[usageDay(T0)], { active: 1 });
  assert.equal(fresh.analytics.status().registered, true);
  assert.equal(fresh.analytics.register(), false, '已注册不重复触发');
  fresh.analytics.stop();

  // 旧版状态（有发送记录、无 registered 字段）视为已注册：start 走 5–45 秒错峰，不会立刻发。
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'usage-analytics.json'), JSON.stringify({
    v: 1, days: {}, lastSentAt: T0 - 60 * MIN, lastSentDay: '2026-12-26', dirty: false,
  }));
  const legacy = memoryAnalytics(t, { dataDir: dir, random: () => 0 });
  assert.equal(legacy.analytics.status().registered, true);
  legacy.analytics.start();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(legacy.sent.length, 0, '老用户升级不立即上报');
  legacy.analytics.stop();
});

test('旧版状态文件里的页签与偏好字段升级后被丢弃 只上报活跃与功能', async (t) => {
  const dir = tempDir(t);
  const today = usageDay(T0);
  fs.writeFileSync(path.join(dir, 'usage-analytics.json'), JSON.stringify({
    v: 1, lastSentAt: 0, lastSentDay: '', dirty: true,
    lastMeta: { locale: 'en', theme: 'nebula' },
    days: { [today]: { active: 1, tabs: { account: 5, sessions: 2 }, features: { account_switch: 2 }, meta: { locale: 'en', theme: 'nebula' } } },
  }));
  const { analytics, sent } = memoryAnalytics(t, { dataDir: dir });
  assert.equal(analytics.status().registered, true);
  const result = await analytics.flush();
  assert.equal(result.sent, true);
  assert.deepEqual(sent[0].payload.days[today], { active: 1, features: { account_switch: 2 } });
  assert.equal(sent[0].payload.locale, undefined);
  assert.equal(sent[0].payload.theme, undefined);
});

test('上报失败保留队列 关闭开关后立即停止并清空待发数据', async (t) => {
  const { analytics, dir, setEnabled } = memoryAnalytics(t, {
    send: async () => ({ ok: false, status: 0 }),
  });
  analytics.track('feature', 'token_stats');
  analytics.active();
  const failed = await analytics.flush();
  assert.equal(failed.sent, false);
  const stateFile = path.join(dir, 'usage-analytics.json');
  const afterFailure = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(Object.keys(afterFailure.days).length, 1);
  assert.equal(analytics.status().pendingDays, 1);

  setEnabled(false);
  analytics.onSettingChanged(false);
  assert.equal(analytics.track('feature', 'account_switch'), false);
  assert.equal(analytics.active(), false);
  assert.equal(analytics.register(), false);
  assert.deepEqual((await analytics.flush()).skipped, 'disabled');
  const cleared = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.deepEqual(cleared.days, {});
  assert.equal(analytics.status().pendingDays, 0);

  setEnabled(true);
  analytics.onSettingChanged(true);
  assert.equal(analytics.track('feature', 'language_switch'), true);
});

test('接收端为空 临时标识或非法地址时不上报', async (t) => {
  assert.equal(normalizeEndpoint('http://example.com/v1/events'), '');
  assert.equal(normalizeEndpoint('https://user:pass@example.com/v1/events'), '');
  assert.equal(normalizeEndpoint('http://127.0.0.1:8787/v1/events'), 'http://127.0.0.1:8787/v1/events');
  assert.equal(normalizeEndpoint('https://usage.example.com/v1/events'), 'https://usage.example.com/v1/events');

  const empty = memoryAnalytics(t, { endpoint: '' });
  empty.analytics.track('feature', 'account_switch');
  assert.equal((await empty.analytics.flush()).skipped, 'no-endpoint');
  assert.equal(empty.sent.length, 0);

  const ephemeral = memoryAnalytics(t, { identity: () => ({ id: UUID_A, persistent: false }) });
  ephemeral.analytics.track('feature', 'account_switch');
  assert.equal((await ephemeral.analytics.flush()).skipped, 'no-persistent-id');
  assert.equal(ephemeral.sent.length, 0);
});

test('按北京时间切日 白名单与接收端和埋点保持一致', () => {
  assert.equal(usageDay(Date.parse('2026-12-27T15:59:59Z')), '2026-12-27');
  assert.equal(usageDay(Date.parse('2026-12-27T16:00:00Z')), '2026-12-28');
  assert.deepEqual([...PRODUCTS], ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl']);
  for (const feature of ['token_stats', 'usage_export', 'auto_renew', 'wallpaper_rotation', 'theme_save', 'session_restore', 'session_cleanup']) {
    assert.ok(FEATURES.includes(feature), '缺少功能 ' + feature);
  }
  const root = path.join(__dirname, '..', '..');
  const collector = require(path.join(root, 'collector', 'server.js'));
  assert.deepEqual([...collector.FEATURES], [...FEATURES]);
  assert.deepEqual([...collector.PRODUCTS], [...PRODUCTS]);
  assert.equal(collector.TABS, undefined);
  const inject = fs.readFileSync(path.join(root, 'scripts', 'inject.js'), 'utf8');
  const daemon = fs.readFileSync(path.join(root, 'scripts', 'daemon.js'), 'utf8');
  assert.ok(inject.includes("wbsUsageTrack('feature', 'token_stats')"), '打开用量统计要计 1 次');
  assert.ok(inject.includes("wbsUsageTrack('feature', 'session_search')"), '搜索按一次搜索计 1 次');
  assert.ok(!inject.includes("wbsUsageTrack('tab'"), '页签点击不再上报');
  assert.ok(inject.includes('统计匿名安装标识 产品 版本 系统 每日活跃 功能使用次数'));
  assert.ok(daemon.includes("'POST api/theme-save': 'theme_save'"));
  assert.ok(daemon.includes("'POST api/token-keepalive': 'auto_renew'"));
  assert.ok(daemon.includes("'POST api/sessions/restore': 'session_restore'"));
  assert.ok(!daemon.includes("'GET api/search': 'session_search'"), '搜索改由面板按搜索会话去重计数');
  assert.ok(!daemon.includes("'POST api/update-download': 'update_install'"), '更新只在应用成功时计一次');
});

test('匿名使用统计默认开启 未保存设置时返回 true 环境变量可强制关闭', (t) => {
  const dir = tempDir(t);
  const { telemetryEnabled, setTelemetryEnabled } = require('../sentry-report.js');
  assert.equal(telemetryEnabled({ WBSWITCH_DATA_DIR: dir }), true, '未保存设置时默认开启');
  assert.equal(telemetryEnabled({ WBSWITCH_DATA_DIR: dir, WORKDADDY_TELEMETRY: '0' }), false);
  assert.equal(telemetryEnabled({ WBSWITCH_DATA_DIR: dir, WORKDADDY_TELEMETRY: '1' }), true);
  setTelemetryEnabled(false, { WBSWITCH_DATA_DIR: dir });
  assert.equal(telemetryEnabled({ WBSWITCH_DATA_DIR: dir }), false, '用户关闭后按保存值停止上传');
});

test('最小发送间隔为 30 分钟并带抖动 flush 内统一把关', async (t) => {
  const { analytics, sent, setTime } = memoryAnalytics(t);
  analytics.track('feature', 'account_switch');
  assert.equal((await analytics.flush()).sent, true);
  assert.equal(sent.length, 1);
  analytics.track('feature', 'token_stats');
  setTime(T0 + 10 * MIN);
  const throttled = await analytics.flush();
  assert.equal(throttled.skipped, 'throttled');
  assert.equal(sent.length, 1, '三十分钟内不得再次上传');
  setTime(T0 + 30 * MIN + 1);
  assert.equal((await analytics.flush()).sent, true);
  assert.equal(sent.length, 2);
});

test('发送期间新增的使用不会被旧快照覆盖 下一轮只补发新增量', async (t) => {
  const dir = tempDir(t);
  const sent = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let current = T0;
  const analytics = createUsageAnalytics({
    dataDir: dir,
    profile: 'workbuddy-cn',
    version: '5.2.0.24',
    endpoint: 'https://usage.example.test/v1/events',
    enabled: () => true,
    now: () => current,
    random: () => 0.5,
    identity: () => ({ id: UUID_A, persistent: true }),
    platform: 'win32',
    arch: 'x64',
    send: async (endpoint, payload) => {
      sent.push(payload);
      if (sent.length === 1) await gate;
      return { ok: true, status: 204 };
    },
  });
  t.after(() => analytics.stop());
  analytics.track('feature', 'account_switch');
  const first = analytics.flush();
  await new Promise((resolve) => setImmediate(resolve));
  analytics.track('feature', 'token_stats');
  release();
  assert.equal((await first).sent, true);
  const today = usageDay(T0);
  current += 31 * MIN;
  assert.equal((await analytics.flush()).sent, true);
  assert.deepEqual(sent[1].days[today], { features: { token_stats: 1 } }, '第二轮只发发送期间新增的字段');
});

test('永久拒绝暂停重试 出现新变化后把未确认计数一起补发', async (t) => {
  let calls = 0;
  const { analytics, sent, setTime } = memoryAnalytics(t, {
    send: async (endpoint, payload) => {
      calls += 1;
      sent.push({ endpoint, payload });
      return calls === 1 ? { ok: false, status: 400 } : { ok: true, status: 204 };
    },
  });
  analytics.track('feature', 'account_switch');
  const first = await analytics.flush();
  assert.equal(first.permanent, true);
  assert.equal(first.sent, false);
  assert.equal((await analytics.flush()).skipped, 'unchanged', '永久拒绝后不得自动重试');
  assert.equal(calls, 1);
  setTime(T0 + 31 * MIN);
  analytics.track('feature', 'token_stats');
  assert.equal((await analytics.flush()).sent, true);
  assert.equal(calls, 2);
  const today = usageDay(T0);
  assert.deepEqual(sent[1].payload.days[today], { active: 1, features: { account_switch: 1, token_stats: 1 } });
});

test('限流响应按 Retry-After 退避 退避期内不重发', async (t) => {
  let calls = 0;
  const { analytics, setTime } = memoryAnalytics(t, {
    send: async () => {
      calls += 1;
      return calls === 1 ? { ok: false, status: 429, retryAfterMs: 30 * MIN } : { ok: true, status: 204 };
    },
  });
  analytics.track('feature', 'account_switch');
  assert.equal((await analytics.flush()).sent, false);
  setTime(T0 + 20 * MIN);
  assert.equal((await analytics.flush()).skipped, 'throttled');
  assert.equal(calls, 1);
  setTime(T0 + 40 * MIN);
  assert.equal((await analytics.flush()).sent, true);
  assert.equal(calls, 2);
});

test('首次安装弹出统计告知 更新版本不再重复提示', async (t) => {
  const dir = tempDir(t);
  const idFile = path.join(dir, 'stable', 'usage-client-id');
  const identity = () => readOrCreateClientId({ idFile });
  const fresh = createUsageAnalytics({ dataDir: path.join(dir, 'fresh'), identity });
  assert.equal(fresh.firstInstall(), true, '全新安装创建安装标识');
  assert.equal(createUsageAnalytics({ dataDir: path.join(dir, 'fresh'), identity }).firstInstall(), false, '重启或升级沿用原标识');
  fresh.stop();
  const [daemon, inject] = ['daemon.js', 'inject.js'].map((f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8'));
  assert.match(daemon, /noticePending: FIRST_INSTALL_NOTICE && !readTelemetryNoticeAcknowledged\(\)/);
  assert.ok(!daemon.includes('noticeVersion') && !inject.includes('noticeVersion'), '不再按版本号重复提示');
  const dStart = daemon.indexOf("const TELEMETRY_NOTICE_FILE = path.join(DATA_DIR, 'telemetry-notice.json');");
  const ds = { fs, path, DATA_DIR: dir, DAEMON_VERSION: '5.2.0.24', Date, JSON, usageAnalytics: { firstInstall: () => true } };
  vm.runInNewContext(daemon.slice(dStart, daemon.indexOf('// 成功的功能接口', dStart)) + '\nthis.notice = { FIRST_INSTALL_NOTICE, readTelemetryNoticeAcknowledged, writeTelemetryNoticeAcknowledged };', ds);
  assert.equal(ds.notice.FIRST_INSTALL_NOTICE && !ds.notice.readTelemetryNoticeAcknowledged(), true, '未确认前需要提示');
  assert.equal(ds.notice.writeTelemetryNoticeAcknowledged(), true); assert.equal(ds.notice.readTelemetryNoticeAcknowledged(), true, '确认后不再提示');
  fs.writeFileSync(path.join(dir, 'telemetry-notice.json'), JSON.stringify({ version: '5.2.0.23' }));
  assert.equal(ds.notice.readTelemetryNoticeAcknowledged(), true, '兼容旧版确认标记');
  const iStart = inject.indexOf('function showTelemetryNoticeOnce()');
  const calls = [], confirms = [], tick = () => new Promise((r) => setTimeout(r, 0));
  let settings = null;
  const is = {
    api(p) { calls.push(p); return Promise.resolve(p === '/api/telemetry-settings' ? settings : { ok: true }); },
    wbsConfirm(o) { confirms.push(o); },
  };
  vm.runInNewContext(inject.slice(iStart, inject.indexOf('// 设置中心匿名使用统计开关', iStart)) + '\nthis.show = showTelemetryNoticeOnce;', is);
  settings = { noticePending: false, enabled: true }; is.show(); await tick();
  assert.equal(confirms.length, 0, '老用户升级不弹');
  settings = { noticePending: true, enabled: true }; is.show(); await tick();
  assert.equal(confirms.length, 1, '首次安装弹一次');
  assert.equal(confirms[0].title, '匿名使用统计');
  await confirms[0].onConfirm();
  assert.equal(calls.filter((p) => p === '/api/telemetry-notice').length, 1);
});
