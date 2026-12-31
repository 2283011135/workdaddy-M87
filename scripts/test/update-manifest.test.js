'use strict';

// 更新发布清单：发布端生成并校验清单，客户端优先按清单解析资产，缺失或版本不符时回退前缀白名单。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

const {
  MANIFEST_ASSET, MANIFEST_SCHEMA, PRODUCT_IDS, manifestSlots, expectedAssetNames,
  buildUpdateManifest, generateManifestFromDir, sha256File, main,
  deltaSlotName, deltaSlots, expectedReleaseAssetCounts, isVersionWithheld,
} = require('../update-manifest.js');
const {
  parseUpdateManifest, selectManifestEntry, resolveReleaseAsset, releaseAssetPrefixesFor, compareVersions,
} = require('../update-service.js');
const { BUILD_PRODUCTS } = require('../profiles.js');
const VERSION = '5.2.0.16';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const sampleFiles = (version = VERSION) => expectedAssetNames(version).map((name, index) => ({ name, size: 100 + index, sha256: sha(name) }));
const sampleDeltaMeta = (overrides = {}) => ({
  schema: 1, from: '5.2.0.15', to: VERSION,
  products: Object.fromEntries(PRODUCT_IDS.map((id) => [id, {
    asset: deltaSlotName(BUILD_PRODUCTS[id].assetPrefix, VERSION), size: 50, sha256: 'c'.repeat(64),
  }])),
  ...overrides,
});
const sampleManifest = (overrides = {}) => ({
  schema: MANIFEST_SCHEMA, version: VERSION,
  products: {
    'workbuddy-cn': {
      windows: {
        setup: { asset: `WorkDaddy-CN-Setup-${VERSION}.exe`, size: 11, sha256: HASH_A },
        portable: { asset: `WorkDaddy-CN-Portable-${VERSION}.zip`, size: 12, sha256: HASH_B },
        runtime: { asset: `WorkDaddy-CN-Runtime-${VERSION}.zip`, size: 10, sha256: HASH_A },
      },
      linux: { amd64: { asset: `WorkDaddy-CN_${VERSION}_amd64.deb`, size: 13, sha256: HASH_A }, arm64: { asset: `WorkDaddy-CN_${VERSION}_arm64.deb`, size: 14, sha256: HASH_B } },
      macos: { dmg: { asset: `workdaddy-cn-${VERSION}.dmg`, size: 15, sha256: HASH_A } },
    },
  },
  ...overrides,
});
test('清单槽位覆盖四产品 24 个统一命名资产且无别名副本', () => {
  const names = expectedAssetNames(VERSION);
  assert.deepEqual([manifestSlots(VERSION).length, new Set(names).size], [24, 24]);
  assert.ok(!names.some((name) => /WorkDaddy-Code|CodeDaddy-Code/.test(name)));
  for (const id of PRODUCT_IDS) {
    const product = BUILD_PRODUCTS[id];
    assert.ok(product, `缺少产品 ${id}`);
    for (const suffix of [`-Setup-${VERSION}.exe`, `-Portable-${VERSION}.zip`, `-Runtime-${VERSION}.zip`, `_${VERSION}_amd64.deb`, `_${VERSION}_arm64.deb`]) {
      assert.ok(names.includes(product.assetPrefix + suffix));
    }
    assert.ok(names.includes(`${product.packageName}-${VERSION}.dmg`));
  }
});

test('buildUpdateManifest 生成清单并拒绝非法摘要、无关文件与缺失版本', () => {
  const files = sampleFiles().concat([
    { name: 'unrelated.txt', size: 1, sha256: HASH_A },
    { name: `WorkDaddy-CN-Setup-${VERSION}.exe`, size: 9, sha256: 'not-a-hash' },
  ]);
  const manifest = buildUpdateManifest({ version: VERSION, files });
  assert.equal(manifest.schema, MANIFEST_SCHEMA);
  assert.deepEqual(Object.keys(manifest.products).sort(), PRODUCT_IDS.slice().sort());
  const cn = manifest.products['workbuddy-cn'];
  assert.equal(cn.windows.setup.sha256, sha(`WorkDaddy-CN-Setup-${VERSION}.exe`), '非法摘要不能覆盖真实摘要');
  assert.equal(cn.windows.setup.size, 100);
  assert.throws(() => buildUpdateManifest({ version: 'bad', files }), /版本号无效/);
  assert.throws(() => buildUpdateManifest({ version: VERSION, files: [{ name: 'other.bin', size: 1, sha256: HASH_A }] }), /没有找到与版本/);
  const partial = buildUpdateManifest({ version: VERSION, files: [{ name: `WorkDaddy-AI-Setup-${VERSION}.exe`, size: 5, sha256: HASH_A }] });
  assert.deepEqual([Object.keys(partial.products), partial.products['workbuddy-ai'].windows.portable], [['workbuddy-ai'], undefined]);
});

