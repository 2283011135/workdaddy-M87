'use strict';
// 会话删除延迟清理队列与孤儿 editor-sdk 目录回收的行为锁。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  createSessionDeleteCleanupQueue,
  createSessionSoftDeleteQueue,
  cleanupOrphanEditorSdkDirs,
  CLEANUP_FILE,
  SOFT_DELETE_FILE,
  ORPHAN_WORKSPACE_BACKUP_DIR,
} = require('../session-delete-cleanup.js');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-cleanup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function queue(t, dir, over = {}) {
  const q = createSessionDeleteCleanupQueue({ dataDir: dir, retryDelayMs: 60000, log: () => {}, ...over });
  t.after(() => q.stop());
  return q;
}

const readEntries = (dir) => JSON.parse(fs.readFileSync(path.join(dir, CLEANUP_FILE), 'utf8')).entries;

test('队列：入队落盘去重，非法 id 拒绝，重启恢复，损坏文件不阻塞启动', async (t) => {
  const dir = tempDir(t);
  const q = queue(t, dir);
  assert.equal(q.enqueue('sess-1234'), true);
  assert.equal(q.enqueue('sess-1234'), false, '重复入队不重复记');
  assert.deepEqual([q.enqueue('../evil'), q.enqueue('')], [false, false], '拒绝路径穿越与空 id');
  assert.deepEqual(readEntries(dir).map((entry) => entry.id), ['sess-1234']);
  assert.deepEqual(queue(t, dir).pendingIds(), ['sess-1234'], '重启后从落盘文件恢复');

  const brokenDir = tempDir(t);
  fs.writeFileSync(path.join(brokenDir, CLEANUP_FILE), '{broken');
  const logs = [];
  const broken = queue(t, brokenDir, { log: (line) => logs.push(line), isAlive: async () => false, removeFiles: async () => {} });
  assert.equal((await broken.flush()).remaining, 0);
  assert.ok(logs.some((line) => /损坏/.test(line)));
});

test('队列：清理失败保留重试，成功移除；会话仍存在或 isAlive 失败时不误删', async (t) => {
  const dir = tempDir(t);
  const attempts = [];
  let locked = true;
  const q = queue(t, dir, {
    isAlive: async () => false,
    removeFiles: async (id) => {
      attempts.push(id);
      if (id === 'sess-locked' && locked) { const error = new Error('file busy'); error.code = 'EBUSY'; throw error; }
    },
  });
  q.enqueue('sess-locked');
  q.enqueue('sess-free');
  const first = await q.flush();
  assert.deepEqual([first.cleaned, first.remaining, q.pendingIds()], [1, 1, ['sess-locked']]);
  assert.deepEqual(readEntries(dir).map((entry) => entry.id), ['sess-locked']);
  assert.deepEqual(attempts, ['sess-locked', 'sess-free']);
  locked = false;
  const second = await q.flush();
  assert.deepEqual([second.cleaned, second.remaining, q.pendingIds(), readEntries(dir)], [1, 0, [], []]);

  const keepDir = tempDir(t);
  let removed = 0;
  const keep = queue(t, keepDir, { isAlive: async (id) => id === 'sess-restored', removeFiles: async () => { removed += 1; } });
  keep.enqueue('sess-restored');
  const kept = await keep.flush();
  assert.deepEqual([kept.cleaned, kept.remaining, removed], [0, 0, 0], '会话活着时不能删正文');

  const errorDir = tempDir(t);
  let errorRemoved = 0;
  const errored = queue(t, errorDir, { isAlive: async () => { throw new Error('db locked'); }, removeFiles: async () => { errorRemoved += 1; } });
  errored.enqueue('sess-keep');
  const failed = await errored.flush();
  assert.deepEqual([failed.remaining, errorRemoved, errored.pendingIds()], [1, 0, ['sess-keep']], 'isAlive 查询失败按存在处理');
});

