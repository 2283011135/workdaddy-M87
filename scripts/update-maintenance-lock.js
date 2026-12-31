'use strict';
// 更新维护期锁：apply-update.ps1 在进入 stop 前写入，Go 原生启动器、win-launcher、
// watchdog、daemon 共用同一判定，避免更新替换安装目录期间重新拉起进程占用文件句柄。
// 与 windows-native/main.go、apply-update.ps1 的 maintenanceLockActive 保持同一 schema。
const fs = require('node:fs');
const path = require('node:path');

const MAINTENANCE_LOCK_NAME = '.maintenance-lock';
const MAINTENANCE_LOCK_MAX_AGE_MS = 15 * 60 * 1000;
const MAINTENANCE_LOCK_STALE_AFTER_DEADLINE_MS = 10 * 60 * 1000;
// 死 PID 接管与恢复入口的宽限：不再受 15 分钟 created-at 限制，改由 lock.deadlineAt
// 或 30 分钟恢复窗上限约束，避免更新中断后安装目录长期无法被启动器接管恢复。
const RECOVERY_LOCK_GRACE_MS = 30 * 60 * 1000;
const RECOVER_ONLY_TIMEOUT_MS = 180 * 1000;
const RECOVER_ONLY_POLL_MS = 500;
const UPDATE_PLAN_NAME = 'update-plan.json';
const UPDATE_BACKUP_DIR_NAMES = ['.old-delta', '.old-runtime', '.old'];
const MAINTENANCE_PLAN_ACTIVE_STATES = new Set(['armed', 'downloading', 'applying', 'advancing']);

const MANUAL_RECOVERY_MESSAGE = '上次更新未完成 已保留恢复所需文件。请手动运行安装包完成恢复。';
const MANUAL_RECOVERY_WITHOUT_BACKUP_MESSAGE = '上次更新中断且没有可用备份。请手动运行安装包完成恢复。';
const MANUAL_RECOVERY_UNSUPPORTED_MESSAGE = '检测到未完成的更新备份 当前更新脚本不支持自动恢复。请手动运行安装包完成恢复。';
const MANUAL_RECOVERY_FAILED_MESSAGE = '自动恢复未完成 已保留更新备份。请手动运行安装包完成恢复 或查看 update 目录下的 apply.log。';

function maintenanceLockPath(dataDir) {
  return path.join(dataDir, 'update', MAINTENANCE_LOCK_NAME);
}

function isMaintenancePidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
}

function readMaintenanceLock(dataDir) {
  const lockPath = maintenanceLockPath(dataDir);
  let stat;
  let raw;
  try {
    stat = fs.statSync(lockPath);
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    // 锁存在但读不到时短时 fail-closed，与 Go 的 15 分钟 mtime 兜底一致，
    // 避免权限异常把四产品 watchdog/daemon 永久挡在启动门外；连 stat 也失败时
    // 以当前时间为 mtime 起点，保证先阻塞 15 分钟而不是当成 1970 年的陈旧残留放行。
    return { unreadable: true, active: true, path: lockPath, mtimeMs: stat ? stat.mtimeMs : Date.now() };
  }
  let lock;
  try {
    lock = JSON.parse(raw);
  } catch (_) {
    // 半写锁：在短时窗口内 fail-closed，超龄视为历史残留。
    const fresh = Date.now() - stat.mtimeMs < MAINTENANCE_LOCK_MAX_AGE_MS;
    return { unreadable: false, active: fresh, path: lockPath, lock: null };
  }
  return { unreadable: false, active: false, path: lockPath, lock: lock && typeof lock === 'object' ? lock : null };
}

function isMaintenanceActive(dataDir, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const info = readMaintenanceLock(dataDir);
  if (!info) return false;
  if (info.unreadable) return now - info.mtimeMs < MAINTENANCE_LOCK_MAX_AGE_MS;
  const lock = info.lock;
  if (!lock) return info.active;
  if (options.profile && lock.profile && lock.profile !== options.profile) return false;
  const deadline = Date.parse(lock.deadlineAt);
  if (Number.isFinite(deadline) && now > deadline + MAINTENANCE_LOCK_STALE_AFTER_DEADLINE_MS) return false;
  if (isMaintenancePidAlive(lock.pid)) return true;
  const createdAt = Date.parse(lock.createdAt);
  if (Number.isFinite(createdAt) && now - createdAt < MAINTENANCE_LOCK_MAX_AGE_MS) return true;
  return false;
}

