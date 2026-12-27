'use strict';
// 匿名使用统计客户端：安装标识跨重装保持、按天累计计数、幂等上报、关闭清空队列与白名单校验。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  usageDay,
  normalizeEndpoint,
  usageClientIdPath,
  readOrCreateClientId,
  createUsageAnalytics,
  PRODUCTS,
  TABS,
  FEATURES,
} = require('../usage-analytics.js');

const UUID_A = '11111111-2222-4333-8444-555555555555';
const UUID_B = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdd-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function memoryAnalytics(t, overrides = {}) {
  const dir = overrides.dataDir || tempDir(t);
  const sent = [];
  let enabled = overrides.enabled !== false;
  let time = overrides.time || Date.parse('2026-12-27T02:00:00Z');
  const analytics = createUsageAnalytics({
    dataDir: dir,
    profile: overrides.profile || 'workbuddy-cn',
    version: '5.2.0.21',
    endpoint: overrides.endpoint !== undefined ? overrides.endpoint : 'https://usage.example.test/v1/events',
    enabled: () => enabled,
    now: () => time,
    identity: overrides.identity || (() => ({ id: UUID_A, persistent: true })),
    mode: overrides.mode,
    platform: 'win32',
    arch: 'x64',
    osRelease: '10.0.26100',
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

test('页签与功能按天累计 上报后当天保留累计值 历史日期在成功后清理', async (t) => {
  const { analytics, sent, setTime, dir } = memoryAnalytics(t);
  assert.equal(analytics.track('tab', 'account'), true);
  assert.equal(analytics.track('tab', 'account'), true);
  assert.equal(analytics.track('tab', 'not-a-tab'), false);
  assert.equal(analytics.track('feature', 'account_switch'), true);
  assert.equal(analytics.track('feature', 'unknown_feature'), false);
  assert.equal(analytics.active({ locale: 'en', theme: 'Nebula' }), true);

  const first = await analytics.flush();
  assert.equal(first.sent, true);
  assert.equal(sent.length, 1);
  const payload = sent[0].payload;
  assert.equal(payload.v, 1);
  assert.equal(payload.id, UUID_A);
  assert.equal(payload.product, 'workbuddy-cn');
  assert.equal(payload.version, '5.2.0.21');
  assert.equal(payload.mode, 'host');
  assert.equal(payload.locale, 'en');
  assert.equal(payload.theme, 'nebula');
  const today = usageDay(Date.parse('2026-12-27T02:00:00Z'));
  assert.equal(payload.days[today].tabs.account, 2);
  assert.equal(payload.days[today].features.account_switch, 1);
  assert.equal(payload.days[today].meta.locale, 'en');

  // 同一天继续点击：当天累计值重新发送，服务端取最大值即可幂等更新（需过最小发送间隔）。
  setTime(Date.parse('2026-12-27T02:11:00Z'));
  analytics.track('tab', 'account');
  await analytics.flush();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].payload.days[today].tabs.account, 3);

  // 跨天后上报：昨天与今天一起发送，成功后本地只保留今天。
  setTime(Date.parse('2026-12-28T02:00:00Z'));
  analytics.track('tab', 'sessions');
  await analytics.flush();
  assert.equal(sent.length, 3);
  const last = sent[2].payload;
  assert.equal(last.days[today].tabs.account, 3);
  assert.equal(last.days['2026-12-28'].tabs.sessions, 1);
  const remaining = JSON.parse(fs.readFileSync(path.join(dir, 'usage-analytics.json'), 'utf8'));
  assert.deepEqual(Object.keys(remaining.days), ['2026-12-28']);
});

test('上报失败保留队列 关闭开关后立即停止并清空待发数据', async (t) => {
  const { analytics, dir, setEnabled } = memoryAnalytics(t, {
    send: async () => ({ ok: false, status: 0 }),
  });
  analytics.track('tab', 'sessions');
  analytics.active({ locale: 'zh' });
  const failed = await analytics.flush();
  assert.equal(failed.sent, false);
  const stateFile = path.join(dir, 'usage-analytics.json');
  const afterFailure = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(Object.keys(afterFailure.days).length, 1);
  assert.equal(analytics.status().pendingDays, 1);

  setEnabled(false);
  analytics.onSettingChanged(false);
  assert.equal(analytics.track('tab', 'account'), false);
  assert.equal(analytics.active({ locale: 'zh' }), false);
  assert.deepEqual((await analytics.flush()).skipped, 'disabled');
  const cleared = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.deepEqual(cleared.days, {});
  assert.equal(analytics.status().pendingDays, 0);

  setEnabled(true);
  analytics.onSettingChanged(true);
  assert.equal(analytics.track('tab', 'about'), true);
});

test('接收端为空 临时标识或非法地址时不上报', async (t) => {
  assert.equal(normalizeEndpoint('http://example.com/v1/events'), '');
  assert.equal(normalizeEndpoint('https://user:pass@example.com/v1/events'), '');
  assert.equal(normalizeEndpoint('http://127.0.0.1:8787/v1/events'), 'http://127.0.0.1:8787/v1/events');
  assert.equal(normalizeEndpoint('https://usage.example.com/v1/events'), 'https://usage.example.com/v1/events');

  const empty = memoryAnalytics(t, { endpoint: '' });
  empty.analytics.track('tab', 'account');
  assert.equal((await empty.analytics.flush()).skipped, 'no-endpoint');
  assert.equal(empty.sent.length, 0);

  const ephemeral = memoryAnalytics(t, { identity: () => ({ id: UUID_A, persistent: false }) });
  ephemeral.analytics.track('tab', 'account');
  assert.equal((await ephemeral.analytics.flush()).skipped, 'no-persistent-id');
  assert.equal(ephemeral.sent.length, 0);
});

test('按北京时间切日 白名单与接收端保持一致', () => {
  assert.equal(usageDay(Date.parse('2026-12-27T15:59:59Z')), '2026-12-27');
  assert.equal(usageDay(Date.parse('2026-12-27T16:00:00Z')), '2026-12-28');
  assert.deepEqual([...PRODUCTS], ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl']);
  assert.deepEqual([...TABS], ['account', 'theme', 'sessions', 'automations', 'pc', 'about']);
  assert.ok(FEATURES.includes('account_switch') && FEATURES.includes('language_switch'));
  const root = path.join(__dirname, '..', '..');
  const collector = require(path.join(root, 'collector', 'server.js'));
  assert.deepEqual([...collector.TABS], [...TABS]);
  assert.deepEqual([...collector.FEATURES], [...FEATURES]);
  assert.deepEqual([...collector.PRODUCTS], [...PRODUCTS]);
  const inject = fs.readFileSync(path.join(root, 'scripts', 'inject.js'), 'utf8');
  const daemon = fs.readFileSync(path.join(root, 'scripts', 'daemon.js'), 'utf8');
  assert.ok(inject.includes("api('/api/usage/track'") && inject.includes("api('/api/usage/active'"));
  assert.ok(inject.includes("wbsUsageTrack('tab', name)") && inject.includes('wbs-usage-analytics'));
  assert.ok(daemon.includes("p === '/api/usage/track'") && daemon.includes("p === '/api/usage/active'"));
  assert.ok(daemon.includes("'POST api/switch': 'account_switch'"));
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

test('没有新变化时重复上报直接跳过 避免空闲客户端产生流量', async (t) => {
  const { analytics, sent, setTime } = memoryAnalytics(t);
  analytics.track('tab', 'account');
  assert.equal((await analytics.flush()).sent, true);
  assert.equal(sent.length, 1);
  assert.equal((await analytics.flush()).skipped, 'unchanged');
  assert.equal(sent.length, 1, '无变化不得重复发送');

  setTime(Date.parse('2026-12-27T02:11:00Z'));
  analytics.active({ locale: 'zh' });
  assert.equal((await analytics.flush()).sent, true);
  const count = sent.length;
  analytics.active({ locale: 'zh' });
  assert.equal((await analytics.flush()).skipped, 'unchanged', '同一天同一元信息不重复上报活跃');
  assert.equal(sent.length, count);
});

test('最小发送间隔在 flush 内生效 启动与周期任务都不能绕过', async (t) => {
  const { analytics, sent, setTime } = memoryAnalytics(t);
  analytics.track('tab', 'account');
  assert.equal((await analytics.flush()).sent, true);
  assert.equal(sent.length, 1);
  analytics.track('tab', 'sessions');
  const throttled = await analytics.flush();
  assert.equal(throttled.skipped, 'throttled');
  assert.equal(sent.length, 1, '十分钟内不得再次上传');
  setTime(Date.parse('2026-12-27T02:11:00Z'));
  assert.equal((await analytics.flush()).sent, true);
  assert.equal(sent.length, 2);
});

test('发送期间的新点击不会被旧快照覆盖', async (t) => {
  const dir = tempDir(t);
  const sent = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let current = Date.parse('2026-12-27T02:00:00Z');
  const analytics = createUsageAnalytics({
    dataDir: dir,
    profile: 'workbuddy-cn',
    version: '5.2.0.22',
    endpoint: 'https://usage.example.test/v1/events',
    enabled: () => true,
    now: () => current,
    identity: () => ({ id: UUID_A, persistent: true }),
    platform: 'win32',
    arch: 'x64',
    osRelease: '10.0.26100',
    send: async (endpoint, payload) => {
      sent.push(payload);
      if (sent.length === 1) await gate;
      return { ok: true, status: 204 };
    },
  });
  t.after(() => analytics.stop());
  analytics.track('tab', 'account');
  const first = analytics.flush();
  await new Promise((resolve) => setImmediate(resolve));
  analytics.track('tab', 'sessions');
  release();
  assert.equal((await first).sent, true);
  const stateFile = path.join(dir, 'usage-analytics.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.days['2026-12-27'].tabs.sessions, 1, '发送期间的点击必须保留');
  assert.equal(state.dirty, true, '有新变化时保持待发状态');
  current += 11 * 60 * 1000;
  assert.equal((await analytics.flush()).sent, true);
  assert.equal(sent[1].days['2026-12-27'].tabs.sessions, 1);
});

test('永久拒绝暂停重试 出现新变化后再上传', async (t) => {
  let calls = 0;
  const { analytics, setTime } = memoryAnalytics(t, {
    send: async () => {
      calls += 1;
      return calls === 1 ? { ok: false, status: 400 } : { ok: true, status: 204 };
    },
  });
  analytics.track('tab', 'account');
  const first = await analytics.flush();
  assert.equal(first.permanent, true);
  assert.equal(first.sent, false);
  assert.equal((await analytics.flush()).skipped, 'unchanged', '永久拒绝后不得自动重试');
  assert.equal(calls, 1);
  setTime(Date.parse('2026-12-27T02:11:00Z'));
  analytics.track('tab', 'sessions');
  assert.equal((await analytics.flush()).sent, true);
  assert.equal(calls, 2);
});

test('限流响应按 Retry-After 退避 退避期内不重发', async (t) => {
  let calls = 0;
  const { analytics, setTime } = memoryAnalytics(t, {
    send: async () => {
      calls += 1;
      return calls === 1 ? { ok: false, status: 429, retryAfterMs: 30 * 60 * 1000 } : { ok: true, status: 204 };
    },
  });
  analytics.track('tab', 'account');
  assert.equal((await analytics.flush()).sent, false);
  setTime(Date.parse('2026-12-27T02:20:00Z'));
  assert.equal((await analytics.flush()).skipped, 'throttled');
  assert.equal(calls, 1);
  setTime(Date.parse('2026-12-27T02:40:00Z'));
  assert.equal((await analytics.flush()).sent, true);
  assert.equal(calls, 2);
});

test('新版本首启弹出统计告知 写明用途并只确认当前版本', () => {
  const daemon = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8');
  const inject = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8');
  // 告知状态按版本存在数据目录，旧版本残留的确认不会把新版本标成已读
  assert.match(daemon, /const TELEMETRY_NOTICE_FILE = path\.join\(DATA_DIR, 'telemetry-notice\.json'\);/);
  assert.match(daemon, /noticeVersion: readTelemetryNoticeVersion\(\)/);
  assert.match(daemon, /if \(req\.method === 'POST' && p === '\/api\/telemetry-notice'\)/);
  assert.match(daemon, /if \(version !== DAEMON_VERSION\)/);
  // 面板首次启动检查版本并复用自绘确认，开启时写明默认开启、用途与关闭入口
  assert.match(inject, /function showTelemetryNoticeOnce\(\)/);
  assert.match(inject, /String\(data\.noticeVersion \|\| ''\) === String\(data\.appVersion\)/);
  const noticeStart = inject.indexOf('function showTelemetryNoticeOnce()');
  const noticeEnd = inject.indexOf('// 关于页匿名使用统计开关', noticeStart);
  assert.ok(noticeStart > 0 && noticeEnd > noticeStart, '未找到首启统计告知函数');
  const notice = inject.slice(noticeStart, noticeEnd);
  assert.match(notice, /var enabled = data\.enabled !== false;/);
  assert.match(notice, /\['已默认开启统计', '仅用于后续功能优化优先级与开发优先级', '可在关于页随时关闭'\]/);
  assert.match(notice, /\['匿名使用统计当前已关闭', '可在关于页随时开启'\]/);
  assert.ok(!notice.includes('不包含账号'), '首启告知不再铺陈不收集范围');
  assert.ok(!notice.includes('关闭后立即停止上传'), '首启告知不再铺陈关闭说明');
  assert.match(inject, /okText: '确定'/);
  assert.match(inject, /hideCancel: true/);
  assert.match(inject, /dismissible: false/);
  assert.match(inject, /api\('\/api\/telemetry-notice', \{/);
});
