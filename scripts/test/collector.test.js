'use strict';
// 匿名使用统计接收端：幂等写入、按产品独立去重、功能排行、留存口径、旧客户端兼容与管理员鉴权。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createCollector } = require('../../collector/server.js');

const UUID_A = '11111111-2222-4333-8444-555555555555';
const UUID_B = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const UUID_C = 'cccccccc-dddd-4eee-8fff-000000000000';
const TOKEN = 'collector-test-token';
// 看板页面不入库 本地存在时才校验 /admin 与标签覆盖
const DASHBOARD_PATH = path.join(__dirname, '..', '..', 'collector', 'dashboard.html');
const hasDashboard = fs.existsSync(DASHBOARD_PATH);

async function startCollector(t, options = {}) {
  const clock = { now: options.now || Date.parse('2026-12-27T02:00:00Z') };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdd-collector-'));
  const collector = createCollector({
    dataDir,
    adminToken: TOKEN,
    rateLimit: false,
    // 默认关闭本机免令牌 让鉴权用例保持严格；免令牌行为由专门用例覆盖。
    localOpen: false,
    ...options,
    now: () => clock.now,
  });
  await new Promise((resolve) => collector.server.listen(0, '127.0.0.1', resolve));
  const port = collector.server.address().port;
  t.after(() => {
    collector.close();
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch (_) {}
  });
  return { collector, clock, base: `http://127.0.0.1:${port}` };
}

