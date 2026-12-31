'use strict';

// 免费额度限流：账号级独立记录与模型维度记录共存、官方耗尽触发与自愈、面板限流弹窗标签。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const {
  createCreditUsageStore,
  FREE_QUOTA_LIMIT_MODEL_ID,
  FREE_QUOTA_LIMIT_NAME,
  RATE_LIMIT_SCOPE_FREE,
  RATE_LIMIT_SCOPE_MODEL,
} = require('../credit-usage-store.js');
const bridge = require('../codebuddy-cli-bridge.js');

const root = path.join(__dirname, '..');
const readSource = (name) => fs.readFileSync(path.join(root, name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const daemonSource = readSource('daemon.js');
const injectSource = readSource('inject.js');

function tempDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-free-limit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dbPath: path.join(dir, 'usage.db') };
}

async function makeStore(t) {
  const { dbPath } = tempDb(t);
  const store = createCreditUsageStore({ dbPath, profileId: 'workbuddy-cn' });
  await store.initialize();
  return store;
}

test('免费额度独立记录与模型记录共存，清除与自愈互不串用', async (t) => {
  const store = await makeStore(t);
  const now = 10000;
  await store.saveModelRateLimit({ uid: 'u1', modelId: 'hy4flash-free', modelName: 'Hy4 flash', resetAt: now + 60000, observedAt: now, source: 'renderer-error', reasonCode: 6004 });
  await store.saveModelRateLimit({
    uid: 'u1', scope: RATE_LIMIT_SCOPE_FREE, modelId: FREE_QUOTA_LIMIT_MODEL_ID,
    modelName: FREE_QUOTA_LIMIT_NAME, resetAt: now + 120000, observedAt: now,
    source: 'official-quota', reasonCode: 6004,
  });
  // 同一账号的模型成功用量只解除模型记录，不能把账号级免费额度记录误自愈。
  await store.saveCreditRecords('u1', [{ requestId: 'r1', requestTime: now + 1000, usageDate: '2026-01-01', credit: 1, model: 'hy4flash-free' }]);
  const list = await store.listModelRateLimits(['u1'], now + 2000);
  assert.equal(list.u1.length, 1, '模型维度记录被成功用量自愈');
  assert.equal(list.u1[0].scope, RATE_LIMIT_SCOPE_FREE);
  assert.equal(list.u1[0].modelId, FREE_QUOTA_LIMIT_MODEL_ID);
  assert.equal(list.u1[0].modelName, FREE_QUOTA_LIMIT_NAME);
  assert.equal(list.u1[0].resetAt, now + 120000);

  await store.saveModelRateLimit({ uid: 'u1', modelId: 'glm-4.7', resetAt: now + 90000, observedAt: now, reasonCode: 6000 });
  assert.equal(await store.clearModelRateLimit({ uid: 'u1', scope: RATE_LIMIT_SCOPE_FREE, clearedAt: now + 3000 }), 1);
  const left = await store.listModelRateLimits(['u1'], now + 3000);
  assert.deepEqual(left.u1.map((r) => r.modelId), ['glm-4.7'], '清除免费额度记录不影响模型记录');
  assert.equal(left.u1[0].scope, RATE_LIMIT_SCOPE_MODEL);
  assert.equal(await store.clearModelRateLimit({ uid: 'u1', modelId: 'glm-4.7', clearedAt: now + 3000 }), 1);
  assert.equal(await store.listModelRateLimits(['u1'], now + 3000).then((all) => all.u1), undefined);
});

