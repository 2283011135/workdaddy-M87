#!/usr/bin/env node
'use strict';

// Windows 增量更新包（delta）生成器。
//
// 输入两版各 4 个 Runtime zip（只读比对），按 scripts/ 下文件的路径与内容
// SHA-256 计算新增/修改（files）与删除（removed），输出：
//   <out-dir>/<assetPrefix>-Delta-<to>.zip  （根 delta-manifest.json + 变化的 scripts/...）
//   <out-dir>/delta-meta.json               （发布清单生成器用：from/to 与 4 个 delta 摘要）
//
// 安全与跳过规则见 .workbuddy/plans/update-incremental-oneclick-plan.md §5.2：
// - 目标版本在 RUNTIME_WITHHELD_VERSIONS 时跳过（上一版可以在集合里）；
// - 任一产品缺当前/上一版 Runtime，或任一 delta 体积 >= 对应 Runtime 体积时整体跳过；
// - 路径违规、大小写不敏感重复条目属于构建错误（退出码 1，不产出半份 delta）。
//
// 用法：
//   node scripts/build-win-delta.js --version <to> --from <from> \
//     --current-dir <含当前 4 个 Runtime zip 的目录> \
//     --previous-dir <含上一版 4 个 Runtime zip 的目录> \
//     --out-dir <输出目录> [--profiles a,b] [--json]
//
// 发布侧选择上一版 Release（排除 draft/prerelease/当前版本，semver 最高且实际含
// 4 个 -Runtime-<ver>.zip 资产）：
//   node scripts/build-win-delta.js --select-previous <releases.json> --version <to>

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { BUILD_PRODUCTS } = require('./profiles.js');
const { compareVersions, releaseVersion } = require('./update-service.js');
const { VERSION_PATTERN, deltaSlotName, isVersionWithheld } = require('./update-manifest.js');
const { readZipEntries, writeZipEntries } = require('./zip-util.js');

const DELTA_MANIFEST_NAME = 'delta-manifest.json';
const DELTA_META_NAME = 'delta-meta.json';
const DELTA_MANIFEST_SCHEMA = 1;
const RESERVED_DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const ROOT_RESERVED_EXTENSION = /\.(exe|dll|ico|cmd|vbs|ps1)$/i;

function allProfileIds() {
  return Object.keys(BUILD_PRODUCTS);
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// 严格路径校验：必须 scripts/ 前缀、纯 ASCII 可打印、无 .. / 冒号 / 反斜杠 / 控制字符、
// 无尾点尾空格、无 Windows 保留设备名，且禁止 scripts/runtime/。
function validateDeltaPath(filePath) {
  if (typeof filePath !== 'string' || !filePath) throw new Error('delta 路径必须是非空字符串');
  if (filePath.length > 300) throw new Error('delta 路径过长: ' + filePath.slice(0, 80));
  if (!/^[\x20-\x7e]+$/.test(filePath)) throw new Error('delta 路径必须是 ASCII 可打印字符: ' + filePath);
  if (filePath.includes('\\')) throw new Error('delta 路径禁止反斜杠: ' + filePath);
  if (filePath.includes(':')) throw new Error('delta 路径禁止冒号: ' + filePath);
  if (filePath.startsWith('/') || /^[A-Za-z]:/.test(filePath)) throw new Error('delta 路径禁止绝对路径: ' + filePath);
  if (!filePath.startsWith('scripts/')) throw new Error('delta 路径必须以 scripts/ 开头: ' + filePath);
  const segments = filePath.split('/');
  if (segments.length < 2) throw new Error('delta 路径缺少 scripts/ 下的文件: ' + filePath);
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') throw new Error('delta 路径包含非法段: ' + filePath);
    if (/[ .]$/.test(segment)) throw new Error('delta 路径段不能以点或空格结尾: ' + filePath);
    if (RESERVED_DEVICE_NAME.test(segment.split('.')[0])) throw new Error('delta 路径包含 Windows 保留设备名: ' + filePath);
  }
  if (filePath.toLowerCase().startsWith('scripts/runtime/')) throw new Error('delta 路径禁止进入 scripts/runtime/: ' + filePath);
  return filePath;
}

// 包内受保护路径：不随轻量包更新/删除（runtime、安装与更新脚本、启动器与图标）。
function isProtectedDeltaPath(filePath) {
  const lower = String(filePath || '').toLowerCase();
  if (lower.startsWith('scripts/runtime/')) return true;
  if (lower.startsWith('scripts/win/')) return true;
  if (/^scripts\/launcher/i.test(lower)) return true;
  const rest = lower.startsWith('scripts/') ? lower.slice('scripts/'.length) : lower;
  if (!rest.includes('/') && ROOT_RESERVED_EXTENSION.test(rest)) return true;
  return false;
}