function request(base, pathname, options = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(base + pathname);
    const body = options.body === undefined ? null : Buffer.from(typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
    const headers = {};
    if (body) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = body.length;
    }
    Object.assign(headers, options.headers || {});
    const req = http.request({
      hostname: url.hostname, port: url.port, path: url.pathname + url.search, method: options.method || 'GET', headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function payload(id, product, days, extra = {}) {
  return {
    v: 1, id, product, version: '5.2.0.23', platform: 'win32', arch: 'x64', days, ...extra,
  };
}

async function ingest(base, body) {
  const response = await request(base, '/v1/events', { method: 'POST', body });
  assert.equal(response.status, 204);
  assert.equal(response.headers['x-workdaddy-usage'], '1');
}

async function stats(base, query = '') {
  const response = await request(base, '/api/stats' + query, { headers: { Authorization: 'Bearer ' + TOKEN } });
  assert.equal(response.status, 200);
  return response.json;
}

test('同一安装重复上报与重装只计一个用户 计数取最大值不叠加', async (t) => {
  const { base, clock } = await startCollector(t);
  const first = payload(UUID_A, 'workbuddy-cn', {
    '2026-12-26': { active: 1, features: { account_switch: 1 } },
    '2026-12-27': { active: 1 },
  });
  await ingest(base, first);
  await ingest(base, first); // 网络重试重复提交
  await ingest(base, payload(UUID_A, 'workbuddy-cn', {
    '2026-12-26': { features: { account_switch: 1 } },
    '2026-12-27': { active: 1, features: { token_stats: 2 } },
  }));
  let data = await stats(base, '?days=7&product=all');
  assert.equal(data.totals.users, 1);
  assert.equal(data.totals.activeToday, 1);
  assert.equal(data.totals.wau, 1);
  assert.equal(data.totals.new7, 1);
  assert.equal(data.tabs, undefined, '页签点击不再返回');
  assert.equal(data.features.find((item) => item.name === 'account_switch').clicks, 1);
  assert.equal(data.features.find((item) => item.name === 'token_stats').clicks, 2);
  assert.equal(data.features.find((item) => item.name === 'token_stats').users, 1);
  assert.equal(data.daily.find((item) => item.day === '2026-12-26').newUsers, 1);
  assert.equal(data.daily.find((item) => item.day === '2026-12-27').total, 1);

  // 卸载重装：新版本、新数据目录，但沿用同一安装标识，用户数保持 1。
  clock.now = Date.parse('2026-12-28T02:00:00Z');
  await ingest(base, payload(UUID_A, 'workbuddy-cn', { '2026-12-28': { active: 1 } }, { version: '5.2.0.24' }));
  data = await stats(base, '?days=30');
  assert.equal(data.totals.users, 1);
  assert.equal(data.meta.versions[0].name, '5.2.0.24');
  assert.deepEqual(Object.keys(data.meta).sort(), ['platforms', 'versions'], '不再返回语言主题运行模式分布');
  assert.equal(data.daily.find((item) => item.day === '2026-12-28').total, 1);
  assert.equal(data.products[0].users, 1);
});

test('旧客户端继续发页签与偏好字段 服务端接受但忽略', async (t) => {
  const { base } = await startCollector(t);
  const legacy = {
    v: 1, id: UUID_A, product: 'workbuddy-cn', version: '5.2.0.23', platform: 'win32', arch: 'x64',
    osRelease: '10.0.26100', mode: 'standalone', locale: 'en', theme: 'nebula',
    days: {
      '2026-12-27': {
        active: 1, tabs: { account: 4, sessions: 2 }, features: { token_stats: 1 },
        meta: { locale: 'en', theme: 'nebula' },
      },
    },
  };
  await ingest(base, legacy);
  const data = await stats(base, '?days=7');
  assert.equal(data.totals.users, 1);
  assert.equal(data.tabs, undefined);
  assert.equal(data.features.find((item) => item.name === 'token_stats').clicks, 1);
  assert.equal(data.features.some((item) => item.name === 'account'), false);
});

test('四个产品各自独立统计 同一安装标识跨产品按产品分别计数', async (t) => {
  const { base } = await startCollector(t);
  await ingest(base, payload(UUID_A, 'workbuddy-cn', { '2026-12-27': { active: 1, features: { token_stats: 2 } } }));
  await ingest(base, payload(UUID_A, 'workbuddy-ai', { '2026-12-27': { active: 1, features: { session_search: 1 } } }));
  await ingest(base, payload(UUID_B, 'workbuddy-ai', { '2026-12-27': { active: 1, features: { session_search: 3 } } }));
  await ingest(base, payload(UUID_C, 'codebuddy-cn', { '2026-12-27': { active: 1, features: { session_copy: 2 } } }));

  const all = await stats(base, '?days=7&product=all');
  assert.equal(all.totals.users, 3);
  const byProduct = Object.fromEntries(all.products.map((row) => [row.product, row]));
  assert.equal(byProduct['workbuddy-cn'].users, 1);
  assert.equal(byProduct['workbuddy-ai'].users, 2);
  assert.equal(byProduct['codebuddy-cn'].users, 1);
  assert.equal(byProduct['codebuddy-intl'].users, 0);
  assert.equal(all.features.find((item) => item.name === 'session_search').clicks, 4);
  assert.equal(all.features.find((item) => item.name === 'session_search').users, 2);

  const ai = await stats(base, '?days=7&product=workbuddy-ai');
  assert.equal(ai.totals.users, 2);
  assert.deepEqual(ai.products.map((row) => row.product), ['workbuddy-ai']);
  assert.equal(ai.features.find((item) => item.name === 'session_search').clicks, 4);
  assert.equal(ai.features.some((item) => item.name === 'token_stats'), false);
  assert.equal(ai.daily[ai.daily.length - 1].total, 2);
});

test('未知功能名被丢弃 非法载荷返回 400', async (t) => {
  const { base } = await startCollector(t);
  await ingest(base, payload(UUID_A, 'workbuddy-cn', {
    '2026-12-27': {
      active: 1,
      tabs: { account: 1, hacked: 99, 'account;drop': 2 },
      features: { language_switch: 1, evil_feature: 5 },
    },
  }));
  const data = await stats(base, '?days=7');
  assert.deepEqual(data.features.map((item) => item.name), ['language_switch']);
  assert.equal(data.tabs, undefined);

  const badCases = [
    { ...payload('not-a-uuid', 'workbuddy-cn', { '2026-12-27': { active: 1 } }) },
    { ...payload(UUID_A, 'unknown-product', { '2026-12-27': { active: 1 } }) },
    { ...payload(UUID_A, 'workbuddy-cn', {}) },
    { ...payload(UUID_A, 'workbuddy-cn', { '2020-01-01': { active: 1 } }) },
    { ...payload(UUID_A, 'workbuddy-cn', { '2026-12-27': { active: 1 } }), v: 2 },
  ];
  for (const body of badCases) {
    const response = await request(base, '/v1/events', { method: 'POST', body });
    assert.equal(response.status, 400);
    assert.equal(response.json.ok, false);
  }
  const invalidJson = await request(base, '/v1/events', { method: 'POST', body: '{bad' });
  assert.equal(invalidJson.status, 400);
  assert.equal((await stats(base, '?days=7')).totals.users, 1);
});

test('次日与 7 日留存按首次上报日期计算', async (t) => {
  const { base } = await startCollector(t);
  // X 12-25 首次 12-26 回访；Y 12-25 首次后未回访；Z 12-20 首次 12-27 回访。
  // D1 统计所有次日已经发生的用户：X 回访 Y 未回访 Z 次日未回访 共 3 人；D7 只有 Z 满足条件且回访。
  await ingest(base, payload(UUID_A, 'workbuddy-cn', {
    '2026-12-25': { active: 1 }, '2026-12-26': { active: 1 },
  }));
  await ingest(base, payload(UUID_B, 'workbuddy-cn', { '2026-12-25': { active: 1 } }));
  await ingest(base, payload(UUID_C, 'workbuddy-cn', { '2026-12-20': { active: 1 }, '2026-12-27': { active: 1 } }));
  const data = await stats(base, '?days=30');
  assert.equal(data.totals.d1.total, 3);
  assert.equal(data.totals.d1.retained, 1);
  assert.equal(data.totals.d1.rate, 1 / 3);
  assert.equal(data.totals.d7.total, 1);
  assert.equal(data.totals.d7.retained, 1);
  assert.equal(data.totals.d7.rate, 1);
});

test('管理接口校验令牌 看板页面与健康检查可访问', async (t) => {
  const { base } = await startCollector(t);
  assert.equal((await request(base, '/api/stats')).status, 401);
  assert.equal((await request(base, '/api/stats?token=wrong')).status, 401);
  assert.equal((await request(base, '/api/stats?token=' + TOKEN)).status, 200);
  const badProduct = await request(base, '/api/stats?product=unknown', { headers: { Authorization: 'Bearer ' + TOKEN } });
  assert.equal(badProduct.status, 400);
  const health = await request(base, '/healthz');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  const admin = await request(base, '/admin');
  if (hasDashboard) {
    assert.equal(admin.status, 200);
    assert.match(admin.headers['content-type'], /text\/html/);
    assert.ok(admin.text.includes('WorkDaddy 使用统计'));
  } else {
    assert.equal(admin.status, 500);
    assert.equal(admin.json.ok, false);
  }
  assert.equal((await request(base, '/v1/events', { method: 'POST', body: '{}' })).status, 400);
  assert.equal((await request(base, '/not-found')).status, 404);
});

test('本机直连打开看板免令牌 经反向代理仍需令牌', async (t) => {
  const { base } = await startCollector(t, { localOpen: true });
  const local = await request(base, '/api/stats');
  assert.equal(local.status, 200);
  assert.equal(local.json.ok, true);
  const proxied = await request(base, '/api/stats', { headers: { 'x-forwarded-for': '203.0.113.9' } });
  assert.equal(proxied.status, 401);
  const realIp = await request(base, '/api/stats', { headers: { 'x-real-ip': '203.0.113.9' } });
  assert.equal(realIp.status, 401);
  const proxiedWithToken = await request(base, '/api/stats', {
    headers: { 'x-forwarded-for': '203.0.113.9', Authorization: 'Bearer ' + TOKEN },
  });
  assert.equal(proxiedWithToken.status, 200);
});

test('直接运行服务端 ADMIN_OPEN=1 能正常启动并打印免令牌提示', async (t) => {
  const { spawn } = require('node:child_process');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdd-collector-main-'));
  const child = spawn(process.execPath, [path.join(__dirname, '..', '..', 'collector', 'server.js')], {
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', ADMIN_TOKEN: TOKEN, ADMIN_OPEN: '1', COLLECTOR_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    try { child.kill(); } catch (_) {}
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch (_) {}
  });
  let output = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('服务端启动超时: ' + output)), 10000);
    const onData = (chunk) => {
      output += chunk.toString('utf8');
      if (output.includes('ADMIN_OPEN=1')) { clearTimeout(timer); resolve(); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error('服务端提前退出 code=' + code + ' ' + output)); });
  });
  assert.ok(output.includes('dashboard: http://127.0.0.1:0/admin'));
  assert.equal(child.exitCode, null);
});

