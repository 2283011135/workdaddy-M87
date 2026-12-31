'use strict';
// Windows 安装/更新回滚点清理门禁：真实源码切片 + 临时目录行为验证。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const root = path.join(__dirname, '..', '..');
const sourcePath = path.join(root, 'scripts', 'setup-backup-cleanup.js');

function loadCleanupModule() {
  const raw = fs.readFileSync(sourcePath, 'utf8');
  const start = raw.indexOf('const fs = require');
  const end = raw.indexOf('if (require.main === module)');
  const exportStart = raw.indexOf('module.exports = {');
  assert.ok(start > 0 && end > start && exportStart > end, '必须能从真实源码切出实现与导出');
  const sandbox = { require, process, console, module: { exports: {} }, setTimeout, Date, Promise, Error, JSON, RegExp, String, Number, Object, Array };
  vm.createContext(sandbox);
  vm.runInContext(raw.slice(start, end) + '\n' + raw.slice(exportStart), sandbox);
  return sandbox.module.exports;
}

const C = loadCleanupModule();

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-backup-cleanup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
}

function makeBackup(parent, name, profileId, files = []) {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  if (profileId !== null) {
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'scripts', 'profile-id.txt'), profileId + '\n', 'utf8');
  }
  for (const rel of files) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, 'user data', 'utf8');
  }
  return dir;
}

test('严格白名单只认本产品 basename + 三种前缀 + 14 位时间戳 + 可选 -new', () => {
  const appDir = path.join('C:', 'Users', 'tester', 'AppData', 'Local', 'Programs', 'WorkDaddy CN');
  const valid = [
    'WorkDaddy CN.setup-backup-20261230123456',
    'WorkDaddy CN.setup-backup-20261230123456-new',
    'WorkDaddy CN.setup-backup-20261230123456-new-new',
    'WorkDaddy CN.setup-failed-20261230123456',
    'WorkDaddy CN.old-20261230123456',
  ];
  for (const name of valid) assert.equal(C.isSetupBackupName(name, appDir), true, name);
  const invalid = [
    'WorkDaddy.setup-backup-20261230123456',
    'WorkDaddy CN.setup-backup-2026123012345',
    'WorkDaddy CN.setup-backup-202612301234567',
    'WorkDaddy CN.setup-backup-202612301234ab',
    'WorkDaddy CN.old-runtime',
    'WorkDaddy CN.setup-backup-20261230123456-tmp',
    'WorkDaddy CN.backup-20261230123456',
    'Other.setup-backup-20261230123456',
    'WorkDaddy CN.setup-backup-20261230123456.exe',
  ];
  for (const name of invalid) assert.equal(C.isSetupBackupName(name, appDir), false, name);
  assert.equal(C.setupBackupNamePattern(appDir).source.includes('WorkDaddy CN\\.'), true);
  assert.equal(C.setupBackupNamePattern('C:\\Programs\\.'), null);
  assert.equal(C.setupBackupNamePattern(''), null);
});

