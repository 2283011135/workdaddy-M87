'use strict';
// 凭据吊销判定边界：瞬态错误不得升级为永久吊销，拿锁后复检与指纹补写防止旧链重放。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { isAuthRejectedError, normalizeTimestamp, refreshAuthToken } = require('../token-refresh.js');

const scriptsDir = path.join(__dirname, '..');
const daemonSource = fs.readFileSync(path.join(scriptsDir, 'daemon.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

test('401/吊销响应归类为需重新登录，网络错误与限流不得升级为吊销', () => {
  assert.equal(isAuthRejectedError('HTTP 403'), true);
  assert.equal(isAuthRejectedError('请求失败', 401), true);
  assert.equal(isAuthRejectedError('invalid_grant', 400), true);
  for (const error of [
    'HTTP 429 too many requests, retry in 401s',
    'connect ECONNREFUSED 127.0.0.1:403',
    '刷新请求超时', 'socket hang up at 127.0.0.1:403', 'HTTP 500',
  ]) assert.equal(isAuthRejectedError(error), false, error);
  assert.equal(isAuthRejectedError('too many requests', 403), false, '403 限流不是凭据吊销');
  assert.equal(isAuthRejectedError('请求失败', 500), false);
});

test('refreshAuthToken 返回结构化状态码，瞬态错误不被误判为吊销', async () => {
  const auth = { accessToken: 'access-old', refreshToken: 'refresh-old', domain: 'www.workbuddy.cn' };
  const call = async (status, payload) => refreshAuthToken(auth, {
    apiHost: 'https://www.workbuddy.cn',
    fetchImpl: async () => ({ ok: status >= 200 && status < 300, status, json: async () => payload }),
  });
  const limited = await call(403, { message: 'too many requests' });
  assert.equal(limited.status, 403);
  assert.equal(isAuthRejectedError(limited.error, limited.status), false);
  const revoked = await call(401, { message: 'refresh token revoked (http 401)' });
  assert.equal(revoked.status, 401);
  assert.equal(isAuthRejectedError(revoked.error, revoked.status), true);
});

function sliceSandbox(startMarker, endMarker, sandbox, extra) {
  const start = daemonSource.indexOf(startMarker);
  const end = daemonSource.indexOf(endMarker, start + startMarker.length);
  assert.ok(start > 0 && end > start, '找不到源码切片');
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end) + (extra || ''), sandbox);
}

test('同签名拒绝记录缺少凭据指纹时补齐指纹，避免后续签名变化永久卡死', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-rejection-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'uid-a.info');
  fs.writeFileSync(file, JSON.stringify({ auth: { accessToken: 'access-old', refreshToken: 'refresh-old' } }));
  const state = { accounts: { 'uid-a': { signature: 'sig-1', authRejected: true, rejectedAt: 1, rejectedReason: 'revoked' } } };
  const sandbox = {
    fs, crypto: require('node:crypto'), JSON, String, Date,
    loadTokenRefreshState: () => state,
    saveTokenRefreshState: () => {},
    accountBackupFile: () => file,
    accountBackupSignature: () => 'sig-1',
    wdCompatDecryptAuthJson: (value) => value,
    redactDiagnosticText: (value) => String(value || ''),
    log: () => {},
  };
  sliceSandbox('/* [account-token-state] begin', '/* [account-token-state] end */', sandbox);
  sandbox.markAccountAuthRejected('uid-a', 'sig-1', 'refresh token revoked (http 401)');
  assert.ok(state.accounts['uid-a'].credentialKey, '同签名重复标记时必须补写凭据指纹');
  assert.equal(JSON.stringify(state.accounts['uid-a']).includes('refresh-old'), false);
});