test('ADMIN_OPEN=1 时经反向代理也免令牌', async (t) => {
  const { base } = await startCollector(t, { localOpen: true, adminOpen: true });
  const response = await request(base, '/api/stats', { headers: { 'x-forwarded-for': '203.0.113.9' } });
  assert.equal(response.status, 200);
  assert.equal(response.json.ok, true);
});

test('接收端限制请求频率 防止恶意刷量', async (t) => {
  const { base } = await startCollector(t, { rateLimit: true });
  const body = payload(UUID_A, 'workbuddy-cn', { '2026-12-27': { active: 1 } });
  let lastStatus = 0;
  for (let i = 0; i < 121; i += 1) {
    const response = await request(base, '/v1/events', { method: 'POST', body });
    lastStatus = response.status;
    if (i === 0) assert.equal(response.status, 204);
  }
  assert.equal(lastStatus, 429);
});

test('反向代理后按真实客户端 IP 限流 不同用户互不影响', async (t) => {
  const { base } = await startCollector(t, { rateLimit: true });
  const body = payload(UUID_A, 'workbuddy-cn', { '2026-12-27': { active: 1 } });
  const accepted = await Promise.all(Array.from({ length: 120 }, () =>
    request(base, '/v1/events', { method: 'POST', body, headers: { 'x-forwarded-for': '203.0.113.10' } })));
  assert.ok(accepted.every((item) => item.status === 204), '同一用户前 120 次请求全部放行');
  const limited = await request(base, '/v1/events', { method: 'POST', body, headers: { 'x-forwarded-for': '203.0.113.10' } });
  assert.equal(limited.status, 429, '同一用户超过阈值才限流');
  assert.equal(limited.headers['retry-after'], '60', '限流响应给出重试等待秒数');
  const other = await request(base, '/v1/events', { method: 'POST', body, headers: { 'x-forwarded-for': '203.0.113.11' } });
  assert.equal(other.status, 204, '其他用户不受影响');
});

