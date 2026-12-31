'use strict';

// Windows 增量包生成：两版 Runtime zip 的差异、保护路径、安全校验、跳过规则与落盘。
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { writeZipEntries, readZipEntries, crc32 } = require('../zip-util.js');
const delta = require('../build-win-delta.js');
const { BUILD_PRODUCTS } = require('../profiles.js');
const { PRODUCT_IDS } = require('../update-manifest.js');
const { generateLocalDeltaForPublish } = require('../gitee-publish-local.js');

const ROOT = path.join(__dirname, '..', '..');
const FROM = '5.2.0.24';
const TO = '5.2.0.25';
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const blob = (seed, size = 2048) => Buffer.from(Array.from({ length: size }, (_, i) => (i * 97 + seed.charCodeAt(i % seed.length) * 13) % 251));

function runtimeZip(files, options = {}) {
  const entries = Object.entries(files).map(([name, data]) => ({
    name: name.startsWith('scripts/') ? name : 'scripts/' + name,
    data: Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8'),
  }));
  if (!files['package-manifest.json']) {
    const manifestItems = options.manifestItems || Object.keys(files).filter((name) => name !== 'package-manifest.json');
    entries.push({
      name: 'scripts/package-manifest.json',
      data: Buffer.from(JSON.stringify({ schema: 1, files: manifestItems.concat('runtime/node/node.exe').sort() }), 'utf8'),
    });
  }
  return writeZipEntries(entries);
}

function zipSet(files, options) {
  return new Map(PRODUCT_IDS.map((id) => [id, runtimeZip(files, options)]));
}

function storedZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc32(data), 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc32(data), 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const centralBuffer = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuffer, eocd]);
}

test('zip-util 读写往返一致、输出确定，支持 stored 并拒绝非法/重复条目', () => {
  const entries = [{ name: 'scripts/b.js', data: Buffer.from('bravo') }, { name: 'delta-manifest.json', data: '{}' }];
  const zip = writeZipEntries(entries);
  assert.ok(writeZipEntries(entries.slice().reverse()).equals(zip), '条目顺序不影响输出');
  assert.deepEqual(readZipEntries(zip).map((item) => [item.name, item.data.toString()]),
    [['delta-manifest.json', '{}'], ['scripts/b.js', 'bravo']]);
  const stored = storedZip([{ name: 'scripts/a.txt', data: 'stored-data' }]);
  assert.equal(readZipEntries(stored)[0].data.toString(), 'stored-data');
  assert.throws(() => writeZipEntries([{ name: 'scripts/a.js', data: '1' }, { name: 'Scripts/A.js', data: '2' }]), /重复条目/);
  // 同长度改名：把第二项 local/central 头都改成与第一项仅大小写不同，读取端必须拒绝。
  const same = writeZipEntries([{ name: 'scripts/a.js', data: '1' }, { name: 'scripts/b.js', data: '2' }]);
  for (let i = 0; (i = same.indexOf('scripts/b.js', i)) >= 0; i += 6) same.write('scripts/A.js', i);
  assert.throws(() => readZipEntries(same), /重复条目/);
  for (const bad of ['/abs.js', 'a\\b.js', 'a/../b.js', 'C:/x.js', 'scripts/a:b.js', 'scripts/\u0001.js', 'scripts/dir/']) {
    assert.throws(() => writeZipEntries([{ name: bad, data: 'x' }]), /ZIP 条目名/, bad);
  }
});