test('队列：start 恢复上次残留并清理', async (t) => {
  const dir = tempDir(t);
  const seed = queue(t, dir);
  seed.enqueue('sess-restart');
  seed.stop();
  const removed = [];
  const q = queue(t, dir, { isAlive: async () => false, removeFiles: async (id) => { removed.push(id); } });
  assert.deepEqual([(await q.start()).cleaned, removed, q.pendingIds()], [1, ['sess-restart'], []]);
});

test('队列：入队后 1 秒首次快清理，成功后回调刷新统计；仍占用则退回常规退避', async (t) => {
  const dir = tempDir(t);
  let attempts = 0;
  const cleanedCalls = [];
  const q = queue(t, dir, {
    isAlive: async () => false,
    removeFiles: async () => { attempts += 1; },
    onCleaned: (count) => cleanedCalls.push(count),
  });
  q.enqueue('sess-fast');
  // 常规退避是 60 秒；首次只等 1 秒，不必让残留文件挂到下一次慢重试。
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(attempts, 1, '1 秒内自动尝试清理');
  assert.deepEqual([q.pendingIds(), cleanedCalls], [[], [1]], '清理完成后回调一次并出队');

  const lockedDir = tempDir(t);
  let lockedAttempts = 0;
  const locked = queue(t, lockedDir, {
    isAlive: async () => false,
    removeFiles: async () => {
      lockedAttempts += 1;
      const error = new Error('file busy'); error.code = 'EBUSY'; throw error;
    },
  });
  locked.enqueue('sess-locked-fast');
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(lockedAttempts, 1, '仍被占用时只快试一次');
  assert.deepEqual(locked.pendingIds(), ['sess-locked-fast'], '保留条目等常规退避重试');
});

const readSoftEntries = (dir) => JSON.parse(fs.readFileSync(path.join(dir, SOFT_DELETE_FILE), 'utf8')).entries;

test('软删队列：入队落盘去重，未到期不硬删，到期只收仍处删除态的行', async (t) => {
  const dir = tempDir(t);
  const finalized = [];
  const logs = [];
  const q = createSessionSoftDeleteQueue({
    dataDir: dir, delayMs: 60000, log: (line) => logs.push(line),
    finalize: async (ids) => { finalized.push(ids); return ids.length; },
  });
  t.after(() => q.stop());
  assert.equal(q.enqueue(['sess-1', 'sess-2', 'sess-1', '../evil', '']), 2);
  assert.equal(q.enqueue(['sess-2']), 0, '重复入队不重复排期');
  assert.deepEqual(q.pendingIds(), ['sess-1', 'sess-2']);
  assert.deepEqual(readSoftEntries(dir).map((entry) => entry.id), ['sess-1', 'sess-2']);
  assert.deepEqual([(await q.flush()).finalized, finalized], [0, []], '宽限期内不动行');

  const due = await q.flush(Date.now() + 120000);
  assert.deepEqual([due.finalized, finalized, q.pendingIds(), readSoftEntries(dir)], [2, [['sess-1', 'sess-2']], [], []]);

  const brokenDir = tempDir(t);
  const brokenLogs = [];
  const broken = createSessionSoftDeleteQueue({ dataDir: brokenDir, delayMs: 60000, log: (line) => brokenLogs.push(line) });
  t.after(() => broken.stop());
  fs.writeFileSync(path.join(brokenDir, SOFT_DELETE_FILE), '{broken');
  assert.deepEqual(broken.pendingIds(), [], '损坏文件不阻塞启动');
  assert.ok(brokenLogs.some((line) => /损坏/.test(line)));
});

test('软删队列：写库失败保留条目稍后重试，重启恢复定时器自动到期', async (t) => {
  const dir = tempDir(t);
  const finalized = [];
  let fail = true;
  const q = createSessionSoftDeleteQueue({
    dataDir: dir, delayMs: 30,
    finalize: async (ids) => {
      if (fail) { fail = false; throw new Error('db busy'); }
      finalized.push(ids);
      return ids.length;
    },
  });
  t.after(() => q.stop());
  q.enqueue('sess-retry');
  await assert.rejects(() => q.flush(Date.now() + 1000), /db busy/);
  assert.deepEqual(q.pendingIds(), ['sess-retry'], '失败不丢硬删任务');
  assert.deepEqual([(await q.flush(Date.now() + 1000)).finalized, finalized], [1, [['sess-retry']]]);

  const restartDir = tempDir(t);
  fs.writeFileSync(path.join(restartDir, SOFT_DELETE_FILE),
    JSON.stringify({ version: 1, entries: [{ id: 'sess-restart', at: Date.now() - 1000 }] }));
  const due = [];
  const resumed = createSessionSoftDeleteQueue({ dataDir: restartDir, delayMs: 100, finalize: async (ids) => { due.push(...ids); return ids.length; } });
  t.after(() => resumed.stop());
  assert.deepEqual([(await resumed.start()).finalized, due, resumed.pendingIds()], [1, ['sess-restart'], []]);
});

