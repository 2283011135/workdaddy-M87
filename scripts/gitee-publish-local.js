#!/usr/bin/env node
'use strict';

// 本机发布 Gitee 发行版（CI 不再同步 Gitee）。
//
// 背景：GitHub 托管 runner 跨境直传 Gitee 实测只有约 50KB/s，约 610MB 资产
// 需要一个多小时且会撞上作业超时，所以 `.github/workflows/release-windows.yml`
// 只负责构建并发布 GitHub Release；版本在 GitHub 发布完成后，在本机执行：
//
//   node scripts/gitee-publish-local.js --version 5.2.0.13
//
// 脚本依次完成：
//   1. 读取 GitHub Release 元数据，核对 16 个 Windows/macOS 资产齐全（Linux deb 不上 Gitee）；
//   2. 优先复用本机 release/windows、release/macos 下与 GitHub 资产摘要一致的文件，
//      缺失或摘要不一致时从 GitHub Release 下载到 release/.cache/gitee-publish/<tag>/；
//   3. 按实际上传文件重新生成 SHA256SUMS.txt（Gitee 附件没有 digest，必须随包上传）；
//   4. 把分支与标签推到 Gitee（标签指向不同提交时直接失败，绝不强制覆盖）；
//   5. 调用 gitee-release-sync.js 建发行版、上传附件并做匿名回读校验。
//
// 令牌：优先读环境变量 GITEE_TOKEN；未设置时读 release/.cache/gitee-token.txt
// （该文件不进 Git）。令牌属主通过 Gitee API 查询，不写死用户名。
//
// 退出码：0 成功；2 参数、校验或接口失败。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { once } = require('node:events');

const {
  DEFAULT_API,
  DEFAULT_REPO,
  DEFAULT_PLATFORMS,
  DEFAULT_MAX_BYTES,
  HARD_ATTACH_LIMIT_BYTES,
  SINGLE_ASSET_LIMIT_BYTES,
  CHECKSUM_ASSET,
  selectAssets,
  parsePlatforms,
  parseRepo,
  runSync,
  verifyAnonymous,
  enableSystemCertificates,
  describeError,
  redact,
} = require('./gitee-release-sync.js');
const { releaseVersion, compareVersions } = require('./update-service.js');
const { BUILD_PRODUCTS } = require('./profiles.js');
const { checkBuildMatrix } = require('./check-build-matrix.js');
const { MANIFEST_ASSET, PRODUCT_IDS, VERSION_PATTERN, buildUpdateManifest, deltaSlotName } = require('./update-manifest.js');
const { selectPreviousRelease, runDeltaBuild } = require('./build-win-delta.js');

const ROOT = path.join(__dirname, '..');
const GITHUB_REPO = 'M87shaonv/workdaddy-M87';
const CACHE_ROOT = path.join(ROOT, 'release', '.cache', 'gitee-publish');
const TOKEN_FILES = [
  path.join(ROOT, 'release', '.cache', 'gitee-token.txt'),
];
const USAGE = [
  '用法: node scripts/gitee-publish-local.js [选项]',
  '',
  '  --version <版本>       默认取 scripts/daemon.js 的 DAEMON_VERSION',
  '  --tag <tag>            默认 v<版本>',
  '  --dry-run              只打印本地复用与待下载清单，不校验令牌也不上传',
  '  --from-github          不读本地 release 目录，全部从 GitHub Release 下载',
  '  --asset-dir <目录>     指定本地产物目录（可重复）；与 GitHub 摘要不一致时仍按本地文件上传',
  '  --replace-existing     同名附件删掉重传（同版本重建后使用）',
  '  --skip-refs            不推送分支与标签到 Gitee',
  '  --no-verify            跳过匿名回读校验',
  '  --keep <n>             保留最近 n 个发行版，默认 1',
  '  --repo <owner/repo>    默认 M87monster/workdaddy-M87',
  '  --github-repo <repo>   默认 ' + GITHUB_REPO,
  '  --notes-file <文件>    覆盖发行版说明正文',
  '  --target <commit>      覆盖 Gitee 发行版 target_commitish（默认取标签指向的提交）',
].join('\n');

function parseArgs(argv, env = process.env) {
  const options = {
    version: '',
    tag: '',
    platforms: DEFAULT_PLATFORMS,
    assetDirs: [],
    fromGithub: false,
    githubRepo: env.GITHUB_REPO || GITHUB_REPO,
    repo: env.GITEE_REPO || DEFAULT_REPO,
    keep: '1',
    maxBytes: String(DEFAULT_MAX_BYTES),
    notesFile: '',
    target: '',
    token: env.GITEE_TOKEN || '',
    api: DEFAULT_API,
    replaceExisting: false,
    skipRefs: false,
    verify: true,
    dryRun: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    const next = () => {
      if (index + 1 >= argv.length) throw new Error(flag + ' 缺少取值');
      index++;
      return argv[index];
    };
    if (flag === '--version') options.version = next();
    else if (flag === '--tag') options.tag = next();
    else if (flag === '--platforms') options.platforms = next();
    else if (flag === '--asset-dir') options.assetDirs.push(next());
    else if (flag === '--from-github') options.fromGithub = true;
    else if (flag === '--github-repo') options.githubRepo = next();
    else if (flag === '--repo') options.repo = next();
    else if (flag === '--keep') options.keep = next();
    else if (flag === '--max-bytes') options.maxBytes = next();
    else if (flag === '--notes-file') options.notesFile = next();
    else if (flag === '--target') options.target = next();
    else if (flag === '--api') options.api = next();
    else if (flag === '--replace-existing' || flag === '--force') options.replaceExisting = true;
    else if (flag === '--skip-refs') options.skipRefs = true;
    else if (flag === '--no-verify') options.verify = false;
    else if (flag === '--dry-run') options.dryRun = true;
    else if (flag === '--help' || flag === '-h') options.help = true;
    else throw new Error('未知参数: ' + flag);
  }
  return options;
}

function readDaemonVersion(rootDir = ROOT) {
  const source = fs.readFileSync(path.join(rootDir, 'scripts', 'daemon.js'), 'utf8');
  const match = source.match(/const DAEMON_VERSION = '([^']+)'/);
  if (!match) throw new Error('scripts/daemon.js 中找不到 DAEMON_VERSION');
  return match[1];
}