test('diff 正确：files 含新增/变化/package-manifest，removed 只取上一版清单内非保护文件', () => {
  const prevFiles = {
    'daemon.js': "const DAEMON_VERSION = '5.2.0.24';\n",
    'inject.js': 'inject-old',
    'keep.js': 'same',
    'removed.js': 'to-remove',
    'orphan.js': 'not-in-manifest',
    'win/workdaddy.iss': 'iss-old',
    'data.bin': blob('stable'),
  };
  const currentFiles = {
    'daemon.js': "const DAEMON_VERSION = '5.2.0.25';\n",
    'inject.js': 'inject-new',
    'keep.js': 'same',
    'added.js': 'new-file',
    'data.bin': blob('stable'),
  };
  const manifestItems = ['daemon.js', 'inject.js', 'keep.js', 'removed.js', 'win/workdaddy.iss', 'data.bin'];
  const result = delta.buildDeltaArtifacts({
    version: TO, from: FROM,
    currentZips: zipSet(currentFiles),
    previousZips: zipSet(prevFiles, { manifestItems }),
  });
  assert.equal(result.generated, true);
  assert.deepEqual(result.products.map((item) => item.profileId).sort(), PRODUCT_IDS.slice().sort());
  assert.deepEqual(result.meta, {
    schema: 1, from: FROM, to: TO,
    products: Object.fromEntries(result.products.map((item) => [item.profileId, {
      asset: item.asset, size: item.zip.length, sha256: sha256(item.zip),
    }])),
  });
  for (const product of result.products) {
    const prefix = BUILD_PRODUCTS[product.profileId].assetPrefix;
    assert.equal(product.asset, `${prefix}-Delta-${TO}.zip`);
    const manifest = product.manifest;
    assert.deepEqual(Object.keys(manifest), ['schema', 'from', 'to', 'profile', 'files', 'removed']);
    assert.deepEqual([manifest.schema, manifest.from, manifest.to, manifest.profile], [1, FROM, TO, product.profileId]);
    assert.deepEqual(manifest.files.map((item) => item.path),
      ['scripts/added.js', 'scripts/daemon.js', 'scripts/inject.js', 'scripts/package-manifest.json']);
    assert.deepEqual(manifest.removed, ['scripts/removed.js'], '保护路径 scripts/win/ 与清单外 orphan 都不进 removed');
    const entries = readZipEntries(product.zip);
    const names = entries.map((item) => item.name).sort();
    assert.deepEqual(names, ['delta-manifest.json', ...manifest.files.map((item) => item.path)].sort(), '清单与 zip 条目双向一致');
    assert.deepEqual(JSON.parse(entries.find((item) => item.name === 'delta-manifest.json').data.toString()), manifest);
    for (const item of manifest.files) {
      const data = entries.find((entry) => entry.name === item.path).data;
      assert.equal(sha256(data), item.sha256);
      const rel = item.path.slice('scripts/'.length);
      if (Object.prototype.hasOwnProperty.call(currentFiles, rel)) assert.equal(data.toString(), String(currentFiles[rel]));
    }
  }
});

test('daemon.js 未变化也强制写入 files；delta 不小于对应 Runtime 体积时整体跳过', () => {
  const files = {
    'daemon.js': "const DAEMON_VERSION = '5.2.0.25';\n",
    'inject.js': 'same',
    'data.bin': blob('bulk'),
  };
  const forced = delta.buildDeltaArtifacts({ version: TO, from: FROM, currentZips: zipSet(files), previousZips: zipSet(files) });
  assert.equal(forced.generated, true);
  assert.deepEqual(forced.products[0].manifest.files.map((item) => item.path), ['scripts/daemon.js']);
  assert.deepEqual(forced.products[0].manifest.removed, []);
  assert.equal(forced.products[0].manifest.files[0].sha256, sha256(files['daemon.js']));

  const tiny = { 'daemon.js': '' };
  const skipped = delta.buildDeltaArtifacts({ version: TO, from: FROM, currentZips: zipSet(tiny), previousZips: zipSet(tiny) });
  assert.equal(skipped.generated, false);
  assert.equal(skipped.reason, 'delta-not-smaller');
});