test('仅扫描 appDir 直接父目录一层，拒绝 symlink/junction 且不影响外部目标', async (t) => {
  const dir = tempDir(t);
  const parent = path.join(dir, 'Programs');
  const appDir = path.join(parent, 'CodeDaddy AI');
  const dataDir = path.join(dir, 'data');
  const external = path.join(dir, 'external-keep');
  fs.mkdirSync(parent, { recursive: true });
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(external, { recursive: true });
  fs.writeFileSync(path.join(external, 'keep.txt'), 'do not delete');
  const stamp = '20261230010101';
  const link = path.join(parent, 'CodeDaddy AI.setup-backup-' + stamp);
  try {
    fs.symlinkSync(external, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') return t.skip('当前环境禁止创建 junction');
    throw error;
  }
  // 子目录与祖父目录里的同名备份都不在扫描范围内。
  makeBackup(path.join(dir), 'CodeDaddy AI.setup-backup-20261230020202', 'codebuddy-intl');
  makeBackup(path.join(appDir), 'CodeDaddy AI.setup-backup-20261230030303', 'codebuddy-intl');
  const inspected = C.inspectSetupBackups(appDir, { profileId: 'codebuddy-intl', includeSize: true });
  assert.equal(inspected.length, 1);
  assert.equal(inspected[0].reason, 'reparse-point');
  assert.equal(inspected[0].eligible, false);
  const result = await C.cleanupSetupBackups({ appDir, dataDir, profileId: 'codebuddy-intl', sleep: async () => {} });
  assert.equal(result.scanned, 1);
  assert.equal(result.removed.length, 0);
  assert.equal(result.failed.length, 0);
  assert.equal(fs.existsSync(external + path.sep + 'keep.txt'), true);
  assert.equal(C.readCleanupMarker(dataDir).removed.length, 0);
});

test('只读文件可清除属性后删除，删除失败按 3 次 × 300ms 有界重试且不写幂等标记', async (t) => {
  const dir = tempDir(t);
  const appDir = path.join(dir, 'WorkDaddy CN');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(appDir, { recursive: true });
  const backup = makeBackup(dir, 'WorkDaddy CN.setup-backup-20261230111111', 'workbuddy-cn', ['docs/notes.txt', 'readonly.txt']);
  fs.chmodSync(path.join(backup, 'readonly.txt'), 0o444);
  const delays = [];
  const ok = await C.removeSetupBackupDir(backup, { sleep: async (ms) => delays.push(ms) });
  assert.equal(ok.removed, true);
  assert.equal(ok.attempts, 1);
  assert.equal(delays.length, 0);

  const retryBackup = makeBackup(dir, 'WorkDaddy CN.setup-backup-20261230111212', 'workbuddy-cn', ['a.txt']);
  const retryDelays = [];
  let rmCalls = 0;
  const retried = await C.removeSetupBackupDir(retryBackup, {
    sleep: async (ms) => retryDelays.push(ms),
    // 前两次失败，第三次成功。
    rmSync: (...args) => {
      rmCalls++;
      if (rmCalls < 3) throw new Error('EBUSY');
      return fs.rmSync(...args);
    },
  });
  assert.equal(retried.removed, true);
  assert.equal(retried.attempts, 3);
  assert.equal(rmCalls, 3);
  assert.deepEqual(retryDelays, [300, 300]);

  const stuckBackup = makeBackup(dir, 'WorkDaddy CN.setup-backup-20261230111313', 'workbuddy-cn', ['busy.txt']);
  const failed = await C.cleanupSetupBackups({
    appDir, dataDir, profileId: 'workbuddy-cn', sleep: async () => {},
    rmSync: () => { throw new Error('EBUSY'); },
  });
  assert.equal(failed.failed.length, 1);
  assert.equal(failed.markerWritten, false);
  assert.equal(C.readCleanupMarker(dataDir), null);
  assert.equal(fs.existsSync(stuckBackup), true);
});

test('活跃回滚点排除 + 幂等标记 + 重复执行不重复删除', async (t) => {
  const dir = tempDir(t);
  const appDir = path.join(dir, 'WorkDaddy-AI');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(appDir, { recursive: true });
  const active = makeBackup(dir, 'WorkDaddy-AI.setup-backup-20261230222222', 'workbuddy-ai');
  const older = makeBackup(dir, 'WorkDaddy-AI.setup-backup-20261230111111', 'workbuddy-ai');
  const options = { appDir, dataDir, profileId: 'workbuddy-ai', activeBackupDir: active, sleep: async () => {} };
  const first = await C.cleanupSetupBackups(options);
  assert.equal(first.scanned, 2);
  assert.deepEqual(Array.from(first.removed, (item) => item.name), [path.basename(older)]);
  assert.equal(first.kept[0].reason, 'active-rollback');
  assert.equal(first.markerWritten, true);
  assert.equal(fs.existsSync(active), true);
  assert.equal(fs.existsSync(older), false);
  const marker = C.readCleanupMarker(dataDir);
  assert.equal(marker.appDir, appDir);
  assert.equal(marker.profileId, 'workbuddy-ai');
  assert.deepEqual(marker.removed, [path.basename(older)]);
  const second = await C.cleanupSetupBackups(options);
  assert.equal(second.removed.length, 0);
  assert.equal(second.markerWritten, true);
  assert.equal(fs.existsSync(active), true);
});

test('apply-update 活跃回滚点 .old / .old-runtime / .old-delta 计入保留且不删除', async (t) => {
  const dir = tempDir(t);
  const appDir = path.join(dir, 'WorkDaddy');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(appDir, { recursive: true });
  const active = makeBackup(dir, 'WorkDaddy.old', 'workbuddy-cn');
  const runtimeBackup = makeBackup(dir, 'WorkDaddy.old-runtime', 'workbuddy-cn');
  const oldBackup = makeBackup(dir, 'WorkDaddy.old-20261230010101', 'workbuddy-cn');
  const inspected = C.inspectSetupBackups(appDir, { profileId: 'workbuddy-cn' });
  assert.deepEqual(Array.from(inspected.filter((item) => item.reason === 'active-rollback').map((item) => item.name).sort()), ['WorkDaddy.old', 'WorkDaddy.old-runtime']);
  const result = await C.cleanupSetupBackups({ appDir, dataDir, profileId: 'workbuddy-cn', sleep: async () => {} });
  assert.deepEqual(Array.from(result.removed, (item) => item.name), [path.basename(oldBackup)]);
  assert.equal(fs.existsSync(active), true);
  assert.equal(fs.existsSync(runtimeBackup), true);
});

test('多产品目录名含空格 + profile-id 校验一致才删除', async (t) => {
  const dir = tempDir(t);
  const appDir = path.join(dir, 'CodeDaddy CN');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(appDir, { recursive: true });
  const matching = makeBackup(dir, 'CodeDaddy CN.setup-backup-20261230101010', 'codebuddy-cn');
  const mismatched = makeBackup(dir, 'CodeDaddy CN.old-20261230102020', 'workbuddy-cn');
  const noProfile = makeBackup(dir, 'CodeDaddy CN.setup-failed-20261230103030', null);
  const result = await C.cleanupSetupBackups({ appDir, dataDir, profileId: 'codebuddy-cn', sleep: async () => {} });
  assert.equal(result.scanned, 3);
  assert.deepEqual(Array.from(result.removed, (item) => item.name), [path.basename(noProfile), path.basename(matching)]);
  assert.equal(result.kept[0].reason, 'profile-mismatch');
  assert.equal(fs.existsSync(mismatched), true);
  assert.equal(fs.existsSync(matching), false);
  assert.equal(fs.existsSync(noProfile), false);
  assert.equal(C.checkBackupProfile(mismatched, 'codebuddy-cn').ok, false);
  assert.equal(C.checkBackupProfile(matching, 'codebuddy-cn').profile, null);
});

test('CLI 支持 --dry-run 与 --json 并输出可解析结果', (t) => {
  const dir = tempDir(t);
  const appDir = path.join(dir, 'WorkDaddy CN');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(appDir, { recursive: true });
  const backup = makeBackup(dir, 'WorkDaddy CN.setup-backup-20261230121212', 'workbuddy-cn');
  const run = (flag) => spawnSync(process.execPath, [
    sourcePath, '--app-dir', appDir, '--data-dir', dataDir, '--profile', 'workbuddy-cn', '--json',
    ...(flag ? [flag] : []),
  ], { encoding: 'utf8', timeout: 15000 });
  const dry = run('--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).kept[0].reason, 'dry-run');
  assert.equal(fs.existsSync(backup), true);
  const real = run();
  assert.equal(real.status, 0, real.stderr);
  assert.equal(JSON.parse(real.stdout).removed.length, 1);
  assert.equal(fs.existsSync(backup), false);
  assert.equal(fs.existsSync(path.join(dataDir, 'update', 'setup-backup-cleanup.json')), true);
});