test('旧库自动补 scope 列，历史限流记录归为模型维度', async (t) => {
  const { dbPath } = tempDb(t);
  const store = createCreditUsageStore({ dbPath, profileId: 'workbuddy-cn' });
  await store.initialize();
  await store.saveModelRateLimit({ uid: 'u1', modelId: 'glm-4.7', resetAt: 9000, observedAt: 1000, reasonCode: 6004 });
  const { createSessionDb } = require('../session-db.js');
  const db = createSessionDb({ dbPath });
  await db.run('ALTER TABLE model_rate_limit_records DROP COLUMN scope');
  const migrated = createCreditUsageStore({ dbPath, profileId: 'workbuddy-cn' });
  await migrated.initialize();
  const before = await migrated.listModelRateLimits(['u1'], 2000);
  assert.equal(before.u1[0].scope, RATE_LIMIT_SCOPE_MODEL, '旧记录默认模型维度');
  await migrated.saveModelRateLimit({ uid: 'u1', scope: RATE_LIMIT_SCOPE_FREE, resetAt: 9000, observedAt: 2000, reasonCode: 6004 });
  const after = await migrated.listModelRateLimits(['u1'], 2000);
  assert.equal(after.u1.length, 2, '补列后模型记录与免费额度记录并存');
  assert.deepEqual(after.u1.map((r) => r.scope).sort(), ['free', 'model']);
});

function daemonFreeQuotaSandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-free-daemon-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createCreditUsageStore({ dbPath: path.join(dir, 'usage.db'), profileId: 'workbuddy-cn' });
  const start = daemonSource.indexOf('function normalizeModelQuotaRecord(record) {');
  const end = daemonSource.indexOf('\nasync function fetchModelQuotaCatalog(token) {', start);
  assert.ok(start > 0 && end > start, '免费额度限流辅助函数必须可切片');
  const sandbox = {
    Date, Number, String, Object, Array, Error, Promise,
    MODEL_QUOTA_LOW_PERCENT: 20,
    CREDIT_USAGE_STORE: store,
    MODEL_QUOTA_EXHAUST_REASON: 6004,
    FREE_QUOTA_LIMIT_MODEL_ID,
    FREE_QUOTA_LIMIT_NAME,
    RATE_LIMIT_SCOPE_FREE,
    modelQuotaMatchKey: (v) => String(v === undefined || v === null ? '' : v).toLowerCase().replace(/[^a-z0-9]+/g, ''),
    modelQuotaCatalogCache: new Map(),
    modelQuotaProgressCache: new Map(),
    readAccountBackupToken: () => ({ token: '' }),
    loadModelQuotaCatalog: async () => ({ lines: [], models: [] }),
    loadModelQuotaProgress: async () => [],
    isTokenRejected: () => false,
    notifyAccountsUpdated: () => { sandbox.notified++; },
    log: () => {},
    notified: 0,
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end) +
    '\nthis.normalizeModelQuotaRecord = normalizeModelQuotaRecord;' +
    '\nthis.freeQuotaExhaustedProgress = freeQuotaExhaustedProgress;' +
    '\nthis.syncFreeQuotaRateLimitFromProgress = syncFreeQuotaRateLimitFromProgress;' +
    '\nthis.syncFreeQuotaRateLimitForAccounts = syncFreeQuotaRateLimitForAccounts;' +
    '\nthis.saveFreeQuotaRateLimitFromModel = saveFreeQuotaRateLimitFromModel;', sandbox);
  return sandbox;
}