test('generateManifestFromDir 与 CLI 入口跨目录生成清单', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-manifest-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const winDir = path.join(dir, 'windows');
  const linuxDir = path.join(dir, 'linux');
  const macDir = path.join(dir, 'macos');
  const expected = new Map();
  for (const file of sampleFiles()) {
    const payload = Buffer.from('payload:' + file.name);
    const target = /\.(exe|zip)$/.test(file.name) ? winDir : file.name.endsWith('.deb') ? linuxDir : macDir;
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, file.name), payload);
    expected.set(file.name, sha(payload));
  }
  fs.writeFileSync(path.join(winDir, 'unrelated.txt'), 'ignore');
  fs.writeFileSync(path.join(winDir, `WorkDaddy-Code-CN-Setup-${VERSION}.exe`), 'alias');
  const outFile = path.join(dir, 'out', MANIFEST_ASSET);
  const result = generateManifestFromDir({ version: VERSION, dirs: [winDir, linuxDir, macDir], outFile });
  assert.equal(result.count, 24);
  const written = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  assert.equal(written.products['workbuddy-cn'].windows.setup.sha256, expected.get(`WorkDaddy-CN-Setup-${VERSION}.exe`));
  assert.equal(written.products['codebuddy-intl'].macos.dmg.asset, `codedaddy-ai-${VERSION}.dmg`);
  assert.equal(await sha256File(path.join(winDir, expected.keys().next().value)), expected.get(expected.keys().next().value));
  const cliOut = path.join(dir, 'cli-manifest.json');
  assert.equal(main(['--version', VERSION, '--dir', winDir, '--dir', linuxDir, '--dir', macDir, '--out', cliOut]), 0);
  assert.equal(JSON.parse(fs.readFileSync(cliOut, 'utf8')).version, VERSION);
  assert.equal(main(['--version', VERSION]), 2, '缺少 --dir 返回用法错误');
});

test('独立应用改版版本只发布完整安装包，不带轻量更新槽位', () => {
  const names = expectedAssetNames('5.2.0.22');
  assert.equal(manifestSlots('5.2.0.22').length, 20, '5.2.0.22 不应有 runtime 槽位');
  assert.ok(!names.some((name) => /-Runtime-5\.2\.0\.22\.zip$/.test(name)), '旧客户端不能拿到只换脚本的轻量包');
  assert.ok(names.includes('WorkDaddy-CN-Setup-5.2.0.22.exe'));
  const next = manifestSlots('5.2.0.23');
  assert.equal(next.length, 24, '后续版本恢复轻量更新槽位');
  assert.ok(next.some((slot) => slot.slot === 'runtime'));
});

test('parseUpdateManifest 严格校验，任一槽位不合法整份拒绝', () => {
  const valid = sampleManifest();
  assert.deepEqual(parseUpdateManifest(JSON.stringify(valid)), valid);
  for (const bad of [
    '{bad json', null, sampleManifest({ schema: 2 }), sampleManifest({ version: 'v5.2.0.16' }),
    sampleManifest({ products: {} }), sampleManifest({ products: { 'workbuddy-cn': {} } }),
  ]) assert.equal(parseUpdateManifest(bad), null);
  const mutate = (fn) => {
    const manifest = sampleManifest();
    fn(manifest.products['workbuddy-cn']);
    return parseUpdateManifest(manifest);
  };
  for (const fn of [
    (p) => { p.windows.setup.asset = '../evil.exe'; }, (p) => { p.windows.setup.asset = MANIFEST_ASSET; },
    (p) => { p.windows.setup.sha256 = 'xyz'; }, (p) => { p.windows = 'oops'; },
  ]) assert.equal(mutate(fn), null);
  const onlyWindows = parseUpdateManifest({
    schema: MANIFEST_SCHEMA, version: VERSION,
    products: { 'workbuddy-cn': { windows: { setup: { asset: `WorkDaddy-CN-Setup-${VERSION}.exe`, size: 1, sha256: HASH_A } } } },
  });
  assert.equal(onlyWindows.products['workbuddy-cn'].linux, undefined);
});

