#!/usr/bin/env node
'use strict';

// 发布清单（update-manifest.json）生成器。
//
// 客户端更新不再依赖「按产品名写死的正则去猜资产文件名」：每个 Release 额外
// 上传一份固定文件名 update-manifest.json，按 profile / 平台 / 打包方式直接
// 列出对应资产名、体积与 SHA-256。以后产品改名、包名改后缀或调整命名规则，
// 只需要在发布端更新清单，旧客户端（支持清单的版本）照常按清单更新。
//
// 清单只由发布端生成（CI 发布前、Gitee 镜像上传前）；客户端只读取，不依赖
// 任何资产命名规则。历史 Release 没有清单时，客户端回退到旧的资产名前缀
// 白名单（兼容 5.2.0.7–5.2.0.15 等旧版本）。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { BUILD_PRODUCTS } = require('./profiles.js');
const { compareVersions } = require('./update-service.js');

const MANIFEST_ASSET = 'update-manifest.json';
const MANIFEST_SCHEMA = 1;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
const PRODUCT_IDS = ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl'];
const LINUX_ARCHES = ['amd64', 'arm64'];
// 5.2.0.22 换成独立应用启动器（EXE 本身变了），轻量更新包按设计不含启动器 EXE，
// 只更新脚本会让旧启动器继续用旧入口打开面板。该版本只发布完整安装包，由 Setup
// 覆盖安装替换启动器；后续版本启动器不再变化，恢复轻量更新槽位。
const RUNTIME_WITHHELD_VERSIONS = new Set(['5.2.0.22']);

function isVersionWithheld(version) {
  return RUNTIME_WITHHELD_VERSIONS.has(String(version == null ? '' : version).trim());
}

// Delta 包名：<资产前缀>-Delta-<目标版本>.zip（只含目标版本号，from 写在清单里）。
function deltaSlotName(prefix, version) {
  return `${prefix}-Delta-${String(version == null ? '' : version).trim()}.zip`;
}

function deltaSlots(version) {
  const value = String(version == null ? '' : version).trim();
  const slots = [];
  for (const id of PRODUCT_IDS) {
    const product = BUILD_PRODUCTS[id];
    if (!product || !product.assetPrefix) continue;
    slots.push({ productId: id, platform: 'windows', slot: 'delta', name: deltaSlotName(product.assetPrefix, value) });
  }
  return slots;
}

function manifestSlots(version) {
  const value = String(version == null ? '' : version).trim();
  const withRuntime = !RUNTIME_WITHHELD_VERSIONS.has(value);
  const slots = [];
  for (const id of PRODUCT_IDS) {
    const product = BUILD_PRODUCTS[id];
    if (!product || !product.assetPrefix || !product.packageName) continue;
    slots.push({ productId: id, platform: 'windows', slot: 'setup', name: `${product.assetPrefix}-Setup-${value}.exe` });
    slots.push({ productId: id, platform: 'windows', slot: 'portable', name: `${product.assetPrefix}-Portable-${value}.zip` });
    if (withRuntime) {
      slots.push({ productId: id, platform: 'windows', slot: 'runtime', name: `${product.assetPrefix}-Runtime-${value}.zip` });
    }
    for (const arch of LINUX_ARCHES) {
      slots.push({ productId: id, platform: 'linux', slot: arch, name: `${product.assetPrefix}_${value}_${arch}.deb` });
    }
    slots.push({ productId: id, platform: 'macos', slot: 'dmg', name: `${product.packageName}-${value}.dmg` });
  }
  return slots;
}

function expectedAssetNames(version) {
  return manifestSlots(String(version || '')).map((slot) => slot.name);
}

// 发布资产总数与清单条目数统一出口：过渡版本（RUNTIME_WITHHELD_VERSIONS）只发布
// 基础 26 个资产（含 4 个仅作下一版基线的 Runtime），清单只有 20 个条目；普通版本
// 无 delta 时 26 资产 / 24 条目，带 4 个 delta 时 30 资产 / 28 条目。
function expectedReleaseAssetCounts({ version, deltaGenerated = false } = {}) {
  const value = String(version == null ? '' : version).trim();
  if (!VERSION_PATTERN.test(value)) throw new Error(`版本号无效: ${value || '(缺失)'}`);
  const withDelta = Boolean(deltaGenerated);
  if (isVersionWithheld(value)) {
    if (withDelta) throw new Error(`过渡版本 ${value} 在 RUNTIME_WITHHELD_VERSIONS 中，不允许生成 delta 槽位`);
    return { assets: 26, manifestEntries: 20 };
  }
  return withDelta
    ? { assets: 30, manifestEntries: 28 }
    : { assets: 26, manifestEntries: 24 };
}