test('路径安全：拒绝越界/保留路径与运行时受保护文件，大小写重复条目拒绝', () => {
  for (const good of ['scripts/daemon.js', 'scripts/assets/logo.svg', 'scripts/win/workdaddy.iss', 'scripts/a.b/c_d-e.js']) {
    assert.equal(delta.validateDeltaPath(good), good);
  }
  const bad = [
    'daemon.js', '/scripts/a.js', 'scripts\\a.js', 'scripts/../evil.js', 'scripts/a/./b.js',
    'scripts/a:b.js', 'scripts/CON', 'scripts/sub/aux.txt', 'scripts/tail.', 'scripts/tail ',
    'scripts/control\u0001.js', 'scripts/\u4e2d\u6587.js', 'scripts/runtime/node/node.exe', 'scripts/con.txt',
  ];
  for (const value of bad) assert.throws(() => delta.validateDeltaPath(value), /delta 路径/, value);
  for (const protectedPath of ['scripts/runtime/a.js', 'scripts/apply-update.ps1', 'scripts/windows-process-boundary.ps1',
    'scripts/launcher.cmd', 'scripts/win/workdaddy.iss', 'scripts/launcher-x.vbs']) {
    assert.equal(delta.isProtectedDeltaPath(protectedPath), true, protectedPath);
  }
  assert.equal(delta.isProtectedDeltaPath('scripts/inject.js'), false);
  const daemonFiles = { 'daemon.js': 'x', 'data.bin': blob('x') };
  for (const forbidden of ['scripts/runtime/x.js', 'scripts/apply-update.ps1', 'scripts/launcher.cmd']) {
    const zip = writeZipEntries([
      { name: 'scripts/daemon.js', data: daemonFiles['daemon.js'] },
      { name: forbidden, data: 'bad' },
      { name: 'scripts/data.bin', data: daemonFiles['data.bin'] },
    ]);
    assert.throws(() => delta.buildDeltaArtifacts({
      version: TO, from: FROM,
      currentZips: new Map(PRODUCT_IDS.map((id) => [id, zip])),
      previousZips: new Map(PRODUCT_IDS.map((id) => [id, zip])),
    }), /runtime|受保护|保留/, forbidden);
  }
});

test('跳过规则：扣留目标版本跳过、from 为扣留版本仍生成、缺任一产品基线整体跳过', () => {
  const files = { 'daemon.js': "const DAEMON_VERSION = '5.2.0.23';\n", 'data.bin': blob('x') };
  const withheld = delta.buildDeltaArtifacts({ version: '5.2.0.22', from: '5.2.0.21', currentZips: new Map(), previousZips: new Map() });
  assert.deepEqual([withheld.generated, withheld.reason], [false, 'withheld-version']);
  const fromWithheld = delta.buildDeltaArtifacts({ version: '5.2.0.23', from: '5.2.0.22', currentZips: zipSet(files), previousZips: zipSet(files) });
  assert.equal(fromWithheld.generated, true);
  assert.equal(fromWithheld.products[0].manifest.from, '5.2.0.22');
  const previous = zipSet(files);
  previous.delete('codebuddy-intl');
  const missing = delta.buildDeltaArtifacts({ version: '5.2.0.23', from: '5.2.0.22', currentZips: zipSet(files), previousZips: previous });
  assert.equal(missing.generated, false);
  assert.equal(missing.reason, 'missing-runtime');
  assert.ok(missing.missing.includes('previous:codebuddy-intl'));
  assert.throws(() => delta.buildDeltaArtifacts({ version: TO, from: TO, currentZips: zipSet(files), previousZips: zipSet(files) }), /小于/);
  assert.throws(() => delta.buildDeltaArtifacts({ version: 'bad', from: FROM }), /版本号无效/);
});

