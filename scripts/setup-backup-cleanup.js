'use strict';
// Windows 安装/更新回滚点清理：只识别本产品自己创建的严格命名整目录备份。
// 安全红线：仅扫描 appDir 直接父目录一层，拒绝 symlink/junction，校验 profile-id，
// 不碰 %APPDATA% 用户数据，也不宽通配删除 %LOCALAPPDATA%\Programs 下的其它目录。

const fs = require('node:fs');
const path = require('node:path');

const BACKUP_KINDS = ['setup-backup', 'setup-failed', 'old'];
const STAMP_PATTERN = /^\d{14}$/;
const NAME_PATTERN = /^(.+)\.(setup-backup|setup-failed|old)-(\d{14})((?:-new)*)$/;
const MARKER_RELATIVE = path.join('update', 'setup-backup-cleanup.json');
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 300;
const CLEANUP_VERSION = 1;

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function samePath(left, right) {
  const a = path.resolve(String(left || ''));
  const b = path.resolve(String(right || ''));
  return process.platform === 'win32'
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

// 严格白名单：basename(appDir) 必须逐字匹配，允许 -new 后缀避免同名碰撞。
function setupBackupNamePattern(appDir) {
  const base = path.basename(String(appDir || ''));
  if (!base || base === '.' || base === '..' || /[\\/]/.test(base)) return null;
  return new RegExp('^' + escapeRegExp(base) + '\\.(setup-backup|setup-failed|old)-\\d{14}(-new)*$');
}

function parseSetupBackupName(name, appDir) {
  const pattern = setupBackupNamePattern(appDir);
  if (!pattern || typeof name !== 'string' || !pattern.test(name)) return null;
  const match = NAME_PATTERN.exec(name);
  if (!match || match[1] !== path.basename(String(appDir)) || !BACKUP_KINDS.includes(match[2])) return null;
  if (!STAMP_PATTERN.test(match[3])) return null;
  return { kind: match[2], stamp: match[3], suffix: match[4] || '' };
}

function isSetupBackupName(name, appDir) {
  return parseSetupBackupName(name, appDir) !== null;
}

function isRealDirectory(stats) {
  return !!(stats && stats.isDirectory() && !stats.isSymbolicLink());
}

function lstatSafe(target) {
  try { return fs.lstatSync(target); } catch (_) { return null; }
}

// 备份内的 scripts/profile-id.txt 存在时必须与当前 profile 一致，防止跨产品误删。
function checkBackupProfile(backupPath, profileId) {
  const idPath = path.join(backupPath, 'scripts', 'profile-id.txt');
  const stats = lstatSafe(idPath);
  if (!stats) {
    return fs.existsSync(idPath) ? { ok: false, reason: 'profile-lstat-failed' } : { ok: true, profile: null };
  }
  if (stats.isSymbolicLink() || !stats.isFile()) return { ok: false, reason: 'profile-not-regular-file' };
  let actual;
  try { actual = fs.readFileSync(idPath, 'utf8').trim(); } catch (_) { return { ok: false, reason: 'profile-read-failed' }; }
  if (!profileId || String(profileId).trim() !== actual) return { ok: false, reason: 'profile-mismatch', profile: actual };
  return { ok: true, profile: actual };
}

function measureTreeBytes(dir) {
  let total = 0;
  const walk = (current) => {
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      const child = path.join(current, entry.name);
      const stats = lstatSafe(child);
      if (!stats || stats.isSymbolicLink()) continue;
      if (stats.isDirectory()) walk(child);
      else if (stats.isFile()) total += stats.size;
    }
  };
  walk(dir);
  return total;
}

