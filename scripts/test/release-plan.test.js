'use strict';

// 发布判定：版本变化/资产不完整触发重建；带 4 个 delta 的 30 资产版本与基础 26 资产都算完整。
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

const { planRelease, acceptedAssetCounts, EXPECTED_ASSETS } = require('../release-plan.js');
const { expectedReleaseAssetCounts } = require('../update-manifest.js');

const ROOT = path.resolve(__dirname, '..', '..');

test('release-plan 接受 26 与 30 个资产，并保留 EXPECTED_ASSETS 兼容导出', () => {
  assert.equal(EXPECTED_ASSETS, 26);
  const accept = (version) => Array.from(acceptedAssetCounts(version)).sort((a, b) => a - b);
  assert.deepEqual(accept('5.2.0.25'), [26, 30]);
  assert.deepEqual(accept('5.2.0.22'), [26], '过渡版本不生成 delta，只接受 26');
  assert.equal(expectedReleaseAssetCounts({ version: '5.2.0.25', deltaGenerated: true }).assets, 30);
});

test('planRelease 按版本变化、资产完整性与 force 判定', () => {
  const plan = (overrides) => planRelease({ version: '5.2.0.25', ...overrides });
  assert.deepEqual(plan({ tagExists: false, assetCount: -1 }), { release: true, reason: 'version-changed' });
  for (const assetCount of [26, 30]) {
    assert.deepEqual(plan({ tagExists: true, assetCount }), { release: false, reason: 'already-released' });
    assert.deepEqual(plan({ tagExists: true, assetCount, force: true }), { release: true, reason: 'forced' });
  }
  for (const assetCount of [-1, 0, 24, 25, 28, 29, 31]) {
    assert.deepEqual(plan({ tagExists: true, assetCount }), { release: true, reason: 'incomplete-assets' }, String(assetCount));
  }
  assert.deepEqual(plan({ version: '5.2.0.22', tagExists: true, assetCount: 26 }), { release: false, reason: 'already-released' });
  assert.deepEqual(plan({ version: '5.2.0.22', tagExists: true, assetCount: 30 }), { release: true, reason: 'incomplete-assets' });
  assert.throws(() => plan({ version: '', tagExists: true, assetCount: 26 }), /版本号无效/);
  assert.throws(() => plan({ version: 'v5.2.0.25', tagExists: true, assetCount: 26 }), /版本号无效/);
});

test('planRelease CLI 输出机器可读决策，30 资产视为已发布', () => {
  const run = (assetCount) => spawnSync(process.execPath, [
    'scripts/release-plan.js', '--version', '5.2.0.25', '--tag-exists', 'true', '--asset-count', String(assetCount),
  ], { cwd: ROOT, encoding: 'utf8' });
  const full = run(30);
  assert.equal(full.status, 0, full.stderr);
  assert.match(full.stdout, /^release=false$/m);
  assert.match(full.stdout, /^reason=already-released$/m);
  const incomplete = run(28);
  assert.equal(incomplete.status, 0, incomplete.stderr);
  assert.match(incomplete.stdout, /^release=true$/m);
  assert.match(incomplete.stdout, /^reason=incomplete-assets$/m);
  const bad = spawnSync(process.execPath, ['scripts/release-plan.js', '--version', '5.2.0.25', '--tag-exists', 'true', '--asset-count', 'abc'], { cwd: ROOT, encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
});