test('上一版 Release 选择：排除 draft/prerelease/当前版本，按实际 4 个 Runtime 资产判定', () => {
  const releaseWith = (tag, version) => ({
    tag_name: tag, draft: false, prerelease: false,
    assets: PRODUCT_IDS.map((id) => ({
      name: `${BUILD_PRODUCTS[id].assetPrefix}-Runtime-${version}.zip`,
      browser_download_url: `https://example.test/${tag}/${id}.zip`, size: 10,
    })),
  });
  const releases = [
    { ...releaseWith('v5.2.0.22', '5.2.0.22'), draft: true },
    { ...releaseWith('v5.2.0.21', '5.2.0.21'), prerelease: true },
    releaseWith('v5.2.0.24', '5.2.0.24'),
    { ...releaseWith('v5.2.0.23', '5.2.0.23'), assets: releaseWith('v5.2.0.23', '5.2.0.23').assets.slice(0, 3) },
    releaseWith('v5.2.0.20', '5.2.0.20'),
  ];
  const picked = delta.selectPreviousRelease(releases, { version: '5.2.0.24' });
  assert.equal(picked.tag, 'v5.2.0.20');
  assert.equal(picked.version, '5.2.0.20');
  assert.deepEqual(Object.keys(picked.runtimeAssets).sort(), PRODUCT_IDS.slice().sort());
  const none = delta.selectPreviousRelease(releases, { version: '5.2.0.20' });
  assert.equal(none, null);
});