function resolveToken(options, env = process.env, tokenFiles = TOKEN_FILES) {
  const direct = String(options.token || env.GITEE_TOKEN || '').trim();
  if (direct) return direct;
  for (const file of tokenFiles) {
    try {
      const text = fs.readFileSync(file, 'utf8').trim();
      if (text) return text;
    } catch (_) {}
  }
  return '';
}

function githubHeaders(env = process.env) {
  const headers = {
    'User-Agent': 'workdaddy-gitee-publish',
    Accept: 'application/vnd.github+json',
  };
  const token = env.GITHUB_TOKEN || env.GH_TOKEN;
  if (token) headers.Authorization = 'Bearer ' + token;
  return headers;
}

async function fetchGithubRelease({ repo = GITHUB_REPO, tag, fetchImpl = fetch, env = process.env }) {
  const url = 'https://api.github.com/repos/' + repo + '/releases/tags/' + encodeURIComponent(tag);
  const response = await fetchImpl(url, {
    headers: githubHeaders(env),
    signal: AbortSignal.timeout(30000),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
  if (!response.ok || !json) {
    const message = json && json.message ? ': ' + json.message : '';
    throw new Error('读取 GitHub Release ' + tag + ' 失败，HTTP ' + response.status + message);
  }
  return json;
}

// 判断 GitHub Release 是否带齐 4 个 Delta 资产（只有 Windows 平台、按构建矩阵前缀推导）。
function releaseDeltaNames(release, version, platforms) {
  const platformList = parsePlatforms(Array.isArray(platforms) ? platforms.join(',') : platforms);
  if (!platformList.includes('windows')) return [];
  const assets = Array.isArray(release && release.assets) ? release.assets.filter((asset) => asset && asset.name) : [];
  const byName = new Set(assets.map((asset) => asset.name));
  const expected = PRODUCT_IDS
    .map((id) => BUILD_PRODUCTS[id] && BUILD_PRODUCTS[id].assetPrefix)
    .filter(Boolean)
    .map((prefix) => deltaSlotName(prefix, version));
  const present = expected.filter((name) => byName.has(name)).sort();
  if (present.length !== 0 && present.length !== 4) {
    throw new Error('GitHub Release delta 资产必须为 0 或 4 个，实际 ' + present.length + ' 个');
  }
  return present;
}

// 从 GitHub Release 的 update-manifest.json 读取 delta.from（Gitee 清单重建时保留）。
async function resolveGithubDeltaFrom({ release, version, fetchImpl = fetch, env = process.env, log = () => {} }) {
  const assets = Array.isArray(release && release.assets) ? release.assets : [];
  const manifestAsset = assets.find((asset) => asset && asset.name === MANIFEST_ASSET);
  const url = manifestAsset && (manifestAsset.browser_download_url || manifestAsset.url);
  if (!url) return '';
  try {
    const headers = githubHeaders(env);
    headers.Accept = 'application/octet-stream';
    const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const manifest = JSON.parse(await response.text());
    const froms = new Set();
    for (const id of PRODUCT_IDS) {
      const product = manifest && manifest.products && manifest.products[id];
      const delta = product && product.windows && product.windows.delta;
      if (delta && typeof delta.from === 'string') froms.add(delta.from.trim());
    }
    if (froms.size !== 1) return '';
    const from = Array.from(froms)[0];
    if (!VERSION_PATTERN.test(from) || compareVersions(from, version) >= 0) return '';
    return from;
  } catch (error) {
    if (log) log('[gitee] 无法读取 GitHub 清单的 delta.from，按无 delta 处理: ' + (error && error.message ? error.message : String(error)));
    return '';
  }
}

// 读取 GitHub Release 列表（本地重建发布时选择上一版 Runtime 基线）。
async function fetchGithubReleases({ repo = GITHUB_REPO, fetchImpl = fetch, env = process.env } = {}) {
  const url = 'https://api.github.com/repos/' + repo + '/releases?per_page=100';
  const response = await fetchImpl(url, {
    headers: githubHeaders(env),
    signal: AbortSignal.timeout(30000),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
  if (!response.ok || !Array.isArray(json)) {
    const message = json && json.message ? ': ' + json.message : '';
    throw new Error('读取 GitHub Release 列表失败，HTTP ' + response.status + message);
  }
  return json;
}

function findCurrentRuntimeDir(assetDirs, version) {
  const prefixes = PRODUCT_IDS
    .map((id) => BUILD_PRODUCTS[id] && BUILD_PRODUCTS[id].assetPrefix)
    .filter(Boolean);
  for (const dir of assetDirs) {
    const complete = prefixes.every((prefix) => {
      try { return fs.statSync(path.join(dir, prefix + '-Runtime-' + version + '.zip')).size > 0; } catch (_) { return false; }
    });
    if (complete) return dir;
  }
  return '';
}

async function preparePreviousRuntimes({ version, cacheDir, fetchImpl = fetch, env = process.env, repo = GITHUB_REPO, log = () => {} }) {
  const releases = await fetchGithubReleases({ repo, fetchImpl, env });
  const picked = selectPreviousRelease(releases, { version });
  if (!picked) return null;
  const previousDir = path.join(cacheDir, 'previous-runtime', picked.version);
  const ids = Object.keys(picked.runtimeAssets);
  const isComplete = () => ids.length === PRODUCT_IDS.length && ids.every((id) => {
    try { return fs.statSync(path.join(previousDir, picked.runtimeAssets[id].name)).size > 0; } catch (_) { return false; }
  });
  if (isComplete()) return { version: picked.version, tag: picked.tag, previousDir };
  fs.mkdirSync(previousDir, { recursive: true });
  for (const id of ids) {
    const info = picked.runtimeAssets[id];
    if (!info || !info.url) return null;
    const dest = path.join(previousDir, info.name);
    try {
      const existing = fs.statSync(dest);
      if (existing.size > 0 && (!info.size || existing.size === info.size)) continue;
    } catch (_) {}
    await downloadToFile(info.url, dest, fetchImpl, { expectedSize: info.size, name: info.name, log });
    const stat = fs.statSync(dest);
    if (info.size && stat.size !== info.size) {
      fs.rmSync(dest, { force: true });
      throw new Error('上一版 Runtime 体积不符: ' + info.name);
    }
    const digestMatch = String(info.digest || '').match(/^sha256:([a-f0-9]{64})$/i);
    if (digestMatch && (await sha256File(dest)) !== digestMatch[1].toLowerCase()) {
      fs.rmSync(dest, { force: true });
      throw new Error('上一版 Runtime 摘要不符: ' + info.name);
    }
  }
  if (!isComplete()) return null;
  return { version: picked.version, tag: picked.tag, previousDir };
}

// 本地重新构建的 Windows 包与 GitHub 字节不同：用 Gitee 侧的上一版 Runtime 基线
// （拿不到则用 GitHub 上一版的 Runtime 资产）重新生成 delta；拿不到基线就跳过。
async function generateLocalDeltaForPublish({ version, platforms, assetDirs, cacheDir, log = () => {}, fetchImpl = fetch, env = process.env, repo = GITHUB_REPO }) {
  const platformList = parsePlatforms(Array.isArray(platforms) ? platforms.join(',') : platforms);
  if (!platformList.includes('windows')) return { generated: false, reason: 'windows-not-in-platforms' };
  const currentDir = findCurrentRuntimeDir(assetDirs, version);
  if (!currentDir) return { generated: false, reason: 'missing-current-runtime' };
  let previous = null;
  try {
    previous = await preparePreviousRuntimes({ version, cacheDir, fetchImpl, env, repo, log });
  } catch (error) {
    log('[gitee] 读取上一版 Runtime 失败，跳过本地增量包: ' + (error && error.message ? error.message : String(error)));
    return { generated: false, reason: 'previous-unavailable' };
  }
  if (!previous) return { generated: false, reason: 'no-previous-release' };
  try {
    const result = runDeltaBuild({
      version,
      from: previous.version,
      currentDir,
      previousDir: previous.previousDir,
      outDir: currentDir,
    });
    if (!result.generated) {
      log('[gitee] 本地增量包跳过: ' + result.reason);
      return result;
    }
    log('[gitee] 已生成本地增量包（from ' + previous.version + '）');
    return result;
  } catch (error) {
    log('[gitee] 本地增量包生成失败，跳过: ' + (error && error.message ? error.message : String(error)));
    return { generated: false, reason: 'build-failed' };
  }
}

// 以构建矩阵为准列出该版本应上 Gitee 的安装包，再核对 GitHub Release 是否齐全。
// 不能只从 Release 现有资产反推期望列表：少传了一个包时反推集合也会跟着缩小。
// delta 资产（4 个）在生成清单与上传之前做 0/4 与容量预算判断：超预算丢弃全部 delta，
// 清单不写 delta 槽位，绝不阻断基础同步。
function planGiteeAssets({ release, version, platforms, tag = 'v' + version, maxBytes, includeDelta = true, deltaFrom = '', deltaSizes } = {}) {
  if (!release || typeof release !== 'object') throw new Error('GitHub Release 数据为空');
  if (release.draft) {
    throw new Error('GitHub Release ' + tag + ' 仍是草稿，等 CI 发布完成后再上传 Gitee');
  }
  const matrix = checkBuildMatrix({ version });
  if (!matrix.ok) {
    throw new Error('版本 ' + version + ' 未通过构建矩阵校验: ' + (matrix.errors || []).join('；'));
  }
  const selected = selectAssets(matrix.allAssets, { version, platforms });
  const baseNames = selected.uploads
    .filter((name) => name !== CHECKSUM_ASSET && name !== MANIFEST_ASSET)
    .sort();
  if (!baseNames.length) throw new Error('构建矩阵没有匹配的平台资产: ' + platforms);
  const assets = Array.isArray(release.assets) ? release.assets.filter((asset) => asset && asset.name) : [];
  const assetsByName = new Map(assets.map((asset) => [asset.name, asset]));
  // GitHub Release 必须同时带校验文件与更新清单（清单由 Gitee 按实际上传文件重新生成，
  // 这里只核对 GitHub 侧产物齐全，确保发布链路完整）。
  const expected = baseNames.concat(CHECKSUM_ASSET, MANIFEST_ASSET);
  const missing = expected.filter((name) => !assetsByName.has(name));
  if (missing.length) {
    throw new Error('GitHub Release ' + tag + ' 资产不完整，缺少: ' + missing.slice(0, 8).join(', ') +
      (missing.length > 8 ? ' 等 ' + missing.length + ' 个' : ''));
  }
  const sizeFromAsset = (name) => Number((assetsByName.get(name) || {}).size) || 0;
  const deltaSizeOf = (name) => {
    if (deltaSizes && Object.prototype.hasOwnProperty.call(deltaSizes, name)) {
      const value = Number(deltaSizes[name]);
      if (Number.isFinite(value) && value >= 0) return value;
    }
    return sizeFromAsset(name);
  };
  let deltaNames = [];
  let deltaDropped = false;
  let deltaReason = '';
  const resolvedDeltaFrom = String(deltaFrom || '').trim();
  const candidateDeltas = includeDelta === false ? [] : releaseDeltaNames(release, version, platforms);
  if (candidateDeltas.length === 4) {
    if (!VERSION_PATTERN.test(resolvedDeltaFrom) || compareVersions(resolvedDeltaFrom, version) >= 0) {
      deltaDropped = true;
      deltaReason = 'delta-from-invalid';
    } else {
      const limit = Math.min(Number(maxBytes) || DEFAULT_MAX_BYTES, HARD_ATTACH_LIMIT_BYTES);
      let baseBytes = 0;
      for (const name of expected) baseBytes += sizeFromAsset(name);
      let deltaBytes = 0;
      let deltaTooLarge = false;
      for (const name of candidateDeltas) {
        const size = deltaSizeOf(name);
        deltaBytes += size;
        if (size > SINGLE_ASSET_LIMIT_BYTES) deltaTooLarge = true;
      }
      if (deltaTooLarge) {
        deltaDropped = true;
        deltaReason = 'delta-single-asset-limit';
      } else if (baseBytes + deltaBytes > limit) {
        deltaDropped = true;
        deltaReason = 'delta-budget-exceeded';
      } else {
        deltaNames = candidateDeltas.slice().sort();
      }
    }
  }
  const names = baseNames.concat(deltaNames).sort();
  return {
    version,
    names,
    baseNames,
    deltaNames,
    deltaDropped,
    deltaReason,
    deltaFrom: deltaNames.length ? resolvedDeltaFrom : '',
    assetsByName,
    body: String(release.body || ''),
    prerelease: !!release.prerelease,
  };
}

function assetDigest(asset) {
  const text = String(asset && asset.digest ? asset.digest : '');
  const match = text.match(/^sha256:([a-f0-9]{64})$/i);
  return match ? match[1].toLowerCase() : '';
}

function buildLocalIndex(dirs, names) {
  const wanted = new Set(names);
  const index = new Map();
  for (const dir of dirs) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
    for (const entry of entries) {
      if (!entry.isFile() || !wanted.has(entry.name) || index.has(entry.name)) continue;
      index.set(entry.name, path.join(dir, entry.name));
    }
  }
  return index;
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function formatChecksumFile(lines) {
  return lines.join('\n') + '\n';
}

async function buildChecksumLines(entries, hashFile = sha256File) {
  const sorted = entries.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const lines = [];
  for (const entry of sorted) {
    lines.push((await hashFile(entry.path, entry.name)) + '  ' + entry.name);
  }
  return lines;
}

const DOWNLOAD_CONNECTIONS = 12;
const RANGE_MIN_BYTES = 4 * 1024 * 1024;
const CHUNK_MIN_BYTES = 256 * 1024;
const CHUNK_ATTEMPTS = 3;

function describeDownloadSpeed(bytes, ms) {
  const seconds = Math.max(0.001, ms / 1000);
  return Math.round(bytes / 1024 / seconds) + 'KB/s';
}

async function streamResponseToFile(response, filePath, onBytes) {
  const source = Readable.fromWeb(response.body);
  const out = fs.createWriteStream(filePath);
  try {
    for await (const chunk of source) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (onBytes) onBytes(buffer.length);
      if (!out.write(buffer)) await once(out, 'drain');
    }
    out.end();
    await once(out, 'close');
  } catch (error) {
    out.destroy();
    throw error;
  }
}

// 直接把分片写到同一个临时文件的指定偏移，避免为每个分片创建/删除小文件。
// Windows 上安全删除护栏会限制单次任务的删除次数，分片文件逐个清理会撞阈值；
// 单文件按位写入只在最终失败时清理一个临时文件，正常路径零删除。
async function downloadRangeAttempt(url, tempPath, start, end, expectedLen, fetchImpl, signal, onBytes) {
  let response;
  try {
    response = await fetchImpl(url, {
      redirect: 'follow',
      headers: {
        'User-Agent': 'workdaddy-gitee-publish',
        Range: 'bytes=' + start + '-' + end,
      },
      signal,
    });
  } catch (error) {
    throw new Error('范围请求失败: ' + (error && error.message ? error.message : String(error)));
  }
  if (response.status === 200) {
    // 服务器不支持 Range 或忽略分片：交给单连接路径重来，避免写出错位内容。
    try { if (response.body && response.body.cancel) await response.body.cancel(); } catch (_) {}
    const error = new Error('服务器未按 Range 返回 206');
    error.rangeUnsupported = true;
    throw error;
  }
  if (response.status !== 206 || !response.body) {
    throw new Error('下载 GitHub 资产分片失败，HTTP ' + response.status);
  }
  const fd = fs.openSync(tempPath, 'r+');
  try {
    let written = 0;
    for await (const chunk of Readable.fromWeb(response.body)) {
      if (signal.aborted) throw signal.reason || new Error('已取消');
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      fs.writeSync(fd, buffer, 0, buffer.length, start + written);
      written += buffer.length;
      if (onBytes) onBytes(buffer.length);
      if (written > expectedLen) throw new Error('分片超出预期长度');
    }
    if (written !== expectedLen) {
      throw new Error('分片字节数不足：期望 ' + expectedLen + '，实际 ' + written);
    }
  } finally {
    try { fs.closeSync(fd); } catch (_) {}
  }
}

async function downloadChunkWithRetry(url, tempPath, start, end, options) {
  const { fetchImpl, signal, onBytes, log, name, retryDelayMs = 1000 } = options;
  const expectedLen = end - start + 1;
  let lastError = null;
  for (let attempt = 1; attempt <= CHUNK_ATTEMPTS; attempt += 1) {
    if (signal.aborted) throw signal.reason || new Error('已取消');
    try {
      await downloadRangeAttempt(url, tempPath, start, end, expectedLen, fetchImpl, signal, onBytes);
      return;
    } catch (error) {
      lastError = error;
      if (error.rangeUnsupported) throw error;
      if (attempt < CHUNK_ATTEMPTS) {
        if (log) log('[gitee] 分片 ' + name + ' ' + start + '-' + end + ' 第 ' + attempt + ' 次失败，重试: ' + (error.message || error));
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
      }
    }
  }
  throw lastError || new Error('分片下载失败');
}

// GitHub Release 资产从部分国内网络单连接只有 20-30KB/s，而总带宽并未占满；
// 按 Range 分片并发拉取可把聚合速率提升约一个数量级。落盘后仍由调用方按
// GitHub 资产 digest 与体积校验，任何分片缺失/超时失败都会重试或回退单连接。
async function downloadRanged(url, dest, fetchImpl, options) {
  const { expectedSize, connections, log, name, retryDelayMs } = options;
  const minChunk = Number(options.minChunkBytes) || CHUNK_MIN_BYTES;
  const chunkCount = Math.max(2, Math.min(connections, Math.ceil(expectedSize / minChunk)));
  const chunkSize = Math.ceil(expectedSize / chunkCount);
  const chunks = [];
  for (let index = 0; index < chunkCount; index += 1) {
    const start = index * chunkSize;
    const end = Math.min(expectedSize - 1, start + chunkSize - 1);
    if (start > end) break;
    chunks.push({ index, start, end });
  }
  const temp = dest + '.part';
  const fd = fs.openSync(temp, 'w');
  try { fs.ftruncateSync(fd, expectedSize); } finally { fs.closeSync(fd); }
  const controller = new AbortController();
  const startedAt = Date.now();
  let received = 0;
  let timer = null;
  if (log) {
    const totalText = (expectedSize / 1048576).toFixed(1) + 'MB';
    const progress = () => {
      const mb = Math.min(expectedSize, received) / 1048576;
      const speed = describeDownloadSpeed(received, Date.now() - startedAt);
      log('[gitee] 下载中 ' + name + ' ' + mb.toFixed(1) + '/' + totalText + ' ' + speed + '（' + Math.min(connections, chunks.length) + ' 路分片）');
    };
    timer = setInterval(progress, 20000);
    if (timer.unref) timer.unref();
  }
  let nextIndex = 0;
  let firstError = null;
  const onBytes = (count) => { received += count; };
  const worker = async () => {
    while (!firstError) {
      const cursor = nextIndex;
      nextIndex += 1;
      const chunk = chunks[cursor];
      if (!chunk) return;
      try {
        await downloadChunkWithRetry(url, temp, chunk.start, chunk.end, {
          fetchImpl,
          signal: controller.signal,
          onBytes,
          log,
          name,
          retryDelayMs,
        });
      } catch (error) {
        if (!firstError) {
          firstError = error;
          controller.abort(error);
        }
        return;
      }
    }
  };
  try {
    const workers = Array.from({ length: Math.min(connections, chunks.length) }, () => worker());
    await Promise.allSettled(workers);
    if (firstError) throw firstError;
    fs.renameSync(temp, dest);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch (_) {}
    throw error;
  } finally {
    if (timer) clearInterval(timer);
  }
  const totalMs = Date.now() - startedAt;
  if (log) {
    log('[gitee] 下载完成 ' + name + ' ' + (expectedSize / 1048576).toFixed(1) + 'MB 用时 ' +
      Math.round(totalMs / 1000) + 's ' + describeDownloadSpeed(expectedSize, totalMs));
  }
}

async function downloadSingle(url, dest, fetchImpl, { name, log, expectedSize } = {}) {
  const temp = dest + '.part';
  const startedAt = Date.now();
  const response = await fetchImpl(url, {
    redirect: 'follow',
    headers: { 'User-Agent': 'workdaddy-gitee-publish' },
    signal: AbortSignal.timeout(60 * 60 * 1000),
  });
  if (!response.ok || !response.body) {
    throw new Error('下载 GitHub 资产失败，HTTP ' + response.status + ': ' + url);
  }
  await streamResponseToFile(response, temp);
  fs.renameSync(temp, dest);
  if (log && expectedSize) {
    log('[gitee] 下载完成 ' + name + ' ' + (expectedSize / 1048576).toFixed(1) + 'MB 用时 ' +
      Math.round((Date.now() - startedAt) / 1000) + 's');
  }
}

async function downloadToFile(url, dest, fetchImpl = fetch, options = {}) {
  const expectedSize = Number(options.expectedSize) || 0;
  const envConnections = Number(process.env.GITEE_DOWNLOAD_CONNECTIONS) || 0;
  const connections = Math.max(1, Number(options.connections) || envConnections || DOWNLOAD_CONNECTIONS);
  const minRangeBytes = options.minRangeBytes === undefined ? RANGE_MIN_BYTES : Number(options.minRangeBytes);
  if (connections > 1 && expectedSize >= minRangeBytes) {
    try {
      await downloadRanged(url, dest, fetchImpl, {
        expectedSize,
        connections,
        log: options.log,
        name: options.name || path.basename(dest),
        retryDelayMs: options.retryDelayMs,
        minChunkBytes: options.minChunkBytes,
      });
      return;
    } catch (error) {
      if (options.log) {
        options.log('[gitee] 分片下载 ' + (options.name || path.basename(dest)) + ' 失败，改用单连接重试: ' + (error.message || error));
      }
      if (error && error.name === 'AbortError' && options.noFallback) throw error;
    }
  }
  await downloadSingle(url, dest, fetchImpl, { name: options.name, log: options.log, expectedSize });
}

async function resolvePublishAssets({ options, plan, tag, assetDirs, cacheDir, log, fetchImpl = fetch, dryRun = false, hashFile = sha256File }) {
  if (!dryRun) fs.mkdirSync(cacheDir, { recursive: true });
  const explicitLocal = options.assetDirs.length > 0;
  const localIndex = options.fromGithub ? new Map() : buildLocalIndex(assetDirs, plan.names);
  const entries = [];
  const localUsed = [];
  const cachedUsed = [];
  const downloaded = [];
  const pendingDownloads = [];

  for (const name of plan.names) {
    const asset = plan.assetsByName.get(name);
    const digest = assetDigest(asset);
    const expectedSize = Number(asset && asset.size) || 0;
    const localPath = localIndex.get(name);
    let localOk = false;

    if (localPath) {
      const stat = fs.statSync(localPath);
      if (explicitLocal) {
        localOk = true;
        if (digest && (await hashFile(localPath)) !== digest) {
          log('[gitee] 注意: 本地 ' + name + ' 与 GitHub Release 摘要不一致，将按本地文件上传并重新生成 SHA256SUMS.txt');
        }
      } else if (!digest || (await hashFile(localPath)) === digest) {
        if (!digest && expectedSize && stat.size !== expectedSize) {
          log('[gitee] 本地 ' + name + ' 体积与 GitHub Release 不一致，改用官方资产');
        } else {
          localOk = true;
        }
      } else {
        log('[gitee] 本地 ' + name + ' 与 GitHub Release 摘要不一致，改用官方资产');
      }
    }

    if (localOk) {
      const stat = fs.statSync(localPath);
      entries.push({ name, path: localPath, size: stat.size });
      localUsed.push(name);
      continue;
    }

    const cachePath = path.join(cacheDir, name);
    if (fs.existsSync(cachePath)) {
      const stat = fs.statSync(cachePath);
      const sizeOk = !expectedSize || stat.size === expectedSize;
      const digestOk = !digest || (await hashFile(cachePath)) === digest;
      if (sizeOk && digestOk) {
        entries.push({ name, path: cachePath, size: stat.size });
        cachedUsed.push(name);
        continue;
      }
      fs.rmSync(cachePath, { force: true });
    }

    if (dryRun) {
      pendingDownloads.push({ name, size: expectedSize });
      continue;
    }

    log('[gitee] 下载 GitHub 资产 ' + name + '（' + Math.round(expectedSize / 1048576) + 'MB）');
    await downloadToFile(asset.browser_download_url, cachePath, fetchImpl, { expectedSize, name, log });
    const stat = fs.statSync(cachePath);
    if (expectedSize && stat.size !== expectedSize) {
      fs.rmSync(cachePath, { force: true });
      throw new Error('下载 ' + name + ' 体积不符：期望 ' + expectedSize + '，实际 ' + stat.size);
    }
    if (digest && (await hashFile(cachePath)) !== digest) {
      fs.rmSync(cachePath, { force: true });
      throw new Error('下载 ' + name + ' 摘要与 GitHub Release 不一致');
    }
    entries.push({ name, path: cachePath, size: stat.size });
    downloaded.push(name);
  }

  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (dryRun) {
    return { files: [], entries, localUsed, cachedUsed, downloaded, pendingDownloads, checksumPath: '', manifestPath: '' };
  }
  const checksumLines = await buildChecksumLines(entries, hashFile);
  const checksumPath = path.join(cacheDir, CHECKSUM_ASSET);
  fs.writeFileSync(checksumPath, formatChecksumFile(checksumLines), 'utf8');
  // Gitee 镜像的更新清单按「实际要上传的文件」重新生成：镜像不含 Linux deb，
  // 本地重建包与 GitHub 字节不同时也要让清单摘要与 Gitee 附件一致。
  const sizeByName = new Map(entries.map((entry) => [entry.name, entry.size]));
  const manifestFiles = checksumLines
    .map((line) => {
      const match = line.match(/^([a-f0-9]{64})\s+\*?(.+?)\s*$/);
      if (!match) return null;
      return { name: match[2], size: sizeByName.get(match[2]) || 0, sha256: match[1] };
    })
    .filter(Boolean);
  const manifestVersion = plan.version || String(options.version || '').replace(/^v/i, '') || releaseVersion(tag);
  let deltaMeta = null;
  if (Array.isArray(plan.deltaNames) && plan.deltaNames.length === PRODUCT_IDS.length && plan.deltaFrom) {
    const byName = new Map(manifestFiles.map((file) => [file.name, file]));
    const deltaProducts = {};
    let complete = true;
    for (const id of PRODUCT_IDS) {
      const product = BUILD_PRODUCTS[id];
      const name = product && product.assetPrefix ? deltaSlotName(product.assetPrefix, manifestVersion) : '';
      const file = name ? byName.get(name) : null;
      if (!file) { complete = false; break; }
      deltaProducts[id] = { asset: name, size: file.size, sha256: file.sha256 };
    }
    if (complete) deltaMeta = { schema: 1, from: plan.deltaFrom, to: manifestVersion, products: deltaProducts };
  }
  let manifest = null;
  let manifestPath = '';
  try {
    if (deltaMeta) {
      try {
        manifest = buildUpdateManifest({ version: manifestVersion, files: manifestFiles, deltaMeta });
      } catch (deltaError) {
        if (log) log('[gitee] 清单省略 delta 槽位: ' + (deltaError && deltaError.message ? deltaError.message : String(deltaError)));
        manifest = buildUpdateManifest({ version: manifestVersion, files: manifestFiles });
      }
    } else {
      manifest = buildUpdateManifest({ version: manifestVersion, files: manifestFiles });
    }
    manifestPath = path.join(cacheDir, MANIFEST_ASSET);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  } catch (error) {
    // 目录里不是本版本的标准命名（例如测试夹具或非标准构建）时不产出清单，
    // 客户端会回退到旧的资产名前缀白名单。
    manifest = null;
    manifestPath = '';
    if (log) log('[gitee] 未生成 ' + MANIFEST_ASSET + ': ' + (error && error.message ? error.message : String(error)));
  }
  // SHA256SUMS.txt 放在最后上传：附件列表出现校验文件时，所有安装包都已就位。
  const files = entries.concat(manifest ? [{
    name: MANIFEST_ASSET,
    path: manifestPath,
    size: fs.statSync(manifestPath).size,
  }] : []).concat([{
    name: CHECKSUM_ASSET,
    path: checksumPath,
    size: fs.statSync(checksumPath).size,
  }]);
  return { files, entries, localUsed, cachedUsed, downloaded, pendingDownloads, checksumPath, manifestPath };
}

function runGit(args, { cwd = ROOT, env = process.env } = {}) {
  try {
    return execFileSync('git', args, {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim();
  } catch (error) {
    const stderr = error && error.stderr ? String(error.stderr).trim() : '';
    const visible = args.filter((arg) => !/Authorization: Basic/i.test(arg));
    const shown = visible.slice(0, 4).join(' ') + (visible.length > 4 ? ' ...(' + visible.length + ' args)' : '');
    throw new Error('git ' + shown + ' 失败: ' + (stderr || describeError(error)));
  }
}

function parseRemoteTagMap(text) {
  const map = new Map();
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    const oid = parts[0];
    const ref = parts[1];
    if (ref.endsWith('^{}')) map.set(ref.slice(0, -3), oid);
    else if (!map.has(ref)) map.set(ref, oid);
  }
  return map;
}

// 生成推送 refspecs 并保持 CI 原有的硬约束：
//   1. tag 在 Gitee 与本地指向同一提交（按解引用后的提交比对）就跳过；
//   2. 指向不同提交直接失败，绝不覆盖；
//   3. 分支同提交或 Gitee 已领先本地（本地是远端祖先）就跳过，避免非快进整批拒绝；
//   4. 分支双方分叉直接失败，绝不强推覆盖。
function buildMirrorRefspecs({ remoteTags, branchRefs, tagNames, localPeel, remoteBranches = new Map(), localBranchOid = () => '', isAncestor = () => false, log }) {
  const refspecs = [];
  const skippedTags = [];
  const skippedBranches = [];
  for (const ref of branchRefs) {
    const remoteBranch = ref.match(/^refs\/remotes\/origin\/(.+)$/);
    let target = '';
    if (remoteBranch) {
      if (remoteBranch[1] === 'HEAD') continue;
      target = 'refs/heads/' + remoteBranch[1];
    } else if (ref.startsWith('refs/heads/')) {
      target = ref;
    }
    if (!target || target === 'refs/heads/HEAD') continue;
    const remoteOid = remoteBranches.get(target);
    const localOid = localBranchOid(ref);
    if (remoteOid && localOid) {
      if (remoteOid === localOid) {
        skippedBranches.push(target);
        if (log) log('[gitee] 分支 ' + target + ' 已在 Gitee 且指向同一提交，跳过');
        continue;
      }
      if (isAncestor(localOid, remoteOid)) {
        skippedBranches.push(target);
        if (log) log('[gitee] 分支 ' + target + ' 在 Gitee 已领先本地，跳过以免回退');
        continue;
      }
      if (!isAncestor(remoteOid, localOid)) {
        throw new Error('分支 ' + target + ' 在 Gitee 与本地分叉，拒绝覆盖');
      }
    }
    refspecs.push(ref + ':' + target);
  }
  for (const tag of tagNames) {
    const local = localPeel(tag);
    const remote = remoteTags.get('refs/tags/' + tag);
    if (!remote) {
      refspecs.push('refs/tags/' + tag + ':refs/tags/' + tag);
    } else if (remote === local) {
      skippedTags.push(tag);
      if (log) log('[gitee] tag ' + tag + ' 已在 Gitee 且指向同一提交，跳过');
    } else {
      throw new Error('tag ' + tag + ' 在 Gitee 指向 ' + remote + '，本地是 ' + local + '，拒绝覆盖');
    }
  }
  return { refspecs, skippedTags, skippedBranches };
}

function mirrorRefsToGitee({ repoUrl, login, token, cwd = ROOT, log = console.log, env = process.env }) {
  const auth = Buffer.from(login + ':' + token, 'utf8').toString('base64');
  const gitAuth = ['-c', 'http.extraheader=Authorization: Basic ' + auth];
  const gitEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };

  let branchRefs = runGit(['for-each-ref', '--format=%(refname)', 'refs/remotes/origin'], { cwd, env: gitEnv })
    .split('\n')
    .map((line) => line.trim())
    .filter((ref) => ref && ref !== 'refs/remotes/origin/HEAD');
  if (!branchRefs.length) {
    let current = '';
    try { current = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, env: gitEnv }); } catch (_) {}
    if (current && current !== 'HEAD') branchRefs = ['refs/heads/' + current];
  }
  const tagNames = runGit(['for-each-ref', '--format=%(refname:short)', 'refs/tags'], { cwd, env: gitEnv })
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const remoteMap = parseRemoteTagMap(runGit(gitAuth.concat(['ls-remote', '--heads', '--tags', repoUrl]), { cwd, env: gitEnv }));
  const remoteTags = new Map();
  const remoteBranches = new Map();
  for (const [ref, oid] of remoteMap) {
    if (ref.startsWith('refs/tags/') || ref.endsWith('^{}')) remoteTags.set(ref.replace(/\^\{\}$/, ''), oid);
    else if (ref.startsWith('refs/heads/')) remoteBranches.set(ref, oid);
  }
  const hasCommit = (oid) => {
    try { runGit(['cat-file', '-e', oid + '^{commit}'], { cwd, env: gitEnv }); return true; } catch (_) { return false; }
  };
  for (const [target, oid] of remoteBranches) {
    if (!hasCommit(oid)) runGit(gitAuth.concat(['fetch', '--no-tags', repoUrl, target]), { cwd, env: gitEnv });
  }
  const isAncestor = (older, newer) => {
    try { runGit(['merge-base', '--is-ancestor', older, newer], { cwd, env: gitEnv }); return true; } catch (_) { return false; }
  };
  const { refspecs, skippedTags, skippedBranches } = buildMirrorRefspecs({
    remoteTags,
    remoteBranches,
    branchRefs,
    tagNames,
    localPeel: (tag) => runGit(['rev-parse', tag + '^{}'], { cwd, env: gitEnv }),
    localBranchOid: (ref) => {
      try { return runGit(['rev-parse', '--verify', ref], { cwd, env: gitEnv }); } catch (_) { return ''; }
    },
    isAncestor,
    log,
  });
  if (refspecs.length) {
    runGit(gitAuth.concat(['push', repoUrl], refspecs), { cwd, env: gitEnv });
  }
  return { pushed: refspecs.length, skippedTags, skippedBranches };
}

function resolveTargetCommit(tag, { cwd = ROOT, log = console.log } = {}) {
  const ref = 'refs/tags/' + tag + '^{commit}';
  try {
    return runGit(['rev-parse', '--verify', ref], { cwd });
  } catch (_) {}
  log('[gitee] 本地缺少 tag ' + tag + '，尝试从 origin 拉取');
  try {
    runGit(['fetch', 'origin', 'tag', tag], { cwd });
  } catch (error) {
    throw new Error('本地没有 tag ' + tag + '，且从 origin 拉取失败: ' + error.message);
  }
  return runGit(['rev-parse', '--verify', ref], { cwd });
}

async function fetchGiteeLogin({ api = DEFAULT_API, token, fetchImpl = fetch }) {
  const url = String(api).replace(/\/+$/, '') + '/user?access_token=' + encodeURIComponent(token);
  const response = await fetchImpl(url, {
    headers: { 'User-Agent': 'workdaddy-gitee-publish' },
    signal: AbortSignal.timeout(20000),
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
  if (!response.ok || !json || !json.login) {
    const message = json && (json.message || json.error) ? ': ' + (json.message || json.error) : '';
    throw new Error('Gitee 令牌校验失败，HTTP ' + response.status + message);
  }
  return json.login;
}

function readLocalReleaseNotes(version, rootDir = ROOT) {
  const file = path.join(rootDir, 'docs', 'releases', 'v' + version + '.md');
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (_) {
    return '';
  }
}

async function main(argv = process.argv.slice(2), deps = {}) {
  enableSystemCertificates();
  const log = deps.log || ((line) => console.log(line));
  const errorLog = deps.errorLog || ((line) => console.error(line));
  const fetchImpl = deps.fetchImpl || fetch;
  let token = '';
  try {
    const options = parseArgs(argv);
    if (options.help) {
      log(USAGE);
      return 0;
    }
    const version = String(options.version || readDaemonVersion()).trim();
    const tag = String(options.tag || ('v' + version)).trim();
    const platforms = parsePlatforms(options.platforms).join(',');
    const repo = parseRepo(options.repo);
    const notesOverride = options.notesFile
      ? fs.readFileSync(path.resolve(options.notesFile), 'utf8').replace(/^\uFEFF/, '')
      : '';

    const tokenFiles = deps.tokenFiles || TOKEN_FILES;
    token = options.dryRun ? '' : resolveToken(options, deps.env || process.env, tokenFiles);
    if (!options.dryRun && !token) {
      throw new Error('缺少 Gitee 令牌：设置环境变量 GITEE_TOKEN，或写入 ' +
        path.relative(ROOT, tokenFiles[0] || TOKEN_FILES[0]) + '（该目录已被 .gitignore 忽略）');
    }

    const release = await fetchGithubRelease({
      repo: options.githubRepo,
      tag,
      fetchImpl,
      env: deps.env || process.env,
    });
    const platformList = parsePlatforms(options.platforms);
    const assetDirs = options.assetDirs.length
      ? options.assetDirs.map((dir) => path.resolve(dir))
      : [path.join(ROOT, 'release', 'windows'), path.join(ROOT, 'release', 'macos')];
    const cacheDir = path.join(CACHE_ROOT, tag);
    const env = deps.env || process.env;
    const sourceDeltas = releaseDeltaNames(release, version, platformList);
    let plan;
    if (options.fromGithub) {
      const deltaFrom = sourceDeltas.length
        ? await resolveGithubDeltaFrom({ release, version, fetchImpl, env, log })
        : '';
      plan = planGiteeAssets({
        release, version, platforms: options.platforms, tag,
        maxBytes: options.maxBytes, includeDelta: true, deltaFrom,
      });
    } else if (!sourceDeltas.length) {
      plan = planGiteeAssets({
        release, version, platforms: options.platforms, tag,
        maxBytes: options.maxBytes, includeDelta: false,
      });
    } else if (options.dryRun) {
      log('[gitee] 预演不生成也不下载本地增量包，按无 delta 预演');
      plan = planGiteeAssets({
        release, version, platforms: options.platforms, tag,
        maxBytes: options.maxBytes, includeDelta: false,
      });
    } else if (!options.assetDirs.length) {
      // 未显式指定 --asset-dir 时本地重编译的 delta 会在摘要/体积校验处被拒绝并重新下载官方包，
      // 这里跳过本地生成，直接按 GitHub 官方资产镜像（清单的 delta.from 取自官方清单）。
      const deltaFrom = await resolveGithubDeltaFrom({ release, version, fetchImpl, env, log });
      log('[gitee] 未指定 --asset-dir，跳过本地增量包生成并按 GitHub 官方资产镜像');
      plan = planGiteeAssets({
        release, version, platforms: options.platforms, tag,
        maxBytes: options.maxBytes, includeDelta: true, deltaFrom,
      });
    } else {
      const generated = await generateLocalDeltaForPublish({
        version,
        platforms: platformList,
        assetDirs,
        cacheDir,
        log,
        fetchImpl,
        env,
        repo: options.githubRepo,
      });
      if (generated && generated.generated) {
        const deltaSizes = {};
        for (const product of generated.products) deltaSizes[product.asset] = product.size;
        plan = planGiteeAssets({
          release, version, platforms: options.platforms, tag,
          maxBytes: options.maxBytes, includeDelta: true, deltaFrom: generated.from, deltaSizes,
        });
      } else {
        log('[gitee] 未生成本地增量包（' + (generated && generated.reason ? generated.reason : 'unavailable') + '），按无 delta 发布');
        plan = planGiteeAssets({
          release, version, platforms: options.platforms, tag,
          maxBytes: options.maxBytes, includeDelta: false,
        });
      }
    }
    if (plan.deltaDropped) {
      log('[gitee] 丢弃全部 delta 资产（' + (plan.deltaReason || 'delta-dropped') + '），清单不写 delta 槽位');
    }

    let target = options.target;
    if (!options.dryRun) {
      const login = await fetchGiteeLogin({ api: options.api, token, fetchImpl });
      log('[gitee] 令牌校验通过，仓库 ' + repo.fullName + '，属主 ' + login);
      if (!target) target = resolveTargetCommit(tag, { log });
      if (!options.skipRefs) {
        const synced = mirrorRefsToGitee({
          repoUrl: 'https://gitee.com/' + repo.fullName + '.git',
          login,
          token,
          log,
        });
        log('[gitee] 引用同步完成：推送 ' + synced.pushed + ' 个引用，跳过 ' + synced.skippedTags.length + ' 个已有 tag、' + synced.skippedBranches.length + ' 个已同步或领先的分支');
      } else {
        log('[gitee] 已跳过分支与标签同步（--skip-refs）');
      }
    }

    const resolved = await resolvePublishAssets({
      options,
      plan,
      tag,
      assetDirs,
      cacheDir,
      log,
      fetchImpl,
      dryRun: options.dryRun,
    });

    if (options.dryRun) {
      const pendingBytes = resolved.pendingDownloads.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
      log('[gitee] 预演 tag=' + tag + ' 平台=' + platforms + ' 安装包=' + plan.names.length + ' 个');
      log('[gitee] 本地复用 ' + resolved.localUsed.length + ' 个，缓存复用 ' +
        resolved.cachedUsed.length + ' 个，需从 GitHub 下载 ' + resolved.pendingDownloads.length +
        ' 个（' + Math.round(pendingBytes / 1048576) + 'MB）');
      for (const item of resolved.pendingDownloads) {
        log('[gitee]   待下载 ' + item.name + '（' + Math.round((Number(item.size) || 0) / 1048576) + 'MB）');
      }
      return 0;
    }

    const notes = notesOverride || plan.body || readLocalReleaseNotes(version);
    const summary = await runSync({
      api: options.api,
      token,
      repo: repo.fullName,
      tag,
      version,
      target,
      body: notes,
      prerelease: plan.prerelease,
      files: resolved.files,
      keep: options.keep,
      maxBytes: options.maxBytes,
      replaceExisting: options.replaceExisting,
      versionOf: releaseVersion,
      compareVersions,
      log,
    });
    if (options.verify) {
      const verified = await verifyAnonymous({
        repo: repo.fullName,
        tag,
        api: options.api,
        expected: resolved.files.map((file) => file.name),
        fetchImpl,
      });
      log('[gitee] 匿名回读通过，共 ' + verified.names.length + ' 个附件，下载根地址 ' + verified.root);
    }
    log('GITEE_PUBLISH=ok tag=' + tag +
      ' local=' + resolved.localUsed.length +
      ' cached=' + resolved.cachedUsed.length +
      ' downloaded=' + resolved.downloaded.length +
      ' uploaded=' + summary.uploaded.length +
      ' replaced=' + summary.replaced.length +
      ' skipped=' + summary.skipped.length +
      ' pruned=' + summary.pruned.length +
      ' bytes=' + summary.bytes);
    log('Gitee 发行版: https://gitee.com/' + repo.fullName + '/releases/tag/' + tag);
    return 0;
  } catch (error) {
    errorLog('[gitee] 发布失败 ' + redact(describeError(error), token || process.env.GITEE_TOKEN || ''));
    return 2;
  }
}

module.exports = {
  DEFAULT_API,
  CACHE_ROOT,
  TOKEN_FILES,
  parseArgs,
  readDaemonVersion,
  resolveToken,
  fetchGithubRelease,
  planGiteeAssets,
  releaseDeltaNames,
  resolveGithubDeltaFrom,
  fetchGithubReleases,
  findCurrentRuntimeDir,
  preparePreviousRuntimes,
  generateLocalDeltaForPublish,
  assetDigest,
  buildLocalIndex,
  sha256File,
  formatChecksumFile,
  buildChecksumLines,
  resolvePublishAssets,
  downloadToFile,
  runGit,
  parseRemoteTagMap,
  buildMirrorRefspecs,
  mirrorRefsToGitee,
  resolveTargetCommit,
  fetchGiteeLogin,
  readLocalReleaseNotes,
  main,
};

if (require.main === module) {
  main().then((code) => process.exit(code || 0));
}