function writeDir(sessionsRoot, name, files = {}, mtime) {
  const dir = path.join(sessionsRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(dir, file);
    fs.writeFileSync(target, content);
    if (mtime) fs.utimesSync(target, mtime, mtime);
  }
  if (mtime) fs.utimesSync(dir, mtime, mtime);
  return dir;
}

function workspace(t) {
  const wbHome = tempDir(t);
  const dataDir = tempDir(t);
  const sessionsRoot = path.join(wbHome, 'workspace', 'sessions');
  fs.mkdirSync(sessionsRoot, { recursive: true });
  return { wbHome, dataDir, sessionsRoot };
}

function runCleanup({ wbHome, dataDir }, extra = {}) {
  return cleanupOrphanEditorSdkDirs({
    wbHome, dataDir, now: Date.now(), liveSessionIds: new Set(['sess-1']),
    isProcessAlive: () => false, log: () => {}, ...extra,
  });
}

test('孤儿目录：只回收不在会话库且超期的 editor-sdk，空目录删除，非空移入备份区', (t) => {
  const { wbHome, dataDir, sessionsRoot } = workspace(t);
  const now = Date.now();
  const old = new Date(now - 8 * 86400000);
  const recent = new Date(now - 60 * 1000);
  writeDir(sessionsRoot, 'editor-sdk-100-abcdef12', {}, old);
  writeDir(sessionsRoot, 'editor-sdk-200-abcdef12', { 'state.json': '{}' }, old);
  writeDir(sessionsRoot, 'editor-sdk-300-abcdef12', { 'state.json': '{}' }, recent);
  writeDir(sessionsRoot, 'editor-sdk-400-abcdef12', {}, old);
  writeDir(sessionsRoot, 'sess-regular', {}, old);
  writeDir(sessionsRoot, 'editor-sdk-bad-name', {}, old);
  const result = runCleanup({ wbHome, dataDir }, { now, liveSessionIds: new Set(['editor-sdk-400-abcdef12']) });
  assert.deepEqual([result.scanned, result.removed, result.archived, result.skipped], [4, 1, 1, 2]);
  const kept = ['editor-sdk-100-abcdef12', 'editor-sdk-200-abcdef12', 'editor-sdk-300-abcdef12', 'editor-sdk-400-abcdef12', 'sess-regular', 'editor-sdk-bad-name']
    .filter((name) => fs.existsSync(path.join(sessionsRoot, name)));
  assert.deepEqual(kept, ['editor-sdk-300-abcdef12', 'editor-sdk-400-abcdef12', 'sess-regular', 'editor-sdk-bad-name']);
  const runs = fs.readdirSync(path.join(dataDir, ORPHAN_WORKSPACE_BACKUP_DIR));
  assert.equal(runs.length, 1);
  assert.equal(fs.existsSync(path.join(dataDir, ORPHAN_WORKSPACE_BACKUP_DIR, runs[0], 'editor-sdk-200-abcdef12', 'state.json')), true, '非空目录可在备份区回放');
});