test('等锁期间凭据被判吊销时，拿锁后复检不再重放死 refresh token', async (t) => {
  const start = daemonSource.indexOf('async function performAccountTokenRefresh(uid, options) {');
  const end = daemonSource.indexOf('async function refreshAllAccountTokensOnPanelOpen() {');
  assert.ok(start > 0 && end > start, '找不到换发函数');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-rejection-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'account.info');
  const now = Date.now();
  fs.writeFileSync(file, JSON.stringify({
    account: { uid: 'revoked-account' },
    auth: { accessToken: 'dead-access', refreshToken: 'dead-refresh', expiresAt: now + 24 * 3600 * 1000, lastRefreshTime: now },
  }));
  let rejectedDuringWait = false;
  const refreshCalls = [];
  const sandbox = {
    fs, JSON, String, Object, Date, Map, Promise, Number,
    DAEMON_VERSION: 'test', DATA_DIR: dir, sharedDataDir: () => dir,
    PROFILE: { id: 'workbuddy-cn', apiHost: 'https://www.codebuddy.cn', tokenRefreshApiHost: 'https://www.workbuddy.cn' },
    accountBackupFile: () => file,
    accountBackupSignature: (target) => { const stat = fs.statSync(target); return `${stat.mtimeMs}:${stat.size}`; },
    backupAuthRuntimeCache: new Map(),
    wdCompatContainsEncryptedFields: () => false,
    wdCompatDecryptAuthJson: (value) => value,
    wdCompatEncryptAuthJson: () => ({}),
    persistRefreshedAccount: () => ({ root: null, refreshed: true, persisted: true }),
    liveAccountHolder: () => null,
    adoptLiveAccountSession: () => false,
    adoptNewerPeerSessionIntoBackup: () => false,
    persistedAccountRejection: () => rejectedDuringWait
      ? { authRejected: true, rejectedAt: Date.now(), rejectedReason: 'revoked' }
      : null,
    shouldRefreshAccessToken: () => true,
    tokenRefreshAdvanceMs: () => 24 * 3600 * 1000,
    TOKEN_REFRESH_DAY_MS: 24 * 3600 * 1000,
    normalizeTokenTimestamp: normalizeTimestamp,
    refreshWithinGracePeriod: () => false,
    refreshAuthToken: async () => { refreshCalls.push(1); return { ok: false, error: 'refresh token revoked (http 401)' }; },
    isAuthRejectedError: () => true,
    markAccountAuthRejected: () => {},
    acquireAccountChainLock: () => { rejectedDuringWait = true; return 'lock'; },
    releaseAccountChainLock: () => {},
    redactDiagnosticText: (value) => String(value || ''),
    log: () => {},
    syncCodeBuddyCliAuthForUid: () => {},
    syncOfficialSharedPeerSession: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(daemonSource.slice(start, end), sandbox);
  const result = await sandbox.performAccountTokenRefresh('revoked-account', { force: true });
  assert.equal(result.skipped, true);
  assert.equal(result.rejected, true);
  assert.equal(result.reason, 'auth-rejected');
  assert.equal(refreshCalls.length, 0, '拿锁后复检为已吊销时不得发换发请求');
});

test('startup 保活按落盘时间节流，daemon 重启后不重复执行', async (t) => {
  const start = daemonSource.indexOf('async function refreshAllAccountTokensOnPanelOpen() {');
  const end = daemonSource.indexOf('async function dailyCheckin(', start);
  assert.ok(start > 0 && end > start, '找不到保活源码');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-keepalive-persist-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let refreshes = 0;
  const makeSandbox = () => {
    const sb = {
      fs, path, Date, Promise, Number, JSON, String, Object,
      accountTokenRefreshInFlight: null, DATA_DIR: dir,
      PROFILE: { capabilities: { accounts: true } },
      listAccounts: () => [{ uid: 'dead-a' }, { uid: 'dead-b' }],
      refreshAccountBackupToken: async () => { refreshes += 1; return { skipped: true }; },
      log: () => {},
      redactDiagnosticText: (value) => String(value || ''),
      setTimeout: () => ({ unref() {} }), clearTimeout: () => {},
    };
    vm.createContext(sb);
    vm.runInContext(daemonSource.slice(start, end), sb);
    return sb;
  };
  const first = makeSandbox();
  await first.runAccountTokenKeepalive('startup');
  assert.equal(refreshes, 2);
  assert.equal(fs.existsSync(path.join(dir, 'token-keepalive-state.json')), true, '保活执行后必须落盘时间');
  const restarted = makeSandbox();
  assert.equal(await restarted.runAccountTokenKeepalive('startup'), null, '6 小时内重启跳过 startup 保活');
  assert.equal(refreshes, 2);
  await restarted.runAccountTokenKeepalive('manual');
  assert.equal(refreshes, 4, '手动保活不受 startup 节流限制');
});