test('runDeltaBuild 落盘 4 个 delta 与 delta-meta.json；CLI 正常退出，缺基线跳过不写半份', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-delta-build-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const currentDir = path.join(dir, 'current');
  const previousDir = path.join(dir, 'previous');
  const outDir = path.join(dir, 'out');
  fs.mkdirSync(currentDir, { recursive: true });
  fs.mkdirSync(previousDir, { recursive: true });
  const currentFiles = { 'daemon.js': "const DAEMON_VERSION = '5.2.0.25';\n", 'inject.js': 'new', 'data.bin': blob('c') };
  const previousFiles = { 'daemon.js': "const DAEMON_VERSION = '5.2.0.24';\n", 'inject.js': 'old', 'data.bin': blob('c') };
  for (const [id, prefix] of Object.entries(Object.fromEntries(PRODUCT_IDS.map((pid) => [pid, BUILD_PRODUCTS[pid].assetPrefix])))) {
    fs.writeFileSync(path.join(currentDir, `${prefix}-Runtime-${TO}.zip`), runtimeZip(currentFiles));
    fs.writeFileSync(path.join(previousDir, `${prefix}-Runtime-${FROM}.zip`), runtimeZip(previousFiles));
  }
  const summary = delta.runDeltaBuild({ version: TO, from: FROM, currentDir, previousDir, outDir });
  assert.equal(summary.generated, true);
  const meta = JSON.parse(fs.readFileSync(path.join(outDir, 'delta-meta.json'), 'utf8'));
  assert.deepEqual([meta.schema, meta.from, meta.to], [1, FROM, TO]);
  assert.deepEqual(Object.keys(meta.products).sort(), PRODUCT_IDS.slice().sort());
  for (const item of summary.products) {
    const zip = fs.readFileSync(path.join(outDir, item.asset));
    assert.equal(zip.length, item.size);
    assert.equal(sha256(zip), item.sha256);
    assert.deepEqual(meta.products[item.profile], { asset: item.asset, size: item.size, sha256: item.sha256 });
    const manifest = JSON.parse(readZipEntries(zip).find((entry) => entry.name === 'delta-manifest.json').data.toString());
    assert.equal(manifest.profile, item.profile);
    assert.ok(manifest.files.some((file) => file.path === 'scripts/daemon.js'));
  }
  const cli = spawnSync(process.execPath, [
    'scripts/build-win-delta.js', '--version', TO, '--from', FROM,
    '--current-dir', currentDir, '--previous-dir', previousDir, '--out-dir', path.join(dir, 'out-cli'), '--json',
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout.trim()).generated, true);

  const emptyPrev = path.join(dir, 'empty-prev');
  fs.mkdirSync(emptyPrev, { recursive: true });
  const skippedOut = path.join(dir, 'out-skipped');
  fs.mkdirSync(skippedOut, { recursive: true });
  fs.writeFileSync(path.join(skippedOut, 'delta-meta.json'), '{"stale":true}');
  const skipped = delta.runDeltaBuild({ version: TO, from: FROM, currentDir, previousDir: emptyPrev, outDir: skippedOut });
  assert.deepEqual([skipped.generated, skipped.reason], [false, 'missing-runtime']);
  assert.equal(fs.existsSync(path.join(skippedOut, 'delta-meta.json')), false, '跳过时清理旧 delta-meta.json');
  const cliSkip = spawnSync(process.execPath, [
    'scripts/build-win-delta.js', '--version', TO, '--from', FROM,
    '--current-dir', currentDir, '--previous-dir', emptyPrev, '--out-dir', path.join(dir, 'out-cli-skip'),
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(cliSkip.status, 0, cliSkip.stderr);
  const cliSkipJson = JSON.parse(cliSkip.stdout.trim());
  assert.deepEqual([cliSkipJson.generated, cliSkipJson.reason], [false, 'missing-runtime']);
});

test('Gitee 本地发布路径：用 GitHub 上一版 Runtime 资产生成本地 delta，拿不到基线则跳过', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-gitee-delta-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const assetDir = path.join(dir, 'assets');
  const cacheDir = path.join(dir, 'cache');
  fs.mkdirSync(assetDir, { recursive: true });
  const currentFiles = { 'daemon.js': "const DAEMON_VERSION = '5.2.0.25';\n", 'inject.js': 'new', 'data.bin': blob('c') };
  const previousFiles = { 'daemon.js': "const DAEMON_VERSION = '5.2.0.24';\n", 'inject.js': 'old', 'data.bin': blob('c') };
  const previousZips = new Map();
  for (const id of PRODUCT_IDS) {
    const prefix = BUILD_PRODUCTS[id].assetPrefix;
    fs.writeFileSync(path.join(assetDir, `${prefix}-Runtime-${TO}.zip`), runtimeZip(currentFiles));
    previousZips.set(`${prefix}-Runtime-${FROM}.zip`, runtimeZip(previousFiles));
  }
  const releases = [{
    tag_name: 'v' + FROM, draft: false, prerelease: false,
    assets: Array.from(previousZips.entries()).map(([name, buffer]) => ({
      name, size: buffer.length, digest: 'sha256:' + sha256(buffer),
      browser_download_url: 'https://example.test/prev/' + encodeURIComponent(name),
    })),
  }];
  const fetchImpl = async (url) => {
    const value = String(url);
    if (value.includes('/releases?per_page=100')) return new Response(JSON.stringify(releases), { status: 200 });
    if (value.startsWith('https://example.test/prev/')) {
      return new Response(previousZips.get(decodeURIComponent(value.split('/').pop())), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
  const logs = [];
  const result = await generateLocalDeltaForPublish({
    version: TO, platforms: ['windows', 'macos'], assetDirs: [assetDir], cacheDir,
    log: (line) => logs.push(line), fetchImpl, env: {}, repo: 'test/repo',
  });
  assert.equal(result.generated, true);
  assert.equal(result.from, FROM);
  assert.equal(result.products.length, 4);
  for (const product of result.products) {
    assert.ok(fs.existsSync(path.join(assetDir, product.asset)), product.asset);
  }
  assert.ok(logs.some((line) => line.includes('已生成本地增量包')));

  const missing = await generateLocalDeltaForPublish({
    version: TO, platforms: ['windows', 'macos'], assetDirs: [assetDir], cacheDir: path.join(dir, 'cache-empty'),
    log: () => {}, fetchImpl: async () => new Response('[]', { status: 200 }), env: {}, repo: 'test/repo',
  });
  assert.deepEqual([missing.generated, missing.reason], [false, 'no-previous-release']);
});