test('官方免费额度进度耗尽落独立限流记录，写清模型名并恢复后解除', async (t) => {
  const sandbox = daemonFreeQuotaSandbox(t);
  const now = Date.now();
  const resetAt = now + 3600000;
  sandbox.modelQuotaCatalogCache.set('u1', { lines: [{ freeId: 'hy4.1-flash', displayName: 'Hy4.1 flash' }], models: [] });
  await sandbox.syncFreeQuotaRateLimitFromProgress('u1', [
    { models: ['hy4.1-flash'], remainPercent: 0, resetAt, status: 'exhausted' },
  ], now);
  let records = await sandbox.CREDIT_USAGE_STORE.listModelRateLimits(['u1'], now + 1000);
  assert.equal(records.u1.length, 1);
  assert.equal(records.u1[0].modelName, 'Hy4.1 flash', '免费额度记录带官方目录展示名，写清楚哪个模型受限');
  assert.equal(records.u1[0].scope, RATE_LIMIT_SCOPE_FREE);
  assert.equal(records.u1[0].source, 'official-quota');
  assert.equal(records.u1[0].resetAt, resetAt);
  assert.equal(records.u1[0].reasonCode, 6004);
  assert.equal(sandbox.notified, 1, '官方耗尽新增时通知账号页刷新');

  await sandbox.syncFreeQuotaRateLimitFromProgress('u1', [
    { models: ['hy4.1-flash'], remainPercent: 0, resetAt, status: 'exhausted' },
  ], now + 500);
  assert.equal(sandbox.notified, 1, '相同耗尽状态重复同步不重复通知');

  await sandbox.syncFreeQuotaRateLimitFromProgress('u1', [
    { models: ['hy4flash-free'], remainPercent: 60, resetAt, status: 'normal' },
  ], now + 1000);
  assert.equal(await sandbox.CREDIT_USAGE_STORE.listModelRateLimits(['u1'], now + 1000).then((all) => all.u1), undefined);
  assert.equal(sandbox.notified, 2, '官方提前解除时再次通知账号页');

  // 进度接口失败返回空表不能把真实限流误清
  await sandbox.syncFreeQuotaRateLimitFromProgress('u1', [
    { models: ['hy4flash-free'], remainPercent: 0, resetAt, status: 'exhausted' },
  ], now + 2000);
  await sandbox.syncFreeQuotaRateLimitFromProgress('u1', [], now + 3000);
  records = await sandbox.CREDIT_USAGE_STORE.listModelRateLimits(['u1'], now + 3000);
  assert.equal(records.u1.length, 1, '空进度不误解除');
});

test('全账号官方免费额度进度同步覆盖非当前账号，creditUsing 与 exhausted 均落记录', async (t) => {
  const sandbox = daemonFreeQuotaSandbox(t);
  const now = Date.now();
  const resetAt = now + 3600000;
  const progress = {
    u1: [{ models: ['hy4.1-flash'], remainPercent: 60, resetAt, status: 'normal' }],
    u2: [{ models: ['hy4.1-flash'], remainPercent: 0, resetAt, status: 'exhausted' }],
    u3: [{ models: ['hy4.1-flash'], remainPercent: 100, resetAt: 0, status: 'creditUsing' }],
  };
  let catalogCalls = 0;
  sandbox.readAccountBackupToken = (uid) => ({ token: uid === 'u4' ? '' : 'token-' + uid });
  sandbox.loadModelQuotaCatalog = async (uid) => {
    catalogCalls++;
    sandbox.modelQuotaCatalogCache.set(uid, { lines: [{ freeId: 'hy4.1-flash', displayName: 'Hy4.1 flash' }], models: [] });
    return { lines: [{ freeId: 'hy4.1-flash', displayName: 'Hy4.1 flash' }], models: [] };
  };
  sandbox.loadModelQuotaProgress = async (uid) => progress[uid] || [];
  await sandbox.syncFreeQuotaRateLimitForAccounts(['u1', 'u2', 'u3', 'u4'], now);
  assert.equal(catalogCalls, 3, '凭据不可读的账号跳过，其余逐账号串行同步');
  const records = await sandbox.CREDIT_USAGE_STORE.listModelRateLimits(['u1', 'u2', 'u3', 'u4'], now + 1000);
  assert.equal(records.u1, undefined, '未耗尽账号不落记录');
  assert.equal(records.u2.length, 1, '非当前账号官方 exhausted 也落记录');
  assert.equal(records.u2[0].scope, RATE_LIMIT_SCOPE_FREE);
  assert.equal(records.u2[0].modelName, 'Hy4.1 flash', '非当前账号也写清具体模型');
  assert.equal(records.u2[0].resetAt, resetAt);
  assert.equal(records.u3.length, 1, 'creditUsing 视为免费额度已耗尽');
  assert.equal(records.u3[0].source, 'official-quota');
  assert.equal(records.u4, undefined);

  assert.equal(sandbox.notified, 2, '两个账号免费额度新增限流各触发一次账号页通知');

  // 3 分钟内重复请求不重复拉官方接口
  await sandbox.syncFreeQuotaRateLimitForAccounts(['u1', 'u2', 'u3'], now + 10000);
  assert.equal(catalogCalls, 3, '同步有节流');
  assert.equal(sandbox.notified, 2, '节流内重复同步不重复推送账号页');
});