function assertDeltaFileEntry(entryName) {
  validateDeltaPath(entryName);
  const lower = entryName.toLowerCase();
  if (lower.startsWith('scripts/runtime/')) throw new Error('轻量包不能包含 scripts/runtime/: ' + entryName);
  // scripts/win/ 下的文件（如 workdaddy.iss）随 Runtime 打包，变更时可进 files，
  // 但绝不会出现在 removed；这里只拦截根目录保留脚本扩展名与启动器保留名。
  if (/^scripts\/launcher/i.test(lower)) throw new Error('Runtime 包包含启动器保留文件，拒绝生成 delta: ' + entryName);
  const rest = lower.slice('scripts/'.length);
  if (!rest.includes('/') && ROOT_RESERVED_EXTENSION.test(rest)) {
    throw new Error('Runtime 包包含根目录保留脚本，拒绝生成 delta: ' + entryName);
  }
}

function mapScriptEntries(zipBuffer, label) {
  let entries;
  try { entries = readZipEntries(zipBuffer); } catch (error) { throw new Error(label + ' ZIP 无效: ' + error.message); }
  const map = new Map();
  for (const entry of entries) {
    if (!entry.name.startsWith('scripts/')) continue;
    assertDeltaFileEntry(entry.name);
    map.set(entry.name, entry.data);
  }
  if (!map.has('scripts/daemon.js')) throw new Error(label + ' Runtime 缺少 scripts/daemon.js');
  return map;
}

function parsePackageManifest(previousEntries) {
  const raw = previousEntries.get('scripts/package-manifest.json');
  if (!raw) return new Set();
  let parsed;
  try { parsed = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, '')); } catch (error) {
    throw new Error('上一版 Runtime 的 scripts/package-manifest.json 不是合法 JSON');
  }
  if (!parsed || parsed.schema !== 1 || !Array.isArray(parsed.files)) {
    throw new Error('上一版 Runtime 的 scripts/package-manifest.json 格式无效');
  }
  const allowed = new Set();
  for (const rel of parsed.files) {
    if (typeof rel !== 'string' || !rel || rel.includes('\\') || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) continue;
    const segments = rel.split('/');
    if (segments.some((seg) => !seg || seg === '.' || seg === '..')) continue;
    const full = 'scripts/' + rel;
    try { validateDeltaPath(full); } catch (_) { continue; }
    allowed.add(full);
  }
  return allowed;
}