test('selectManifestEntry 按 profile、平台、打包方式与架构取条目', () => {
  const manifest = parseUpdateManifest(sampleManifest());
  const pick = (options) => selectManifestEntry(manifest, { profileId: 'workbuddy-cn', ...options });
  assert.equal(pick({}).asset, `WorkDaddy-CN-Setup-${VERSION}.exe`);
  assert.equal(pick({ portable: true }).asset, `WorkDaddy-CN-Portable-${VERSION}.zip`);
  assert.equal(pick({ runtime: true }).asset, `WorkDaddy-CN-Runtime-${VERSION}.zip`);
  assert.equal(pick({ deb: true, arch: 'x64' }).asset, `WorkDaddy-CN_${VERSION}_amd64.deb`);
  assert.equal(pick({ deb: true, arch: 'arm64' }).asset, `WorkDaddy-CN_${VERSION}_arm64.deb`);
  assert.equal(pick({ dmg: true }).asset, `workdaddy-cn-${VERSION}.dmg`);
  assert.equal(selectManifestEntry(manifest, { profileId: 'workbuddy-ai' }), null, '不能借用别的产品条目');
  assert.deepEqual([pick({ deb: true, arch: 'mips' }), selectManifestEntry(null, { profileId: 'workbuddy-cn' })], [null, null]);
});

test('resolveReleaseAsset 清单优先，缺项不回退；无清单或版本不符回退前缀白名单', () => {
  const download = (name, size) => ({ name, size, browser_download_url: `https://github.com/org/repo/releases/download/v${VERSION}/${name}` });
  const release = {
    tag_name: 'v' + VERSION,
    assets: [download('Renamed-Installer-CN.exe', 999), download(`WorkDaddy-CN-Setup-${VERSION}.exe`, 100)],
  };
  const manifest = parseUpdateManifest(sampleManifest({
    products: { 'workbuddy-cn': { windows: { setup: { asset: 'Renamed-Installer-CN.exe', size: 999, sha256: HASH_A } } } },
  }));
  const resolved = resolveReleaseAsset(release, { profileId: 'workbuddy-cn', manifest });
  assert.deepEqual(
    { name: resolved.asset.name, sha256: resolved.sha256, size: resolved.size, fromManifest: resolved.fromManifest },
    { name: 'Renamed-Installer-CN.exe', sha256: HASH_A, size: 999, fromManifest: true },
  );
  assert.equal(resolveReleaseAsset(release, { profileId: 'workbuddy-ai', manifest }), null, '清单缺产品不回退猜测');
  assert.equal(resolveReleaseAsset(release, { profileId: 'workbuddy-cn', portable: true, manifest }), null);
  const absent = parseUpdateManifest(sampleManifest({
    products: { 'workbuddy-cn': { windows: { setup: { asset: 'NotUploaded.exe', size: 1, sha256: HASH_A } } } },
  }));
  assert.equal(resolveReleaseAsset(release, { profileId: 'workbuddy-cn', manifest: absent }), null);

  const fallback = resolveReleaseAsset(release, { profileId: 'workbuddy-cn' });
  assert.deepEqual({ name: fallback.asset.name, sha256: fallback.sha256, fromManifest: fallback.fromManifest },
    { name: `WorkDaddy-CN-Setup-${VERSION}.exe`, sha256: null, fromManifest: false });
  const stale = resolveReleaseAsset(release, { profileId: 'workbuddy-cn', manifest: sampleManifest({ version: '5.2.0.15' }) });
  assert.equal(stale.fromManifest, false);
  assert.ok(releaseAssetPrefixesFor('workbuddy-cn').includes('WorkDaddy'));
  const oldName = 'workdaddy-Setup-5.2.0.10.exe';
  const historical = {
    tag_name: 'v5.2.0.10',
    assets: [{ name: oldName, size: 50, browser_download_url: `https://github.com/org/repo/releases/download/v5.2.0.10/${oldName}` }],
  };
  assert.equal(resolveReleaseAsset(historical, { profileId: 'workbuddy-cn' }).asset.name, 'workdaddy-Setup-5.2.0.10.exe');
});