test('业务码拒绝与明确吊销语义优先于瞬态文案', () => {
  assert.equal(isAuthRejectedError('登录已过期', 200, 401), true, 'HTTP 200 携带业务码 401 仍算吊销');
  assert.equal(isAuthRejectedError('刷新失败 401'), true);
  assert.equal(isAuthRejectedError('too many requests refresh token revoked (http 401)', 403), true, '明确吊销优先于限流文案');
  assert.equal(isAuthRejectedError('invalid_grant retry in 5s'), true);
  assert.equal(isAuthRejectedError('HTTP 429 too many requests, retry in 401s'), false);
  assert.equal(isAuthRejectedError('请求失败', 400), false);
});

test('同签名补写凭据指纹不重置吊销时间与原因', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-rejection-preserve-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'uid-a.info');
  fs.writeFileSync(file, JSON.stringify({ auth: { accessToken: 'access-old', refreshToken: 'refresh-old' } }));
  const state = { accounts: { 'uid-a': { signature: 'sig-1', authRejected: true, rejectedAt: 123, rejectedReason: 'revoked', lastAttemptAt: 123 } } };
  const sandbox = {
    fs, crypto: require('node:crypto'), JSON, String, Date,
    loadTokenRefreshState: () => state, saveTokenRefreshState: () => {},
    accountBackupFile: () => file, accountBackupSignature: () => 'sig-1',
    wdCompatDecryptAuthJson: (value) => value,
    redactDiagnosticText: (value) => String(value || ''), log: () => {},
  };
  sliceSandbox('/* [account-token-state] begin', '/* [account-token-state] end */', sandbox);
  sandbox.markAccountAuthRejected('uid-a', 'sig-1', 'refresh token revoked (http 401)');
  assert.ok(state.accounts['uid-a'].credentialKey);
  assert.equal(state.accounts['uid-a'].rejectedAt, 123, '补指纹不得重置吊销时间');
  assert.equal(state.accounts['uid-a'].rejectedReason, 'revoked', '补指纹不得覆盖原吊销原因');
});

test('startup 失败退避按落盘时间恢复重试，不同 profile 不互拦', async (t) => {
  const start = daemonSource.indexOf('async function refreshAllAccountTokensOnPanelOpen() {');
  const end = daemonSource.indexOf('async function dailyCheckin(', start);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-keepalive-retry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let refreshes = 0;
  const makeSandbox = (profileId, fail) => {
    const sb = {
      fs, path, Date, Promise, Number, JSON, String, Object,
      accountTokenRefreshInFlight: null, DATA_DIR: dir,
      PROFILE: { id: profileId, capabilities: { accounts: true } },
      listAccounts: () => [{ uid: 'dead-a' }],
      refreshAccountBackupToken: async () => { refreshes += 1; return fail ? { error: 'network down' } : { skipped: true }; },
      log: () => {}, redactDiagnosticText: (v) => String(v || ''),
      setTimeout: () => ({ unref() {} }), clearTimeout: () => {},
    };
    vm.createContext(sb);
    vm.runInContext(daemonSource.slice(start, end), sb);
    return sb;
  };
  const failed = makeSandbox('workbuddy-cn', true);
  await failed.runAccountTokenKeepalive('startup');
  assert.equal(refreshes, 1);
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'token-keepalive-state.json'), 'utf8'));
  assert.equal(persisted.profile, 'workbuddy-cn');
  assert.ok(persisted.failures > 0 && persisted.nextRunAt > Date.now(), '失败退避必须落盘');
  assert.equal(await makeSandbox('workbuddy-cn', false).runAccountTokenKeepalive('startup'), null, '退避未到期时重启跳过');
  assert.equal(refreshes, 1);
  assert.ok(await makeSandbox('codebuddy-cn', false).runAccountTokenKeepalive('startup'), '共享目录下不同 profile 不受互拦');
  assert.equal(refreshes, 2);
});