test('孤儿目录：拿不到会话库内容或工作区不存在时绝不删除', (t) => {
  const { wbHome, dataDir, sessionsRoot } = workspace(t);
  const now = Date.now();
  const target = writeDir(sessionsRoot, 'editor-sdk-123-abcdef12', {}, new Date(now - 8 * 86400000));
  assert.equal(cleanupOrphanEditorSdkDirs({ wbHome, dataDir, now, log: () => {} }).removed, 0);
  assert.equal(cleanupOrphanEditorSdkDirs({ wbHome, dataDir, now, liveSessionIds: 'sess-1', isProcessAlive: () => false, log: () => {} }).removed, 0);
  assert.equal(fs.existsSync(target), true, '无法确认会话库时必须保持原样');
  assert.equal(cleanupOrphanEditorSdkDirs({ wbHome: path.join(wbHome, 'missing'), dataDir, now, liveSessionIds: new Set(['x']), log: () => {} }).removed, 0);
});

test('孤儿目录：pid 存活跳过，仅空子目录走备份，过期备份批次清理', (t) => {
  const { wbHome, dataDir, sessionsRoot } = workspace(t);
  const now = Date.now();
  const old = new Date(now - 8 * 86400000);
  const aliveDir = writeDir(sessionsRoot, 'editor-sdk-777-abcdef12', {}, old);
  const nested = path.join(sessionsRoot, 'editor-sdk-888-abcdef12');
  fs.mkdirSync(path.join(nested, 'nested'), { recursive: true });
  fs.utimesSync(path.join(nested, 'nested'), old, old);
  fs.utimesSync(nested, old, old);
  const result = runCleanup({ wbHome, dataDir }, { now, isProcessAlive: (pid) => pid === 777 });
  assert.deepEqual([result.removed, result.archived, result.skipped, result.errors], [0, 1, 1, 0]);
  assert.deepEqual([fs.existsSync(aliveDir), fs.existsSync(nested)], [true, false]);
  const runs = fs.readdirSync(path.join(dataDir, ORPHAN_WORKSPACE_BACKUP_DIR));
  assert.equal(fs.existsSync(path.join(dataDir, ORPHAN_WORKSPACE_BACKUP_DIR, runs[0], 'editor-sdk-888-abcdef12', 'nested')), true);

  const backupRoot = path.join(dataDir, ORPHAN_WORKSPACE_BACKUP_DIR);
  const expiredRun = path.join(backupRoot, '2026-01-01T00-00-00-000Z');
  const freshRun = path.join(backupRoot, '2026-12-22T00-00-00-000Z');
  fs.mkdirSync(expiredRun, { recursive: true });
  fs.mkdirSync(freshRun, { recursive: true });
  fs.utimesSync(expiredRun, old, old);
  const fresh = new Date(now - 86400000);
  fs.utimesSync(freshRun, fresh, fresh);
  runCleanup({ wbHome, dataDir }, { now });
  assert.deepEqual([fs.existsSync(expiredRun), fs.existsSync(freshRun)], [false, true]);
});

test('孤儿目录：符号链接目录不回收，备份区是链接时拒绝写入', (t) => {
  const { wbHome, dataDir, sessionsRoot } = workspace(t);
  const outside = tempDir(t);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'do not touch');
  const link = path.join(sessionsRoot, 'editor-sdk-500-abcdef12');
  try { fs.symlinkSync(outside, link, 'junction'); } catch (error) { t.skip('当前环境无法创建目录链接: ' + error.message); return; }
  const old = new Date(Date.now() - 8 * 86400000);
  try { fs.utimesSync(link, old, old); } catch (_) {}
  const result = runCleanup({ wbHome, dataDir });
  assert.deepEqual([result.removed, result.archived, fs.existsSync(link)], [0, 0, true]);
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'do not touch');

  const second = workspace(t);
  const outside2 = tempDir(t);
  const backupRoot = path.join(second.dataDir, ORPHAN_WORKSPACE_BACKUP_DIR);
  try { fs.symlinkSync(outside2, backupRoot, 'junction'); } catch (error) { t.skip('无法创建备份区链接: ' + error.message); return; }
  const target = writeDir(second.sessionsRoot, 'editor-sdk-900-abcdef12', { 'state.json': '{}' }, old);
  const blocked = runCleanup(second);
  assert.deepEqual([blocked.archived, blocked.errors, fs.existsSync(target)], [0, 1, true]);
  assert.deepEqual(fs.readdirSync(outside2), []);
});