function normalizeDeltaMeta(deltaMeta, version) {
  if (!deltaMeta || typeof deltaMeta !== 'object' || Array.isArray(deltaMeta)) {
    throw new Error('deltaMeta 必须是对象');
  }
  if (deltaMeta.schema !== MANIFEST_SCHEMA) throw new Error(`deltaMeta.schema 必须为 ${MANIFEST_SCHEMA}`);
  const to = String(deltaMeta.to == null ? '' : deltaMeta.to).trim();
  if (to !== version) throw new Error(`deltaMeta.to 必须等于目标版本 ${version}（实际 ${to || '(缺失)'}）`);
  const from = String(deltaMeta.from == null ? '' : deltaMeta.from).trim();
  if (!VERSION_PATTERN.test(from)) throw new Error(`deltaMeta.from 无效: ${from || '(缺失)'}`);
  if (compareVersions(from, version) >= 0) throw new Error(`deltaMeta.from 必须小于目标版本: ${from} >= ${version}`);
  const products = deltaMeta.products;
  if (!products || typeof products !== 'object' || Array.isArray(products)) {
    throw new Error('deltaMeta.products 必须是按产品 ID 索引的对象');
  }
  const normalized = {};
  for (const id of PRODUCT_IDS) {
    const product = BUILD_PRODUCTS[id];
    if (!product || !product.assetPrefix) throw new Error(`构建矩阵缺少产品: ${id}`);
    const entry = products[id];
    if (!entry || typeof entry !== 'object') throw new Error(`deltaMeta 缺少产品: ${id}`);
    const expectedAsset = deltaSlotName(product.assetPrefix, version);
    const asset = String(entry.asset == null ? '' : entry.asset).trim();
    if (asset !== expectedAsset) {
      throw new Error(`deltaMeta ${id} 资产名必须是 ${expectedAsset}（实际 ${asset || '(缺失)'}）`);
    }
    const sha256 = String(entry.sha256 == null ? '' : entry.sha256).trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error(`deltaMeta ${id} sha256 无效`);
    const size = Number(entry.size);
    if (!Number.isFinite(size) || size < 0 || Math.floor(size) !== size) {
      throw new Error(`deltaMeta ${id} size 无效: ${entry.size}`);
    }
    normalized[id] = { asset, from, size, sha256 };
  }
  return { from, products: normalized };
}

function buildUpdateManifest({ version, files, deltaMeta } = {}) {
  const value = String(version == null ? '' : version).trim();
  if (!VERSION_PATTERN.test(value)) throw new Error(`版本号无效: ${value || '(缺失)'}`);
  const byName = new Map();
  for (const file of Array.isArray(files) ? files : []) {
    if (!file || typeof file.name !== 'string') continue;
    const sha256 = String(file.sha256 == null ? '' : file.sha256).trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(sha256)) continue;
    const size = Math.max(0, Math.floor(Number(file.size) || 0));
    byName.set(file.name, { asset: file.name, size, sha256 });
  }
  const products = {};
  let matched = 0;
  for (const slot of manifestSlots(value)) {
    const file = byName.get(slot.name);
    if (!file) continue;
    if (!products[slot.productId]) products[slot.productId] = {};
    if (!products[slot.productId][slot.platform]) products[slot.productId][slot.platform] = {};
    products[slot.productId][slot.platform][slot.slot] = { ...file };
    matched += 1;
  }
  if (!matched) throw new Error(`没有找到与版本 ${value} 匹配的发布资产`);
  const hasDelta = deltaMeta !== undefined && deltaMeta !== null;
  if (hasDelta) {
    if (isVersionWithheld(value)) {
      throw new Error(`版本 ${value} 在 RUNTIME_WITHHELD_VERSIONS 中，不允许生成 delta 槽位`);
    }
  }
  if (hasDelta) {
    const normalized = normalizeDeltaMeta(deltaMeta, value);
    for (const id of PRODUCT_IDS) {
      const entry = normalized.products[id];
      if (!products[id]) products[id] = {};
      if (!products[id].windows) products[id].windows = {};
      products[id].windows.delta = { asset: entry.asset, from: entry.from, size: entry.size, sha256: entry.sha256 };
    }
  }
  return { schema: MANIFEST_SCHEMA, version: value, products };
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let read = 0;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    try { fs.closeSync(fd); } catch (_) {}
  }
  return hash.digest('hex');
}