test('轻量运行时包只按清单 runtime 槽位解析，禁止按文件名猜测', () => {
  const manifest = parseUpdateManifest(sampleManifest());
  const assetName = `WorkDaddy-CN-Runtime-${VERSION}.zip`;
  const release = {
    tag_name: `v${VERSION}`,
    assets: [{
      name: assetName,
      size: 10,
      browser_download_url: `https://github.com/org/repo/releases/download/v${VERSION}/${assetName}`,
    }],
  };
  const runtime = resolveReleaseAsset(release, { profileId: 'workbuddy-cn', runtime: true, manifest });
  assert.equal(runtime.asset.name, assetName);
  assert.equal(runtime.sha256, HASH_A);
  assert.equal(runtime.fromManifest, true);
  assert.equal(resolveReleaseAsset(release, { profileId: 'workbuddy-cn', runtime: true }), null);
  assert.equal(resolveReleaseAsset(release, { profileId: 'workbuddy-cn', manifest }), null, 'setup 槽位缺失时不能误拿 runtime 包');
});

test('任意版本位递增都算新版本，同版本为 0', () => {
  for (const newer of ['5.2.0.17', '5.2.1', '5.3.0', '5.2.0.16.1']) assert.equal(compareVersions(newer, '5.2.0.16'), 1, newer);
  assert.equal(compareVersions('5.2.0.16', '5.2.0.16'), 0);
});

test('delta 槽位：四产品齐全、from 小于目标版本、基础槽位顺序不变', () => {
  assert.equal(deltaSlotName('WorkDaddy-CN', VERSION), `WorkDaddy-CN-Delta-${VERSION}.zip`);
  assert.deepEqual(deltaSlots(VERSION).map((slot) => slot.name),
    PRODUCT_IDS.map((id) => `${BUILD_PRODUCTS[id].assetPrefix}-Delta-${VERSION}.zip`));
  const manifest = buildUpdateManifest({ version: VERSION, files: sampleFiles(), deltaMeta: sampleDeltaMeta() });
  assert.equal(manifest.schema, MANIFEST_SCHEMA);
  for (const id of PRODUCT_IDS) {
    const entry = manifest.products[id].windows.delta;
    assert.deepEqual(entry, {
      asset: deltaSlotName(BUILD_PRODUCTS[id].assetPrefix, VERSION), from: '5.2.0.15', size: 50, sha256: 'c'.repeat(64),
    });
    assert.deepEqual(Object.keys(manifest.products[id].windows), ['setup', 'portable', 'runtime', 'delta']);
  }
  assert.equal(buildUpdateManifest({ version: VERSION, files: sampleFiles() }).products['workbuddy-cn'].windows.delta, undefined);
});

test('deltaMeta 严格校验：任何一项非法都整份拒绝，不产出半份清单', () => {
  const files = sampleFiles();
  const mutate = (fn) => { const meta = sampleDeltaMeta(); fn(meta); return meta; };
  const invalid = [
    mutate((m) => { m.to = '5.2.0.99'; }),
    mutate((m) => { m.from = VERSION; }),
    mutate((m) => { m.from = '5.2.0.17'; }),
    mutate((m) => { m.from = 'v5.2.0.15'; }),
    mutate((m) => { delete m.products['codebuddy-intl']; }),
    mutate((m) => { m.products['workbuddy-cn'].asset = 'Other-Delta.zip'; }),
    mutate((m) => { m.products['workbuddy-cn'].sha256 = 'not-a-hash'; }),
    mutate((m) => { m.products['workbuddy-cn'].size = -1; }),
    mutate((m) => { m.products['workbuddy-cn'].size = 1.5; }),
    mutate((m) => { m.schema = 2; }),
    {},
  ];
  for (const meta of invalid) {
    assert.throws(() => buildUpdateManifest({ version: VERSION, files, deltaMeta: meta }), /deltaMeta|delta/);
  }
  assert.throws(() => buildUpdateManifest({ version: VERSION, files, deltaMeta: [] }), /deltaMeta/);
});

test('扣留版本拒绝 delta：有 deltaMeta 抛错，无 deltaMeta 只省略 runtime/delta 槽位', () => {
  const withheld = '5.2.0.22';
  assert.equal(isVersionWithheld(withheld), true);
  assert.equal(isVersionWithheld(VERSION), false);
  const files = sampleFiles(withheld);
  const manifest = buildUpdateManifest({ version: withheld, files });
  assert.equal(Object.keys(manifest.products['workbuddy-cn'].windows).join(','), 'setup,portable');
  const meta = sampleDeltaMeta({ to: withheld });
  for (const id of PRODUCT_IDS) meta.products[id].asset = deltaSlotName(BUILD_PRODUCTS[id].assetPrefix, withheld);
  assert.throws(() => buildUpdateManifest({ version: withheld, files, deltaMeta: meta }), /RUNTIME_WITHHELD_VERSIONS/);
});