// 纯只读枚举：列出直接父目录中符合严格命名的候选，并给出可否删除的原因。
function inspectSetupBackups(appDir, options = {}) {
  const resolved = path.resolve(String(appDir || ''));
  const parent = path.dirname(resolved);
  const active = options.activeBackupDir ? path.resolve(String(options.activeBackupDir)) : '';
  const profileId = options.profileId || '';
  const includeSize = options.includeSize === true;
  if (!setupBackupNamePattern(resolved) || !fs.existsSync(parent)) return [];
  // apply-update.ps1 的活跃回滚点命名为 <appDir>.old / .old-runtime / .old-delta，
  // 不带 14 位时间戳（不符合可清理候选），单独识别为 active-rollback 统计并永不走删除分支。
  const base = path.basename(resolved);
  const nameKey = (value) => (process.platform === 'win32' ? String(value).toLowerCase() : String(value));
  const activeNames = new Set([base + '.old', base + '.old-runtime', base + '.old-delta'].map(nameKey));
  const results = [];
  for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
    const parsed = parseSetupBackupName(entry.name, resolved);
    const activeDirName = !parsed && activeNames.has(nameKey(entry.name));
    if (!parsed && !activeDirName) continue;
    const fullPath = path.join(parent, entry.name);
    const stats = lstatSafe(fullPath);
    const item = {
      name: entry.name,
      path: fullPath,
      kind: parsed ? parsed.kind : 'old',
      stamp: parsed ? parsed.stamp : '',
      eligible: false,
      reason: '',
    };
    if (includeSize) {
      item.sizeBytes = isRealDirectory(stats) ? measureTreeBytes(fullPath) : 0;
      item.modifiedAt = stats ? stats.mtimeMs : null;
    }
    if (!stats) item.reason = 'missing';
    else if (stats.isSymbolicLink()) item.reason = 'reparse-point';
    else if (!stats.isDirectory()) item.reason = 'not-directory';
    else if (activeDirName || (active && samePath(fullPath, active))) item.reason = 'active-rollback';
    else {
      const profile = checkBackupProfile(fullPath, profileId);
      if (!profile.ok) item.reason = profile.reason;
      else item.eligible = true;
    }
    results.push(item);
  }
  return results.sort((a, b) => b.stamp.localeCompare(a.stamp) || a.name.localeCompare(b.name));
}

function clearReadOnlyRecursive(dir) {
  try { fs.chmodSync(dir, 0o777); } catch (_) {}
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch (_) { continue; }
    for (const entry of entries) {
      const child = path.join(current, entry.name);
      const stats = lstatSafe(child);
      if (!stats || stats.isSymbolicLink()) continue;
      try { fs.chmodSync(child, stats.isDirectory() ? 0o777 : 0o666); } catch (_) {}
      if (stats.isDirectory()) stack.push(child);
    }
  }
  try { fs.chmodSync(dir, 0o777); } catch (_) {}
}

function defaultSleep(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

// 有界重试删除：任何一次失败都保留目录且由上层拒绝写幂等标记。
async function removeSetupBackupDir(dir, options = {}) {
  const maxAttempts = Number.isInteger(options.maxAttempts) && options.maxAttempts > 0
    ? options.maxAttempts : DEFAULT_MAX_ATTEMPTS;
  const retryDelayMs = Number.isInteger(options.retryDelayMs) && options.retryDelayMs >= 0
    ? options.retryDelayMs : DEFAULT_RETRY_DELAY_MS;
  const sleep = typeof options.sleep === 'function' ? options.sleep : defaultSleep;
  const rmSync = typeof options.rmSync === 'function' ? options.rmSync : fs.rmSync;
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      clearReadOnlyRecursive(dir);
      rmSync(dir, { recursive: true, force: true, maxRetries: 0 });
      if (!fs.existsSync(dir)) return { removed: true, attempts: attempt, error: null };
      lastError = new Error('删除后目录仍然存在');
    } catch (error) {
      lastError = error;
    }
    if (attempt < maxAttempts) await sleep(retryDelayMs);
  }
  return { removed: false, attempts: maxAttempts, error: lastError };
}

function markerPath(dataDir) {
  return path.join(String(dataDir || ''), MARKER_RELATIVE);
}