// 从目录里挑出该版本的发布资产并生成清单。可以传多个目录（CI 里 Windows /
// Linux / macOS 产物分别在不同目录）；目录里可以有构建中间产物，只认
// manifestSlots 列出的文件名；返回写入路径与清单对象。
function generateManifestFromDir({ version, dir, dirs, out, outFile, deltaMeta } = {}) {
  const value = String(version == null ? '' : version).trim();
  if (!VERSION_PATTERN.test(value)) throw new Error(`版本号无效: ${value || '(缺失)'}`);
  const directories = (Array.isArray(dirs) ? dirs : []).concat(dir ? [dir] : [])
    .map((item) => path.resolve(String(item || '')))
    .filter(Boolean);
  if (!directories.length) throw new Error('缺少发布资产目录');
  const wanted = new Set(expectedAssetNames(value));
  const files = [];
  const seen = new Set();
  for (const directory of directories) {
    for (const name of fs.readdirSync(directory)) {
      if (!wanted.has(name) || seen.has(name)) continue;
      const filePath = path.join(directory, name);
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) continue;
      seen.add(name);
      files.push({ name, size: stat.size, sha256: sha256File(filePath) });
    }
  }
  const manifest = buildUpdateManifest({ version: value, files, deltaMeta });
  const firstDir = directories[0];
  const outputPath = outFile || out;
  const target = outputPath ? path.resolve(String(outputPath)) : path.join(firstDir, MANIFEST_ASSET);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  const count = files.length + (deltaMeta ? PRODUCT_IDS.length : 0);
  return { manifest, path: target, count };
}

function parseArgs(argv) {
  const options = { dirs: [], expectedAssets: false, withDelta: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--version' && value !== undefined) { options.version = value; i++; }
    else if (flag === '--dir' && value !== undefined) { options.dirs.push(value); i++; }
    else if (flag === '--out' && value !== undefined) { options.outFile = value; i++; }
    else if (flag === '--delta-meta' && value !== undefined) { options.deltaMetaPath = value; i++; }
    else if (flag === '--expected-count') { options.expectedCount = true; }
    else if (flag === '--expected-assets') { options.expectedAssets = true; }
    else if (flag === '--with-delta') { options.withDelta = true; }
    else throw new Error(`未知或缺失参数: ${flag}`);
  }
  return options;
}

function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  if (options.expectedCount || options.expectedAssets) {
    if (!options.version || !VERSION_PATTERN.test(options.version)) {
      console.error('用法: node scripts/update-manifest.js --version <x.y.z[.w]> --expected-count [--with-delta] | --expected-assets [--with-delta]');
      return 2;
    }
    let counts;
    try {
      counts = expectedReleaseAssetCounts({ version: options.version, deltaGenerated: options.withDelta });
    } catch (error) {
      console.error(error.message);
      return 2;
    }
    console.log(options.expectedAssets ? counts.assets : counts.manifestEntries);
    return 0;
  }
  if (!options.version || !options.dirs.length) {
    console.error('用法: node scripts/update-manifest.js --version <x.y.z[.w]> --dir <发布目录> [--dir <另一目录> ...] [--out <清单路径>] [--delta-meta <delta-meta.json>]');
    return 2;
  }
  try {
    let deltaMeta;
    if (options.deltaMetaPath) {
      deltaMeta = JSON.parse(fs.readFileSync(path.resolve(String(options.deltaMetaPath)), 'utf8').replace(/^\uFEFF/, ''));
    }
    const result = generateManifestFromDir({ ...options, deltaMeta });
    console.log(`已生成 ${result.path}（${result.count} 个资产，版本 ${result.manifest.version}）`);
    return 0;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = {
  MANIFEST_ASSET,
  MANIFEST_SCHEMA,
  VERSION_PATTERN,
  PRODUCT_IDS,
  LINUX_ARCHES,
  RUNTIME_WITHHELD_VERSIONS,
  isVersionWithheld,
  deltaSlotName,
  deltaSlots,
  manifestSlots,
  expectedAssetNames,
  expectedReleaseAssetCounts,
  buildUpdateManifest,
  generateManifestFromDir,
  sha256File,
  main,
};