function acquireMaintenanceLock(dataDir, options = {}) {
  const lockPath = maintenanceLockPath(dataDir);
  const dir = path.dirname(lockPath);
  fs.mkdirSync(dir, { recursive: true });
  const attemptId = String(options.attemptId || 'unknown');
  const now = Date.now();
  const existing = readMaintenanceLock(dataDir);
  if (existing && isMaintenanceActive(dataDir, { now, profile: options.profile })) {
    if (existing.lock && existing.lock.attemptId === attemptId) return false;
    throw new Error('更新维护锁已由另一安装流程持有');
  }
  const lock = {
    attemptId,
    pid: Number.isInteger(options.pid) ? options.pid : process.pid,
    stage: options.stage || 'stop',
    profile: options.profile || '',
    createdAt: new Date(now).toISOString(),
    deadlineAt: options.deadlineAt || new Date(now + 30 * 60 * 1000).toISOString(),
  };
  const temp = lockPath + '.tmp.' + process.pid;
  fs.writeFileSync(temp, JSON.stringify(lock), 'utf8');
  try {
    fs.renameSync(temp, lockPath);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch (_) {}
    throw error;
  }
  return true;
}

function releaseMaintenanceLock(dataDir, attemptId) {
  const info = readMaintenanceLock(dataDir);
  if (!info || info.unreadable) return false;
  if (attemptId && info.lock && info.lock.attemptId && info.lock.attemptId !== attemptId) return false;
  try {
    fs.unlinkSync(info.path);
    return true;
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    return false;
  }
}

function updateDir(dataDir) {
  return path.join(dataDir, 'update');
}

function updatePlanPath(dataDir) {
  return path.join(updateDir(dataDir), UPDATE_PLAN_NAME);
}

function applyLogPath(dataDir) {
  return path.join(updateDir(dataDir), 'apply.log');
}

function readTextSafe(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  } catch (_) {
    return '';
  }
}

function readUpdatePlan(dataDir) {
  try {
    const plan = JSON.parse(readTextSafe(updatePlanPath(dataDir)));
    return plan && typeof plan === 'object' && !Array.isArray(plan) ? plan : null;
  } catch (_) {
    return null;
  }
}

function planNeedsRecovery(plan) {
  return Boolean(plan && typeof plan === 'object' && String(plan.state || '').trim() === 'applying');
}

function isMaintenancePlanActive(plan) {
  return Boolean(plan && typeof plan === 'object' && MAINTENANCE_PLAN_ACTIVE_STATES.has(String(plan.state || '').trim()));
}

function updateBackupExists(appDir) {
  if (!appDir) return false;
  for (const name of UPDATE_BACKUP_DIR_NAMES) {
    try {
      if (fs.existsSync(path.join(appDir, name))) return true;
    } catch (_) {}
  }
  return false;
}