function readCleanupMarker(dataDir) {
  try {
    const raw = fs.readFileSync(markerPath(dataDir), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) { return null; }
}

function writeCleanupMarker(dataDir, state) {
  const target = markerPath(dataDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = target + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2) + '\n', 'utf8');
  fs.renameSync(temporary, target);
  return target;
}

async function cleanupSetupBackups(options = {}) {
  const appDir = path.resolve(String(options.appDir || ''));
  const dataDir = options.dataDir ? path.resolve(String(options.dataDir)) : '';
  const profileId = String(options.profileId || '').trim();
  const activeBackupDir = options.activeBackupDir ? path.resolve(String(options.activeBackupDir)) : '';
  const candidates = inspectSetupBackups(appDir, { profileId, activeBackupDir });
  const result = {
    scanned: candidates.length,
    removed: [],
    kept: [],
    failed: [],
    markerPath: dataDir ? markerPath(dataDir) : '',
    markerWritten: false,
  };
  if (options.dryRun) {
    result.kept = candidates.map((item) => ({ name: item.name, reason: item.eligible ? 'dry-run' : item.reason }));
    return result;
  }
  for (const item of candidates) {
    if (!item.eligible) {
      result.kept.push({ name: item.name, reason: item.reason });
      continue;
    }
    const outcome = await removeSetupBackupDir(item.path, options);
    if (outcome.removed) result.removed.push({ name: item.name, attempts: outcome.attempts });
    else result.failed.push({ name: item.name, reason: outcome.error ? outcome.error.message : 'unknown' });
  }
  // 有失败时绝不写幂等标记，下次仍会重试删除。
  if (dataDir && result.failed.length === 0) {
    writeCleanupMarker(dataDir, {
      version: CLEANUP_VERSION,
      lastRunAt: new Date().toISOString(),
      appDir,
      profileId,
      removed: result.removed.map((item) => item.name),
      kept: result.kept,
    });
    result.markerWritten = true;
  }
  return result;
}

function main(argv = process.argv.slice(2)) {
  const options = { dryRun: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--app-dir' && argv[i + 1]) options.appDir = argv[++i];
    else if (flag === '--data-dir' && argv[i + 1]) options.dataDir = argv[++i];
    else if (flag === '--profile' && argv[i + 1]) options.profileId = argv[++i];
    else if (flag === '--active-backup-dir' && argv[i + 1]) options.activeBackupDir = argv[++i];
    else if (flag === '--dry-run') options.dryRun = true;
    else if (flag === '--json') options.json = true;
    else {
      console.error('未知参数: ' + flag);
      return 2;
    }
  }
  if (!options.appDir || !options.dataDir || !options.profileId) {
    console.error('缺少必要参数: --app-dir --data-dir --profile');
    return 2;
  }
  return cleanupSetupBackups(options).then((result) => {
    if (options.json) console.log(JSON.stringify(result));
    else console.log('清理回滚点完成 删除 ' + result.removed.length + ' 项 保留 ' + result.kept.length + ' 项 失败 ' + result.failed.length + ' 项');
    return result.failed.length ? 1 : 0;
  }).catch((error) => {
    console.error('清理回滚点失败 ' + error.message);
    return 1;
  });
}

if (require.main === module) {
  Promise.resolve(main()).then((code) => { process.exitCode = code; });
}

module.exports = {
  BACKUP_KINDS, STAMP_PATTERN, MARKER_RELATIVE, DEFAULT_MAX_ATTEMPTS, DEFAULT_RETRY_DELAY_MS,
  escapeRegExp, setupBackupNamePattern, parseSetupBackupName, isSetupBackupName,
  isRealDirectory, checkBackupProfile, measureTreeBytes,
  inspectSetupBackups, clearReadOnlyRecursive, removeSetupBackupDir,
  markerPath, readCleanupMarker, writeCleanupMarker, cleanupSetupBackups,
};