test('旧进度缓存不误清较新的 6004 现场上报记录', async (t) => {
  const sandbox = daemonFreeQuotaSandbox(t);
  const now = Date.now();
  const resetAt = now + 3600000;
  sandbox.modelQuotaProgressCache.set('u1', { at: now - 10000, records: [
    { models: ['hy4flash-free'], remainPercent: 60, resetAt, status: 'normal' },
  ] });
  await sandbox.saveFreeQuotaRateLimitFromModel({
    uid: 'u1', modelId: 'hy4flash-free', resetAt, observedAt: now,
    source: 'renderer-error', reasonCode: 6004,
  });
  await sandbox.syncFreeQuotaRateLimitFromProgress('u1', [
    { models: ['hy4flash-free'], remainPercent: 60, resetAt, status: 'normal' },
  ], now + 1000);
  const records = await sandbox.CREDIT_USAGE_STORE.listModelRateLimits(['u1'], now + 1000);
  assert.equal(records.u1.length, 1, '较新的 6004 现场记录不被旧缓存进度抹掉');
  assert.equal(records.u1[0].source, 'renderer-error');
});

test('免费行 6004 落免费额度记录，付费行与 6000 不冒用免费额度标签', async (t) => {
  const sandbox = daemonFreeQuotaSandbox(t);
  sandbox.modelQuotaCatalogCache.set('u1', { lines: [{ freeId: 'hy4.1-flash', paidId: 'hy4.1-flash-paid', displayName: 'Hy4.1 flash' }], models: [] });
  const now = Date.now();
  assert.equal(await sandbox.saveFreeQuotaRateLimitFromModel({ uid: 'u1', modelId: 'hy4.1-flash', resetAt: now + 1000, observedAt: now, source: 'renderer-error', reasonCode: 6004 }), true);
  assert.equal(await sandbox.saveFreeQuotaRateLimitFromModel({ uid: 'u1', modelId: 'hy4.1-flash-paid', resetAt: now + 1000, observedAt: now, source: 'renderer-error', reasonCode: 6004 }), false);
  assert.equal(await sandbox.saveFreeQuotaRateLimitFromModel({ uid: 'u1', modelId: 'hy4.1-flash', resetAt: now + 1000, observedAt: now, source: 'renderer-error', reasonCode: 6000 }), false);
  const records = await sandbox.CREDIT_USAGE_STORE.listModelRateLimits(['u1'], now + 100);
  assert.equal(records.u1.length, 1);
  assert.equal(records.u1[0].scope, RATE_LIMIT_SCOPE_FREE);
  assert.equal(records.u1[0].modelName, 'Hy4.1 flash', '现场 6004 也写清具体模型');
  assert.equal(sandbox.notified, 1, '免费行 6004 首次落库通知账号页，后续非免费行与重复上报不通知');
});

function popoverSandbox() {
  const start = injectSource.indexOf('function isFreeQuotaLimitRecord(record) {');
  const end = injectSource.indexOf('\n    function creditBlockHtml(', start);
  assert.ok(start > 0 && end > start, '限流弹窗渲染函数必须可切片');
  const dictStart = injectSource.indexOf('var WBS_I18N_EN = {');
  const dictEnd = injectSource.indexOf('function wbsTranslateString', dictStart);
  const sandbox = {
    String, Number, Array, Object, WBS_LANGUAGE: 'zh',
    state: { mask: 0 },
    wbsTranslateString: (text, lang) => (lang === 'en' && sandbox.WBS_I18N_EN && sandbox.WBS_I18N_EN[text]) || text,
    esc: (v) => String(v),
    fmtDateTimeSeconds: (v) => 'TIME-' + v,
    fmtCreditExpiry: () => 'LATER',
    accountDisplayName: (a) => a.nickname || a.uid,
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(dictStart, dictEnd) + '\n' +
    injectSource.slice(start, end) + '\n' +
    'this.modelRateLimitPopoverHtml = modelRateLimitPopoverHtml;' +
    'this.modelRateLimitSummaryPopoverHtml = modelRateLimitSummaryPopoverHtml;', sandbox);
  return sandbox;
}