// 能力探测与 update-service.js 的 windowsApplyScriptCapabilities 保持同一契约：
// 新脚本在文件内声明 $WbsApplyCapabilities 并含 recoverOnly 与 $RecoverOnly 参数。
function applyScriptSupportsRecoverOnly(source) {
  const text = String(source == null ? '' : source);
  const marker = /\$WbsApplyCapabilities\s*=\s*(['"])([^'"]*)\1/.exec(text);
  if (!marker) return false;
  const declared = marker[2].split(',').map((item) => item.trim()).filter(Boolean);
  return declared.includes('recoverOnly') && /\$RecoverOnly\b/.test(text);
}

function normalizeRecoveryLock(lock) {
  if (!lock || typeof lock !== 'object') return null;
  if (lock.unreadable === true) return null;
  if (Object.prototype.hasOwnProperty.call(lock, 'lock')) {
    return lock.lock && typeof lock.lock === 'object' ? lock.lock : null;
  }
  if (lock.active === true && lock.pid === undefined) return null;
  return lock;
}

// 死 PID 维护锁的可接管恢复判定：只有锁内 PID 已死、计划明确处于 applying 且存在备份目录、
// attemptId 一致（plan.attemptId 为空时兼容）、且未超出恢复宽限时才允许恢复入口接管。
// 半写/不可解析锁由 normalizeRecoveryLock 返回 null 保持 fail-closed。
function canRecoverMaintenanceLock(options = {}) {
  const lock = normalizeRecoveryLock(options.lock);
  if (!lock) return false;
  if (!Number.isInteger(lock.pid) || lock.pid <= 0) return false;
  if (options.pidAlive !== false) return false;
  const plan = options.plan;
  if (!planNeedsRecovery(plan)) return false;
  if (!options.backupExists) return false;
  const planAttempt = String(plan.attemptId || '').trim();
  const lockAttempt = String(lock.attemptId || '').trim();
  if (planAttempt && lockAttempt && planAttempt !== lockAttempt) return false;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const windowMs = Number.isFinite(options.recoveryWindowMs) && options.recoveryWindowMs > 0
    ? options.recoveryWindowMs
    : RECOVERY_LOCK_GRACE_MS;
  const deadline = Date.parse(String(lock.deadlineAt || ''));
  if (Number.isFinite(deadline)) return now <= deadline + windowMs;
  const created = Date.parse(String(lock.createdAt || ''));
  if (!Number.isFinite(created)) return false;
  return now - created <= windowMs;
}

function extractReceiptJson(line) {
  const start = line.indexOf('{');
  const end = line.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(line.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 解析 apply.log 中同一 attemptId 的最后一条回执（ATTEMPT/FINAL/ROLLBACK JSON 或 done 行）。
function parseApplyReceiptState(text, attemptId) {
  const expected = String(attemptId || '').trim();
  const result = { terminal: '', outcome: '', sawAttempt: false, hasReceipt: false, lastReceipt: null };
  if (!expected) return result;
  const doneRe = new RegExp('(?:^|\\s)done\\s+attempt=' + escapeRegExp(expected) + '(?:\\s|$)');
  for (const rawLine of String(text == null ? '' : text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const receipt = extractReceiptJson(line);
    if (receipt) {
      if (String(receipt.attemptId || '') !== expected) continue;
      result.lastReceipt = receipt;
      result.hasReceipt = true;
      if (typeof receipt.status === 'string' && receipt.status) result.sawAttempt = true;
      continue;
    }
    if (doneRe.test(line)) {
      result.lastReceipt = { attemptId: expected, status: 'done' };
      result.hasReceipt = true;
      result.sawAttempt = true;
    }
  }
  const last = result.lastReceipt;
  if (!last) return result;
  if (last.kind === 'final') {
    if (last.outcome === 'restored') result.terminal = 'restored';
    else if (last.outcome === 'unmodified') result.terminal = 'unmodified';
    else result.terminal = 'manualRequired';
  } else if (last.kind === 'rollback') {
    if (last.rollbackSucceeded !== true) result.terminal = 'manualRequired';
  } else if (last.status === 'done') {
    result.terminal = 'done';
  } else if (last.status === 'error') {
    result.terminal = (last.manualRequired === true || last.rollbackSucceeded !== true) ? 'manualRequired' : 'restored';
  }
  result.outcome = result.terminal;
  return result;
}

function readApplyReceiptState(logPath, attemptId) {
  return parseApplyReceiptState(readTextSafe(logPath), attemptId);
}

// 启动前统一判定：返回 start（可继续启动）、block（维护期不启动）、recover（需能力为真时触发
// -RecoverOnly）、manual（提示手动运行安装包后退出）。capability 为假时绝不进入 recover。
function evaluateMaintenanceStartup(options = {}) {
  const dataDir = options.dataDir;
  const appDir = options.appDir;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const info = readMaintenanceLock(dataDir);
  if (!info) return { action: 'start', reason: 'no-lock' };
  if (info.unreadable) {
    if (now - info.mtimeMs < MAINTENANCE_LOCK_MAX_AGE_MS) return { action: 'block', reason: 'unreadable-lock' };
    return { action: 'start', reason: 'stale-unreadable-lock', releaseLock: true };
  }
  const lock = info.lock;
  if (!lock) {
    if (info.active) return { action: 'block', reason: 'partial-lock' };
    return { action: 'start', reason: 'stale-partial-lock', releaseLock: true };
  }
  if (options.profile && lock.profile && lock.profile !== options.profile) {
    return { action: 'start', reason: 'other-profile' };
  }
  const alive = options.pidAlive === undefined ? isMaintenancePidAlive(lock.pid) : Boolean(options.pidAlive);
  const deadline = Date.parse(String(lock.deadlineAt || ''));
  if (Number.isFinite(deadline) && now > deadline + MAINTENANCE_LOCK_STALE_AFTER_DEADLINE_MS) {
    return { action: 'start', reason: 'hard-expired-lock', lock, releaseLock: !alive };
  }
  if (alive) return { action: 'block', reason: 'active-lock', lock };
  const plan = readUpdatePlan(dataDir);
  if (!planNeedsRecovery(plan)) {
    return { action: 'start', reason: 'dead-lock-takeover', lock, plan, releaseLock: true };
  }
  const planAttempt = String(plan.attemptId || '').trim();
  const lockAttempt = String(lock.attemptId || '').trim();
  const receiptAttempt = planAttempt || lockAttempt;
  const receipt = readApplyReceiptState(applyLogPath(dataDir), receiptAttempt);
  const backupExists = updateBackupExists(appDir);
  if (receipt.terminal === 'restored' || receipt.terminal === 'done' || receipt.terminal === 'unmodified') {
    return { action: 'start', reason: 'receipt-terminal-success', lock, plan, releaseLock: true };
  }
  if (receipt.terminal === 'manualRequired') {
    return { action: 'manual', reason: 'receipt-manual-required', message: MANUAL_RECOVERY_MESSAGE, lock, plan, attemptId: receiptAttempt, backupExists };
  }
  if (!backupExists) {
    if (!receipt.sawAttempt || !planAttempt) {
      return { action: 'start', reason: 'unmodified-no-backup', lock, plan, releaseLock: true };
    }
    return { action: 'manual', reason: 'interrupted-without-backup', message: MANUAL_RECOVERY_WITHOUT_BACKUP_MESSAGE, lock, plan, attemptId: receiptAttempt, backupExists };
  }
  if (planAttempt && lockAttempt && planAttempt !== lockAttempt) {
    return { action: 'manual', reason: 'attempt-mismatch', message: MANUAL_RECOVERY_MESSAGE, lock, plan, attemptId: receiptAttempt, backupExists };
  }
  if (!receiptAttempt) {
    return { action: 'manual', reason: 'missing-attempt', message: MANUAL_RECOVERY_MESSAGE, lock, plan, backupExists };
  }
  if (!canRecoverMaintenanceLock({
    lock, pidAlive: false, plan, backupExists: true, now, recoveryWindowMs: options.recoveryWindowMs,
  })) {
    return { action: 'manual', reason: 'recovery-window-ineligible', message: MANUAL_RECOVERY_MESSAGE, lock, plan, attemptId: receiptAttempt, backupExists };
  }
  const scriptPath = path.join(appDir || '', 'scripts', 'apply-update.ps1');
  const capability = applyScriptSupportsRecoverOnly(readTextSafe(scriptPath));
  if (!capability) {
    return { action: 'manual', reason: 'recover-only-unsupported', message: MANUAL_RECOVERY_UNSUPPORTED_MESSAGE, lock, plan, attemptId: receiptAttempt, backupExists, capability: false };
  }
  return {
    action: 'recover',
    reason: 'dead-lock-recovery',
    lock,
    plan,
    attemptId: receiptAttempt,
    backupExists,
    capability: true,
    scriptPath,
    applyLogPath: applyLogPath(dataDir),
    deadlineAt: String(lock.deadlineAt || plan.deadlineAt || ''),
  };
}

module.exports = {
  MAINTENANCE_LOCK_NAME,
  MAINTENANCE_LOCK_MAX_AGE_MS,
  MAINTENANCE_LOCK_STALE_AFTER_DEADLINE_MS,
  RECOVERY_LOCK_GRACE_MS,
  RECOVER_ONLY_TIMEOUT_MS,
  RECOVER_ONLY_POLL_MS,
  UPDATE_PLAN_NAME,
  UPDATE_BACKUP_DIR_NAMES,
  MANUAL_RECOVERY_MESSAGE,
  MANUAL_RECOVERY_WITHOUT_BACKUP_MESSAGE,
  MANUAL_RECOVERY_UNSUPPORTED_MESSAGE,
  MANUAL_RECOVERY_FAILED_MESSAGE,
  maintenanceLockPath,
  updateDir,
  updatePlanPath,
  applyLogPath,
  isMaintenancePidAlive,
  readMaintenanceLock,
  readUpdatePlan,
  planNeedsRecovery,
  isMaintenancePlanActive,
  updateBackupExists,
  applyScriptSupportsRecoverOnly,
  canRecoverMaintenanceLock,
  parseApplyReceiptState,
  readApplyReceiptState,
  evaluateMaintenanceStartup,
  isMaintenanceActive,
  acquireMaintenanceLock,
  releaseMaintenanceLock,
};