// 计算单个产品的 delta：files（新增/变化，强制含 daemon.js）、removed（仅上一版
// package-manifest 列出且不在保护集合内的删除项）、delta manifest 与 zip 字节。
function computeProductDelta({ profileId, from, to, currentEntries, previousEntries }) {
  const current = mapScriptEntries(currentEntries, profileId + ' 当前版本');
  const previous = mapScriptEntries(previousEntries, profileId + ' 上一版');
  const files = [];
  for (const [filePath, data] of current.entries()) {
    const old = previous.get(filePath);
    const hash = sha256Hex(data);
    if (old === undefined || sha256Hex(old) !== hash) files.push({ path: filePath, sha256: hash });
  }
  const daemonHash = sha256Hex(current.get('scripts/daemon.js'));
  if (!files.some((item) => item.path === 'scripts/daemon.js')) {
    files.push({ path: 'scripts/daemon.js', sha256: daemonHash });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const allowedRemoved = parsePackageManifest(previous);
  const removed = [];
  for (const filePath of previous.keys()) {
    if (current.has(filePath)) continue;
    if (!allowedRemoved.has(filePath)) continue;
    if (isProtectedDeltaPath(filePath)) continue;
    removed.push(filePath);
  }
  removed.sort();

  const manifest = {
    schema: DELTA_MANIFEST_SCHEMA,
    from,
    to,
    profile: profileId,
    files,
    removed,
  };
  const zipEntries = [{ name: DELTA_MANIFEST_NAME, data: Buffer.from(JSON.stringify(manifest), 'utf8') }];
  for (const item of files) zipEntries.push({ name: item.path, data: current.get(item.path) });
  const zip = writeZipEntries(zipEntries);
  return { manifest, zip };
}

function getZipFor(map, profileId) {
  if (!map) return null;
  if (typeof map.get === 'function') return map.get(profileId) || null;
  return map[profileId] || null;
}

// 核心逻辑（不触碰文件系统）：给定两版 Runtime zip 字节，返回跳过结果或 4 个 delta。
function buildDeltaArtifacts({ version, from, profiles, currentZips, previousZips } = {}) {
  const to = String(version == null ? '' : version).trim();
  if (!VERSION_PATTERN.test(to)) throw new Error('版本号无效: ' + (to || '(缺失)'));
  if (isVersionWithheld(to)) return { generated: false, reason: 'withheld-version', version: to };
  const baseline = String(from == null ? '' : from).trim();
  if (!VERSION_PATTERN.test(baseline)) throw new Error('上一版版本号无效: ' + (baseline || '(缺失)'));
  if (compareVersions(baseline, to) >= 0) throw new Error('上一版版本必须小于目标版本: ' + baseline + ' >= ' + to);
  const ids = Array.isArray(profiles) && profiles.length ? profiles.slice() : allProfileIds();
  for (const id of ids) {
    if (!BUILD_PRODUCTS[id] || !BUILD_PRODUCTS[id].assetPrefix) throw new Error('未知构建 profile: ' + id);
  }
  const missing = [];
  for (const id of ids) {
    if (!getZipFor(currentZips, id)) missing.push('current:' + id);
    if (!getZipFor(previousZips, id)) missing.push('previous:' + id);
  }
  if (missing.length) return { generated: false, reason: 'missing-runtime', version: to, from: baseline, missing };

  const products = [];
  const metaProducts = {};
  for (const id of ids) {
    const currentZip = getZipFor(currentZips, id);
    const previousZip = getZipFor(previousZips, id);
    const computed = computeProductDelta({
      profileId: id,
      from: baseline,
      to,
      currentEntries: currentZip,
      previousEntries: previousZip,
    });
    const asset = deltaSlotName(BUILD_PRODUCTS[id].assetPrefix, to);
    const size = computed.zip.length;
    const sha256 = sha256Hex(computed.zip);
    if (size >= currentZip.length) {
      return {
        generated: false,
        reason: 'delta-not-smaller',
        version: to,
        from: baseline,
        product: id,
        size,
        runtimeSize: currentZip.length,
      };
    }
    products.push({ profileId: id, asset, zip: computed.zip, manifest: computed.manifest, size, sha256 });
    metaProducts[id] = { asset, size, sha256 };
  }
  const meta = { schema: DELTA_MANIFEST_SCHEMA, from: baseline, to, products: metaProducts };
  return { generated: true, version: to, from: baseline, products, meta };
}

function readIfFile(filePath) {
  try { return fs.statSync(filePath).isFile() ? fs.readFileSync(filePath) : null; } catch (_) { return null; }
}

function parseProfileList(value) {
  if (value === undefined || value === null || value === '') return [];
  return String(value).split(',').map((item) => item.trim()).filter(Boolean);
}

function runDeltaBuild({ version, from, currentDir, previousDir, outDir, profiles } = {}) {
  const to = String(version == null ? '' : version).trim();
  const baseline = String(from == null ? '' : from).trim();
  if (!VERSION_PATTERN.test(to)) throw new Error('版本号无效: ' + (to || '(缺失)'));
  if (!VERSION_PATTERN.test(baseline)) throw new Error('上一版版本号无效: ' + (baseline || '(缺失)'));
  if (!outDir) throw new Error('缺少 --out-dir');
  const ids = Array.isArray(profiles) && profiles.length ? profiles : allProfileIds();
  for (const id of ids) {
    if (!BUILD_PRODUCTS[id] || !BUILD_PRODUCTS[id].assetPrefix) throw new Error('未知构建 profile: ' + id);
  }
  const currentZips = new Map();
  const previousZips = new Map();
  for (const id of ids) {
    const prefix = BUILD_PRODUCTS[id].assetPrefix;
    const currentPath = currentDir ? path.join(currentDir, prefix + '-Runtime-' + to + '.zip') : '';
    const previousPath = previousDir ? path.join(previousDir, prefix + '-Runtime-' + baseline + '.zip') : '';
    currentZips.set(id, currentPath ? readIfFile(currentPath) : null);
    previousZips.set(id, previousPath ? readIfFile(previousPath) : null);
  }
  const result = buildDeltaArtifacts({ version: to, from: baseline, profiles: ids, currentZips, previousZips });
  const resolvedOut = path.resolve(String(outDir));
  const removeOutputs = () => {
    try {
      for (const id of allProfileIds()) {
        const prefix = BUILD_PRODUCTS[id].assetPrefix;
        fs.rmSync(path.join(resolvedOut, deltaSlotName(prefix, to)), { force: true });
      }
      fs.rmSync(path.join(resolvedOut, DELTA_META_NAME), { force: true });
    } catch (_) {}
  };
  if (!result.generated) {
    removeOutputs();
    return { generated: false, reason: result.reason, version: to, from: baseline, missing: result.missing || [] };
  }
  fs.mkdirSync(resolvedOut, { recursive: true });
  for (const product of result.products) {
    fs.writeFileSync(path.join(resolvedOut, product.asset), product.zip);
  }
  const metaPath = path.join(resolvedOut, DELTA_META_NAME);
  fs.writeFileSync(metaPath, JSON.stringify(result.meta, null, 2) + '\n', 'utf8');
  return {
    generated: true,
    version: to,
    from: baseline,
    outDir: resolvedOut,
    metaPath,
    products: result.products.map((product) => ({
      profile: product.profileId,
      asset: product.asset,
      size: product.size,
      sha256: product.sha256,
    })),
  };
}

// 上一版选择：排除 draft/prerelease/当前版本，semver 最高，且 Release 实际含 4 个
// -Runtime-<ver>.zip 资产（不看上一版 manifest 槽位，过渡版本的基线资产同样可识别）。
function selectPreviousRelease(releases, { version, profiles } = {}) {
  const current = String(version == null ? '' : version).trim();
  const ids = Array.isArray(profiles) && profiles.length ? profiles : allProfileIds();
  const candidates = [];
  for (const release of Array.isArray(releases) ? releases : []) {
    if (!release || release.draft || release.prerelease) continue;
    const tag = String(release.tag_name || '').trim();
    const value = releaseVersion(release);
    if (!VERSION_PATTERN.test(value) || compareVersions(value, current) >= 0) continue;
    if (tag === 'v' + current) continue;
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const byName = new Map();
    for (const asset of assets) {
      if (!asset) continue;
      const name = String(asset.name || '').trim();
      if (name) byName.set(name, asset);
    }
    const runtimeAssets = {};
    let complete = true;
    for (const id of ids) {
      const product = BUILD_PRODUCTS[id];
      if (!product || !product.assetPrefix) { complete = false; break; }
      const name = product.assetPrefix + '-Runtime-' + value + '.zip';
      const asset = byName.get(name);
      if (!asset) { complete = false; break; }
      runtimeAssets[id] = {
        name,
        url: String(asset.browser_download_url || asset.url || ''),
        size: Number(asset.size) || 0,
        digest: String(asset.digest || ''),
      };
    }
    if (!complete) continue;
    candidates.push({ version: value, tag, runtimeAssets });
  }
  candidates.sort((a, b) => compareVersions(b.version, a.version));
  return candidates[0] || null;
}

function parseArgs(argv) {
  const options = { profiles: [], json: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    const take = () => {
      if (value === undefined) throw new Error(flag + ' 缺少取值');
      i++;
      return value;
    };
    if (flag === '--version') options.version = take();
    else if (flag === '--from') options.from = take();
    else if (flag === '--current-dir') options.currentDir = take();
    else if (flag === '--previous-dir') options.previousDir = take();
    else if (flag === '--out-dir') options.outDir = take();
    else if (flag === '--profiles') options.profiles = parseProfileList(take());
    else if (flag === '--select-previous') options.selectPrevious = take();
    else if (flag === '--json') options.json = true;
    else throw new Error('未知参数: ' + flag);
  }
  return options;
}

function main(argv = process.argv.slice(2)) {
  let options;
  try { options = parseArgs(argv); } catch (error) {
    console.error(error.message);
    console.error('用法: node scripts/build-win-delta.js --version <to> --from <from> --current-dir <dir> --previous-dir <dir> --out-dir <dir> [--profiles a,b] [--json]');
    return 2;
  }
  if (options.selectPrevious) {
    try {
      const raw = fs.readFileSync(path.resolve(String(options.selectPrevious)), 'utf8').replace(/^\uFEFF/, '');
      const picked = selectPreviousRelease(JSON.parse(raw), { version: options.version, profiles: options.profiles });
      if (picked) console.log(JSON.stringify(picked));
      return 0;
    } catch (error) {
      console.error(error.message);
      return 1;
    }
  }
  if (!options.version || !options.from || !options.currentDir || !options.previousDir || !options.outDir) {
    console.error('用法: node scripts/build-win-delta.js --version <to> --from <from> --current-dir <dir> --previous-dir <dir> --out-dir <dir> [--profiles a,b] [--json]');
    return 2;
  }
  try {
    const summary = runDeltaBuild(options);
    console.log(JSON.stringify(summary));
    return 0;
  } catch (error) {
    console.error('delta 生成失败: ' + (error && error.message ? error.message : String(error)));
    return 1;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = {
  DELTA_MANIFEST_NAME,
  DELTA_META_NAME,
  DELTA_MANIFEST_SCHEMA,
  validateDeltaPath,
  isProtectedDeltaPath,
  computeProductDelta,
  buildDeltaArtifacts,
  runDeltaBuild,
  selectPreviousRelease,
  parseArgs,
  main,
};