test('模型限制弹窗展示免费额度条目与限流标签，汇总计数不把它当成模型', () => {
  const sandbox = popoverSandbox();
  const resetAt = 1900000000000;
  const freeRecord = { modelId: FREE_QUOTA_LIMIT_MODEL_ID, modelName: 'Hy4.1 flash', scope: RATE_LIMIT_SCOPE_FREE, reasonCode: 6004, resetAt };
  const modelRecord = { modelId: 'glm-4.7', modelName: 'GLM 4.7', scope: RATE_LIMIT_SCOPE_MODEL, reasonCode: 6004, resetAt };
  const account = { uid: 'u1', nickname: '小明', modelRateLimits: [freeRecord, modelRecord] };
  const single = sandbox.modelRateLimitPopoverHtml(account);
  assert.match(single, /免费额度限流/, '悬浮说明保留完整限制类型');
  assert.match(single, /Hy4\.1 flash/, '写清楚是哪个模型限流');
  assert.match(single, /class="wbs-limit-kind-tag is-free">免费额度</, '免费额度绿色标签');
  assert.match(single, /TIME-1900000000000/);
  assert.match(single, /用量限制/);
  assert.match(single, /GLM 4\.7/);

  const summary = sandbox.modelRateLimitSummaryPopoverHtml([account]);
  assert.match(summary, /Hy4\.1 flash/);
  assert.match(summary, /class="wbs-limit-kind-tag is-free">免费额度</);
  assert.match(summary, /2 项限制/);
  assert.doesNotMatch(summary, /2 个模型/);

  const onlyModel = sandbox.modelRateLimitSummaryPopoverHtml([{ uid: 'u2', modelRateLimits: [modelRecord] }]);
  assert.match(onlyModel, /1 个模型/);
  assert.doesNotMatch(onlyModel, /免费额度限流/);

  sandbox.WBS_LANGUAGE = 'en';
  assert.equal(sandbox.wbsTranslateString('免费额度限流', 'en'), 'Free allowance limited', '英文词典有对应译文');
  assert.equal(sandbox.wbsTranslateString('剩余 {n} 小时', 'en'), 'In {n} hr', '倒计时英文模板有译文');
});