test('并发上报合并事务写入 不丢数据也不阻塞', async (t) => {
  const { base } = await startCollector(t);
  const total = 200;
  // macOS 默认监听队列上限 128，200 并发连接会被内核重置：分批 50 并发保持语义
  const responses = [];
  for (let offset = 0; offset < total; offset += 50) {
    responses.push(...await Promise.all(Array.from({ length: Math.min(50, total - offset) }, (_, position) => {
      const id = '00000000-0000-4000-8000-' + String(offset + position).padStart(12, '0');
      return request(base, '/v1/events', {
        method: 'POST',
        body: payload(id, 'workbuddy-cn', { '2026-12-27': { active: 1, features: { token_stats: 1 } } }),
      });
    })));
  }
  assert.ok(responses.every((item) => item.status === 204 && item.headers['x-workdaddy-usage'] === '1'));
  const data = await stats(base, '?days=7');
  assert.equal(data.totals.users, total);
  assert.equal(data.totals.activeToday, total);
  assert.equal(data.features.find((item) => item.name === 'token_stats').clicks, total);
});

test('声明超长请求体直接拒绝 不读取正文', async (t) => {
  const { base } = await startCollector(t);
  const body = 'x'.repeat(1024);
  const response = await request(base, '/v1/events', {
    method: 'POST',
    body,
    headers: { 'content-length': String(64 * 1024 + 1) },
  });
  assert.equal(response.status, 413);
});

test('看板标签覆盖全部功能 不再展示页签点击 子路径末尾斜杠已处理', { skip: hasDashboard ? false : '看板页面未入库' }, () => {
  const html = fs.readFileSync(DASHBOARD_PATH, 'utf8');
  const collector = require('../../collector/server.js');
  const featureBlock = /var FEATURE_NAMES = \{([\s\S]*?)\};/.exec(html);
  assert.ok(featureBlock, '看板必须定义功能标签');
  for (const feature of collector.FEATURES) assert.ok(featureBlock[1].includes(feature + ':'), '缺少功能标签 ' + feature);
  assert.equal(/var TAB_NAMES/.test(html), false, '页签标签已移除');
  assert.equal(html.includes('页签点击'), false, '看板不再展示页签点击');
  assert.ok(html.includes("replace(/\\/+$/, '')"), '子路径部署必须去掉末尾斜杠再拼接接口');
});