test('parseUpdateManifest 单个产品 delta 非法只忽略该 delta，基础槽位仍保持严格', () => {
  const manifest = buildUpdateManifest({ version: VERSION, files: sampleFiles(), deltaMeta: sampleDeltaMeta() });
  const clean = parseUpdateManifest(JSON.stringify(manifest));
  assert.equal(clean.products['workbuddy-cn'].windows.delta.from, '5.2.0.15');
  const drop = (fn) => {
    const copy = JSON.parse(JSON.stringify(manifest));
    fn(copy.products['workbuddy-cn'].windows.delta);
    const parsed = parseUpdateManifest(copy);
    assert.ok(parsed, '局部 delta 非法不能导致整份清单失效');
    assert.equal(parsed.products['workbuddy-cn'].windows.delta, undefined);
    assert.ok(parsed.products['workbuddy-cn'].windows.setup);
    assert.ok(parsed.products['workbuddy-ai'].windows.delta, '其它产品 delta 仍生效');
    return parsed;
  };
  drop((delta) => { delta.asset = '../evil.zip'; });
  drop((delta) => { delta.from = VERSION; });
  drop((delta) => { delta.from = 'bad'; });
  drop((delta) => { delta.sha256 = 'xyz'; });
  const brokenBase = JSON.parse(JSON.stringify(manifest));
  brokenBase.products['workbuddy-cn'].windows.setup.sha256 = 'xyz';
  assert.equal(parseUpdateManifest(brokenBase), null, '基础槽位非法仍整份拒绝');
  const selected = selectManifestEntry(clean, { profileId: 'workbuddy-cn', delta: true });
  assert.deepEqual([selected.asset, selected.from], [`WorkDaddy-CN-Delta-${VERSION}.zip`, '5.2.0.15']);
});

test('expectedReleaseAssetCounts：资产 26/30 与清单条目 20/24/28', () => {
  assert.deepEqual(expectedReleaseAssetCounts({ version: '5.2.0.25', deltaGenerated: false }), { assets: 26, manifestEntries: 24 });
  assert.deepEqual(expectedReleaseAssetCounts({ version: '5.2.0.25', deltaGenerated: true }), { assets: 30, manifestEntries: 28 });
  assert.deepEqual(expectedReleaseAssetCounts({ version: '5.2.0.22', deltaGenerated: false }), { assets: 26, manifestEntries: 20 });
  assert.throws(() => expectedReleaseAssetCounts({ version: '5.2.0.22', deltaGenerated: true }), /RUNTIME_WITHHELD_VERSIONS/);
  assert.throws(() => expectedReleaseAssetCounts({ version: 'bad' }), /版本号无效/);
});

test('generateManifestFromDir 与 CLI 支持 deltaMeta/--delta-meta 及计数参数', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-delta-manifest-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const winDir = path.join(dir, 'windows');
  fs.mkdirSync(winDir, { recursive: true });
  for (const file of sampleFiles()) fs.writeFileSync(path.join(winDir, file.name), Buffer.from('x:' + file.name));
  const metaPath = path.join(dir, 'delta-meta.json');
  fs.writeFileSync(metaPath, JSON.stringify(sampleDeltaMeta()));
  const outFile = path.join(dir, 'manifest.json');
  const result = generateManifestFromDir({ version: VERSION, dir: winDir, out: outFile, deltaMeta: sampleDeltaMeta() });
  assert.equal(result.count, 28);
  assert.equal(result.path, outFile);
  assert.equal(main(['--version', VERSION, '--dir', winDir, '--out', outFile, '--delta-meta', metaPath]), 0);
  const written = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  assert.equal(written.products['codebuddy-intl'].windows.delta.asset, `CodeDaddy-AI-Delta-${VERSION}.zip`);
  const run = (args) => spawnSync(process.execPath, ['scripts/update-manifest.js', ...args], { cwd: path.join(__dirname, '..', '..'), encoding: 'utf8' });
  assert.equal(run(['--version', '5.2.0.25', '--expected-count']).stdout.trim(), '24');
  assert.equal(run(['--version', '5.2.0.25', '--expected-count', '--with-delta']).stdout.trim(), '28');
  assert.equal(run(['--version', '5.2.0.22', '--expected-count']).stdout.trim(), '20');
  assert.equal(run(['--version', '5.2.0.25', '--expected-assets', '--with-delta']).stdout.trim(), '30');
  assert.equal(run(['--version', '5.2.0.22', '--expected-count', '--with-delta']).status, 2);
});