test('模型维度与免费额度限流共享主题色圆环，绿色标签与模型名清晰紧凑', () => {
  const sandbox = popoverSandbox();
  const now = Date.now();
  const freeRecord = { modelId: FREE_QUOTA_LIMIT_MODEL_ID, modelName: 'Hy4.1 flash', scope: RATE_LIMIT_SCOPE_FREE, reasonCode: 6004, resetAt: now + 2 * 3600 * 1000 };
  const modelRecord = { modelId: 'glm-4.7', modelName: 'GLM 4.7', scope: RATE_LIMIT_SCOPE_MODEL, reasonCode: 6000, resetAt: now + 6 * 3600 * 1000 };
  const longRecord = { modelId: 'deepseek-v3.2', modelName: 'DeepSeek V3.2', scope: RATE_LIMIT_SCOPE_MODEL, reasonCode: 6000, resetAt: now + 26 * 3600 * 1000 };
  const noResetRecord = { modelId: 'glm-4.6', modelName: 'GLM 4.6', scope: RATE_LIMIT_SCOPE_MODEL, reasonCode: 6000, resetAt: null };
  const account = { uid: 'u1', modelRateLimits: [freeRecord, modelRecord, longRecord, noResetRecord] };
  for (const html of [sandbox.modelRateLimitPopoverHtml(account), sandbox.modelRateLimitSummaryPopoverHtml([account])]) {
    assert.equal((html.match(/<svg class="wbs-limit-ring"/g) || []).length, 4, '每条限流都有圆环倒计时');
    assert.match(html, /class="wbs-limit-kind-tag is-free">免费额度</, '仅免费额度挂绿色标签');
    assert.equal((html.match(/class="wbs-limit-kind-tag/g) || []).length, 1, '非免费额度不显示标签');
    assert.match(html, /<b class="wbs-model-rate-limit-model">Hy4\.1 flash<\/b>/, '写清楚具体模型名');
    assert.doesNotMatch(html, /wbs-limit-ring-arc is-free/, '圆环跟随主题色，不做独立红环');
    assert.doesNotMatch(html, /wbs-model-rate-limit-summary-meta/, '移除冗余倒计时行，单行更紧凑');
    assert.match(html, />2h<\/text>/);
    assert.match(html, />6h<\/text>/);
    assert.match(html, />2d<\/text>/);
    assert.match(html, />\?<\/text>/);
    assert.match(html, /剩余 2 小时/, '倒计时收进悬浮说明');
    assert.match(html, /时间未知/);
    assert.match(html, /wbs-model-rate-limit-when/, '右侧显示绝对恢复时间');
  }
  const single = sandbox.modelRateLimitPopoverHtml(account);
  const offsets = [...single.matchAll(/stroke-dashoffset="([0-9.]+)"/g)].map((m) => Number(m[1]));
  assert.equal(offsets.length, 4);
  assert.ok(offsets[0] > offsets[1] && offsets[1] > offsets[2], '剩余越久弧长越长');
  assert.equal(offsets[3].toFixed(2), (2 * Math.PI * 14).toFixed(2), '未知重置时间不画弧');
  sandbox.WBS_LANGUAGE = 'en';
  const enHtml = sandbox.modelRateLimitPopoverHtml(account);
  assert.match(enHtml, /Tomorrow \d\d:\d\d|Today \d\d:\d\d|12-30 \d\d:\d\d/, '英文词典给出绝对恢复时间');
  assert.match(enHtml, /Free allowance/, '英文绿色标签可译');
});

test('四产品同源与 CLI 桥接都将免费额度记录区别于模型维度', () => {
  assert.doesNotMatch(daemonSource.slice(daemonSource.indexOf('function freeQuotaExhaustedProgress'), daemonSource.indexOf('\nasync function fetchModelQuotaCatalog')),
    /PROFILE_ID|codebuddy-cn|workbuddy-cn/, '触发逻辑不按产品分叉');
  const freeRecord = { modelId: FREE_QUOTA_LIMIT_MODEL_ID, modelName: FREE_QUOTA_LIMIT_NAME, scope: RATE_LIMIT_SCOPE_FREE, reasonCode: 6004, resetAt: Date.now() + 60000 };
  const modelRecord = { modelId: 'glm-4.7', modelName: 'GLM 4.7', scope: RATE_LIMIT_SCOPE_MODEL, reasonCode: 6004, resetAt: Date.now() + 60000 };
  assert.equal(bridge.rateLimitCell({ modelRateLimits: [freeRecord] }).text, '1 项免费额度');
  assert.equal(bridge.rateLimitCell({ modelRateLimits: [freeRecord, modelRecord] }).text, '1 个模型 1 项免费额度');
  assert.match(bridge.rateLimitRecordText(freeRecord), /免费额度限流/);
  assert.match(bridge.rateLimitRecordText(freeRecord), /免费额度/);
});

test('5.14.2 官方进度状态归一：exhausted 与 pending_auth 耗尽，authorized 可缺 percent', async (t) => {
  const sandbox = daemonFreeQuotaSandbox(t);
  const now = Date.now();
  const resetAt = Math.round((now + 3600000) / 1000);
  sandbox.modelQuotaCatalogCache.set('u1', { lines: [{ freeId: 'hy4.1-flash', displayName: 'Hy4.1 flash' }], models: [] });
  const exhausted = sandbox.normalizeModelQuotaRecord({ model: 'hy4.1-flash', status: 'exhausted', percent: 40, reset_at: resetAt });
  const pending = sandbox.normalizeModelQuotaRecord({ model: 'hy4.1-flash', status: 'pending_auth', percent: 20, reset_at: resetAt });
  const authorized = sandbox.normalizeModelQuotaRecord({ model: 'hy4.1-flash', status: 'authorized', reset_at: resetAt });
  const normal = sandbox.normalizeModelQuotaRecord({ model: 'hy4.1-flash', status: 'normal', percent: 30, reset_at: resetAt });
  assert.equal(exhausted.remainPercent, 0, 'exhausted 即使 percent 未满 100 也算耗尽');
  assert.equal(pending.remainPercent, 0, 'pending_auth 属于耗尽');
  assert.equal(authorized.remainPercent, 100, 'authorized 缺 percent 视为可用');
  assert.equal(sandbox.normalizeModelQuotaRecord({ model: 'hy4.1-flash', status: 'authorized', percent: 40, reset_at: resetAt }).remainPercent, 60, 'authorized 带 percent 时按已用换算剩余');
  assert.equal(normal.remainPercent, 70);
  assert.ok(sandbox.freeQuotaExhaustedProgress([exhausted], now));
  assert.ok(sandbox.freeQuotaExhaustedProgress([pending], now));
  assert.equal(sandbox.freeQuotaExhaustedProgress([authorized, normal], now), null);
  await sandbox.syncFreeQuotaRateLimitFromProgress('u1', [exhausted], now);
  let list = await sandbox.CREDIT_USAGE_STORE.listModelRateLimits(['u1'], now + 1000);
  assert.equal(list.u1.length, 1);
  assert.equal(list.u1[0].modelName, 'Hy4.1 flash');
  await sandbox.syncFreeQuotaRateLimitFromProgress('u1', [authorized], now + 1000);
  list = await sandbox.CREDIT_USAGE_STORE.listModelRateLimits(['u1'], now + 2000);
  assert.equal((list.u1 || []).length, 0, 'authorized 恢复后清除免费额度限流记录');
});

test('过期 reset_at 不被新耗尽记录沿用 进度重试态不误清现场 6004', async (t) => {
  const sandbox = daemonFreeQuotaSandbox(t);
  const now = Date.now();
  const expired = now - 60000;
  const store = sandbox.CREDIT_USAGE_STORE;
  await store.saveModelRateLimit({
    uid: 'u1', scope: RATE_LIMIT_SCOPE_FREE, modelId: FREE_QUOTA_LIMIT_MODEL_ID,
    modelName: 'Hy4.1 flash', resetAt: expired, observedAt: expired - 1000,
    source: 'official-quota', reasonCode: 6004,
  });
  const exhausted = sandbox.normalizeModelQuotaRecord({ model: 'hy4.1-flash', status: 'exhausted', percent: 100 });
  await sandbox.syncFreeQuotaRateLimitFromProgress('u1', [exhausted], now);
  let list = await store.listModelRateLimits(['u1'], now + 1000);
  assert.equal((list.u1 || []).length, 1, '新的无解封时间耗尽记录不被旧过期 reset_at 立刻删掉');

  await store.clearModelRateLimit({ uid: 'u1', scope: RATE_LIMIT_SCOPE_FREE, clearedAt: now + 1000 });
  sandbox.modelQuotaCatalogCache.set('u1', { lines: [{ freeId: 'hy4.1-flash', displayName: 'Hy4.1 flash' }], models: [] });
  await sandbox.saveFreeQuotaRateLimitFromModel({
    uid: 'u1', modelId: 'hy4.1-flash', resetAt: now + 3600000, observedAt: now + 1000,
    source: 'renderer-error', reasonCode: 6004,
  });
  sandbox.modelQuotaProgressCache.set('u1', { at: 0, retryAt: now + 60000, records: [] });
  await sandbox.syncFreeQuotaRateLimitFromProgress('u1', [], now + 2000);
  list = await store.listModelRateLimits(['u1'], now + 2000);
  assert.equal((list.u1 || []).length, 1, '官方进度处于重试态时保留现场 6004');
});
