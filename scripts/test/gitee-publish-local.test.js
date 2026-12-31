'use strict';

// 本地 Gitee 发布：资产核对、摘要复用/回退、上传顺序、标签安全与分片下载。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  parseArgs, resolveToken, fetchGithubRelease, planGiteeAssets, resolvePublishAssets,
  parseRemoteTagMap, buildMirrorRefspecs, mirrorRefsToGitee, fetchGiteeLogin, main, downloadToFile,
} = require('../gitee-publish-local.js');
const { CHECKSUM_ASSET } = require('../gitee-release-sync.js');

const VERSION = '5.2.0.10'; const TAG = 'v' + VERSION;
const PRODUCTS = ['WorkDaddy-CN', 'WorkDaddy-AI', 'CodeDaddy-CN', 'CodeDaddy-AI'];
const ASSETS = [
  ...PRODUCTS.flatMap((p) => [`${p}-Setup-${VERSION}.exe`, `${p}-Portable-${VERSION}.zip`, `${p}-Runtime-${VERSION}.zip`]),
  ...PRODUCTS.flatMap((p) => [`${p}_${VERSION}_amd64.deb`, `${p}_${VERSION}_arm64.deb`]),
  ...PRODUCTS.map((p) => `${p.toLowerCase()}-${VERSION}.dmg`), 'update-manifest.json', CHECKSUM_ASSET,
];
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-gitee-local-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir;
}

function fakeRelease(overrides = {}) {
  return {
    draft: false, prerelease: false, body: 'notes',
    assets: ASSETS.map((name) => ({ name, size: 100, digest: 'sha256:' + '0'.repeat(64), browser_download_url: 'https://example.test/' + name })),
    ...overrides,
  };
}

test('参数解析与令牌来源', () => {
  const defaults = parseArgs([], {});
  assert.deepEqual([defaults.version, defaults.repo, defaults.keep, defaults.verify, defaults.dryRun], ['', 'M87monster/workdaddy-M87', '1', true, false]);
  const parsed = parseArgs([
    '--version', VERSION, '--replace-existing', '--from-github',
    '--asset-dir', 'a', '--asset-dir', 'b', '--skip-refs', '--no-verify', '--dry-run',
  ], { GITEE_TOKEN: 'env-token' });
  assert.deepEqual([parsed.version, parsed.replaceExisting, parsed.fromGithub, parsed.assetDirs, parsed.skipRefs, parsed.verify, parsed.dryRun], [
    VERSION, true, true, ['a', 'b'], true, false, true,
  ]);
  assert.equal(resolveToken(parsed, {}, []), 'env-token');
  assert.equal(resolveToken({ token: '  ', assetDirs: [] }, {}, []), '');
  assert.throws(() => parseArgs(['--unknown'], {}), /未知参数/);
  assert.throws(() => parseArgs(['--version'], {}), /缺少取值/);
});

test('GitHub Release 资产按构建矩阵核对齐全', () => {
  const ok = planGiteeAssets({ release: fakeRelease(), version: VERSION, platforms: 'windows,macos' });
  assert.equal(ok.names.length, 16, 'Windows 12 个 + macOS 4 个');
  assert.ok(ok.names.includes('WorkDaddy-AI-Setup-5.2.0.10.exe') && ok.names.includes('WorkDaddy-CN-Setup-5.2.0.10.exe'));
  assert.ok(ok.names.includes('workdaddy-cn-5.2.0.10.dmg'));
  assert.ok(!ok.names.some((name) => name.endsWith('.deb')), 'Linux deb 不进 Gitee');
  assert.ok(!ok.names.includes(CHECKSUM_ASSET) && !ok.names.includes('update-manifest.json'));
  assert.throws(() => planGiteeAssets({ release: fakeRelease({ draft: true }), version: VERSION, platforms: 'windows,macos' }), /仍是草稿/);
  for (const missing of ['workdaddy-cn-5.2.0.10.dmg', 'update-manifest.json']) {
    const release = fakeRelease();
    release.assets = release.assets.filter((asset) => asset.name !== missing);
    assert.throws(() => planGiteeAssets({ release, version: VERSION, platforms: 'windows,macos' }), new RegExp('资产不完整.*' + missing.replace(/\./g, '\\.')));
  }
});

test('本地资产摘要一致才复用，不一致回退下载并重算校验', async (t) => {
  const dir = tempDir(t);
  const localDir = path.join(dir, 'local');
  fs.mkdirSync(localDir);
  const names = ['workdaddy-Setup-5.2.0.10.exe', 'workdaddy-Portable-5.2.0.10.zip', 'WorkDaddy-AI-Setup-5.2.0.10.exe'];
  const payloads = { [names[0]]: Buffer.from('official-setup'), [names[1]]: Buffer.from('official-portable'), [names[2]]: Buffer.from('official-alias') };
  fs.writeFileSync(path.join(localDir, names[0]), payloads[names[0]]);
  fs.writeFileSync(path.join(localDir, names[1]), Buffer.from('stale-local-build'));
  const assetsByName = new Map(names.map((name) => [name, {
    name, size: payloads[name].length, digest: 'sha256:' + sha256(payloads[name]), browser_download_url: 'https://example.test/' + name,
  }]));
  const downloads = [];
  const logs = [];
  const result = await resolvePublishAssets({
    options: { assetDirs: [], fromGithub: false, dryRun: false }, plan: { names, assetsByName }, tag: TAG,
    assetDirs: [localDir], cacheDir: path.join(dir, 'cache'), log: (line) => logs.push(line),
    fetchImpl: async (url) => { downloads.push(url); return new Response(payloads[url.split('/').pop()], { status: 200 }); },
  });
  assert.deepEqual([result.localUsed, result.downloaded.sort(), downloads.length], [[names[0]], [names[1], names[2]].sort(), 2], '只下载缺失或摘要不一致的资产');
  assert.ok(logs.some((line) => line.includes('摘要不一致，改用官方资产')));
  assert.deepEqual([result.files.length, result.files[3].name, result.entries.map((entry) => entry.name)], [4, CHECKSUM_ASSET, names.slice().sort()]);
  const lines = fs.readFileSync(result.checksumPath, 'utf8').trimEnd().split('\n');
  assert.equal(lines.length, 3);
  for (const name of names) assert.ok(lines.includes(sha256(payloads[name]) + '  ' + name), '校验行按实际上传内容计算: ' + name);
});

test('Gitee 镜像按实际上传文件重建 update-manifest.json 并最后上传校验文件', async (t) => {
  const dir = tempDir(t);
  const localDir = path.join(dir, 'local');
  fs.mkdirSync(localDir);
  const names = ASSETS.filter((name) => !name.endsWith('.deb') && name !== 'update-manifest.json' && name !== CHECKSUM_ASSET);
  const payloads = new Map();
  const assetsByName = new Map();
  for (const name of names) {
    const payload = Buffer.from('gitee-local:' + name);
    payloads.set(name, payload);
    fs.writeFileSync(path.join(localDir, name), payload);
    assetsByName.set(name, { name, size: payload.length + 99, digest: 'sha256:' + 'f'.repeat(64), browser_download_url: 'https://example.test/' + name });
  }
  const result = await resolvePublishAssets({
    options: { assetDirs: [localDir], fromGithub: false, dryRun: false },
    plan: { version: VERSION, names: names.slice().sort(), assetsByName }, tag: TAG,
    assetDirs: [localDir], cacheDir: path.join(dir, 'cache'), log: () => {},
    fetchImpl: async () => { throw new Error('显式本地目录不应下载'); },
  });
  const fileNames = result.files.map((file) => file.name);
  assert.deepEqual(fileNames.slice(-2), ['update-manifest.json', CHECKSUM_ASSET], '清单紧挨校验文件之前，校验最后上传');
  const manifest = JSON.parse(fs.readFileSync(result.manifestPath, 'utf8'));
  const cnSetup = manifest.products['workbuddy-cn'].windows.setup;
  assert.equal(manifest.version, VERSION);
  assert.equal(cnSetup.asset, 'WorkDaddy-CN-Setup-5.2.0.10.exe');
  assert.equal(cnSetup.sha256, sha256(payloads.get(cnSetup.asset)), '清单摘要按实际上传字节计算');
  assert.equal(manifest.products['codebuddy-intl'].macos.dmg.asset, 'codedaddy-ai-5.2.0.10.dmg');
  assert.equal(manifest.products['workbuddy-cn'].linux, undefined, '镜像不含 Linux deb，清单不能编造条目');
});

test('预演模式不下载也不创建缓存目录', async (t) => {
  const cacheDir = path.join(tempDir(t), 'cache');
  const name = 'workdaddy-Setup-5.2.0.10.exe';
  const result = await resolvePublishAssets({
    options: { assetDirs: [], fromGithub: true, dryRun: true },
    plan: { names: [name], assetsByName: new Map([[name, { name, size: 10, digest: '', browser_download_url: 'https://example.test/' + name }]]) },
    tag: TAG, assetDirs: [], cacheDir, log: () => {}, dryRun: true,
    fetchImpl: async () => { throw new Error('预演不应下载'); },
  });
  assert.deepEqual([result.pendingDownloads.length, result.files.length, fs.existsSync(cacheDir)], [1, 0, false]);
});

test('标签与分支同步：同提交跳过、缺失推送、不同提交拒绝覆盖', () => {
  const remote = parseRemoteTagMap([
    '1111111111111111111111111111111111111111\trefs/tags/v1',
    '2222222222222222222222222222222222222222\trefs/tags/v1^{}',
    '3333333333333333333333333333333333333333\trefs/tags/v2',
  ].join('\n'));
  assert.deepEqual([remote.get('refs/tags/v1'), remote.get('refs/tags/v2')], ['2'.repeat(40), '3'.repeat(40)], '按解引用后的提交比对');
  const localPeel = (tag) => ({ v1: '2'.repeat(40), v2: '4'.repeat(40), v3: '5'.repeat(40) }[tag]);
  const { refspecs, skippedTags } = buildMirrorRefspecs({
    remoteTags: remote, branchRefs: ['refs/remotes/origin/master', 'refs/remotes/origin/HEAD'], tagNames: ['v1', 'v3'], localPeel,
  });
  assert.deepEqual(skippedTags, ['v1']);
  assert.deepEqual(refspecs, ['refs/remotes/origin/master:refs/heads/master', 'refs/tags/v3:refs/tags/v3']);
  assert.throws(() => buildMirrorRefspecs({ remoteTags: remote, branchRefs: [], tagNames: ['v2'], localPeel }), /拒绝覆盖/);
});

test('分支同步：远端领先与同提交跳过、分叉拒绝覆盖', () => {
  const older = '1'.repeat(40); const ahead = '2'.repeat(40); const forked = '3'.repeat(40);
  const common = {
    remoteTags: new Map(), tagNames: ['v3'], localPeel: () => '5'.repeat(40),
    branchRefs: ['refs/remotes/origin/master', 'refs/remotes/origin/m87', 'refs/remotes/origin/HEAD'],
  };
  const { refspecs, skippedBranches } = buildMirrorRefspecs({
    ...common,
    remoteBranches: new Map([['refs/heads/master', ahead], ['refs/heads/m87', older]]),
    localBranchOid: () => older,
    isAncestor: (a, b) => a === older && b === ahead,
  });
  assert.deepEqual(skippedBranches, ['refs/heads/master', 'refs/heads/m87']);
  assert.deepEqual(refspecs, ['refs/tags/v3:refs/tags/v3']);
  assert.throws(() => buildMirrorRefspecs({
    ...common, branchRefs: ['refs/remotes/origin/master'], tagNames: [],
    remoteBranches: new Map([['refs/heads/master', ahead]]),
    localBranchOid: () => forked, isAncestor: () => false,
  }), /分支 refs\/heads\/master 在 Gitee 与本地分叉，拒绝覆盖/);
});

test('镜像同步遇到 Gitee 已领先的分支跳过回退并继续推送标签', (t) => {
  const dir = tempDir(t);
  const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const bare = path.join(dir, 'gitee.git');
  const local = path.join(dir, 'local');
  const other = path.join(dir, 'other');
  fs.mkdirSync(local); fs.mkdirSync(other);
  // 系统 git 默认分支为 main 时 bare 仓库 HEAD 会悬空：固定 master 与测试推送的分支一致。
  git(dir, ['-c', 'init.defaultBranch=master', 'init', '-q', '--bare', bare]);
  const initWork = (cwd) => {
    git(cwd, ['init', '-q']);
    git(cwd, ['config', 'user.email', 'test@example.test']);
    git(cwd, ['config', 'user.name', 'Test']);
  };
  const commit = (cwd, name) => {
    fs.writeFileSync(path.join(cwd, 'file.txt'), name);
    git(cwd, ['add', 'file.txt']);
    git(cwd, ['commit', '-q', '-m', name]);
    return git(cwd, ['rev-parse', 'HEAD']);
  };
  initWork(local);
  const base = commit(local, 'base');
  git(local, ['push', '-q', bare, 'HEAD:refs/heads/master', 'HEAD:refs/heads/m87']);
  git(local, ['update-ref', 'refs/remotes/origin/master', base]);
  git(local, ['update-ref', 'refs/remotes/origin/m87', base]);
  git(local, ['tag', 'v1', base]);
  git(other, ['clone', '-q', bare, '.']);
  git(other, ['config', 'user.email', 'test@example.test']);
  git(other, ['config', 'user.name', 'Test']);
  const ahead = commit(other, 'gitee-ahead');
  git(other, ['push', '-q', 'origin', 'HEAD:master']);

  const synced = mirrorRefsToGitee({ repoUrl: bare, login: 'x', token: 'y', cwd: local, log: () => {} });
  assert.equal(synced.pushed, 1, '只推送本地缺失的 tag');
  assert.deepEqual(new Set(synced.skippedBranches), new Set(['refs/heads/master', 'refs/heads/m87']));
  assert.equal(git(bare, ['rev-parse', 'refs/heads/master']), ahead, 'Gitee 领先分支未被回退');
  assert.equal(git(bare, ['rev-parse', 'refs/tags/v1']), base, '缺失标签已推送');

  const forked = commit(local, 'local-fork');
  git(local, ['update-ref', 'refs/remotes/origin/master', forked]);
  assert.throws(
    () => mirrorRefsToGitee({ repoUrl: bare, login: 'x', token: 'y', cwd: local, log: () => {} }),
    /分支 refs\/heads\/master 在 Gitee 与本地分叉，拒绝覆盖/
  );
  assert.equal(git(bare, ['rev-parse', 'refs/heads/master']), ahead);
});

test('远端校验：Gitee 令牌属主与 GitHub Release 错误', async () => {
  const login = await fetchGiteeLogin({
    api: 'https://gitee.test/api/v5', token: 'tok',
    fetchImpl: async (url) => { assert.match(url, /\/user\?access_token=tok$/); return new Response(JSON.stringify({ login: 'M87monster' }), { status: 200 }); },
  });
  assert.equal(login, 'M87monster');
  await assert.rejects(
    fetchGiteeLogin({ api: 'https://gitee.test/api/v5', token: 'bad', fetchImpl: async () => new Response(JSON.stringify({ message: 'invalid token' }), { status: 401 }) }),
    /Gitee 令牌校验失败，HTTP 401/
  );
  await assert.rejects(
    fetchGithubRelease({ tag: TAG, env: {}, fetchImpl: async () => new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 }) }),
    /读取 GitHub Release v5\.2\.0\.10 失败，HTTP 404: Not Found/
  );
});

test('入口：预演不要求令牌，缺少令牌时给出配置路径', async () => {
  const logs = [];
  const errors = [];
  const code = await main(['--version', VERSION, '--dry-run'], {
    log: (line) => logs.push(line), errorLog: (line) => errors.push(line), env: {},
    fetchImpl: async (url) => {
      assert.match(url, /api\.github\.com\/repos\/M87shaonv\/workdaddy-M87\/releases\/tags\/v5\.2\.0\.10$/);
      return new Response(JSON.stringify(fakeRelease()), { status: 200 });
    },
  });
  assert.equal(code, 0, errors.join('\n'));
  assert.ok(logs.some((line) => line.includes('预演 tag=' + TAG)) && logs.some((line) => line.includes('需从 GitHub 下载 16 个')));
  const missingErrors = [];
  const missingCode = await main(['--version', VERSION], {
    log: () => {}, errorLog: (line) => missingErrors.push(line), env: {}, tokenFiles: [],
    fetchImpl: async () => new Response(JSON.stringify(fakeRelease()), { status: 200 }),
  });
  assert.equal(missingCode, 2);
  assert.match(missingErrors.join('\n'), /缺少 Gitee 令牌/);
  assert.match(missingErrors.join('\n'), /gitee-token\.txt/);
});

// downloadToFile 的分片并发、重试与无 Range 回退；用本地 HTTP 服务模拟资产。
async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await fn('http://127.0.0.1:' + server.address().port + '/asset.bin');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function rangeHandler(payload, seen) {
  return (req, res) => {
    const match = String(req.headers.range || '').match(/^bytes=(\d+)-(\d+)$/);
    if (!match) {
      seen.push('full');
      res.writeHead(200, { 'Content-Length': payload.length });
      res.end(payload);
      return;
    }
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), payload.length - 1);
    seen.push(start + '-' + end);
    const slice = payload.subarray(start, end + 1);
    res.writeHead(206, { 'Content-Length': slice.length, 'Content-Range': 'bytes ' + start + '-' + end + '/' + payload.length });
    res.end(slice);
  };
}

test('按 Range 分片并发下载并拼装完整文件', async (t) => {
  const payload = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;
  const seen = [];
  const dir = tempDir(t);
  const dest = path.join(dir, 'asset.bin');
  await withServer(rangeHandler(payload, seen), (url) => downloadToFile(url, dest, fetch, { expectedSize: payload.length, connections: 4, minRangeBytes: 64 * 1024, retryDelayMs: 1 }));
  assert.deepEqual(fs.readFileSync(dest), payload);
  assert.ok(seen.length >= 4);
  assert.ok(seen.every((item) => item !== 'full'));
  assert.deepEqual(fs.readdirSync(dir), ['asset.bin']);
});

test('单个分片偶发 500 会重试并成功', async (t) => {
  const payload = Buffer.alloc(256 * 1024, 7);
  let failures = 0;
  const dir = tempDir(t);
  const dest = path.join(dir, 'asset.bin');
  await withServer((req, res) => {
    if (req.headers.range && failures === 0) {
      failures += 1;
      res.writeHead(500);
      res.end('boom');
      return;
    }
    rangeHandler(payload, [])(req, res);
  }, (url) => downloadToFile(url, dest, fetch, { expectedSize: payload.length, connections: 2, minRangeBytes: 64 * 1024, retryDelayMs: 1 }));
  assert.ok(failures >= 1);
  assert.deepEqual(fs.readFileSync(dest), payload);
});

test('服务器不支持 Range 时回退整文件单连接下载', async (t) => {
  const payload = Buffer.alloc(128 * 1024, 3);
  const seen = [];
  const dir = tempDir(t);
  const dest = path.join(dir, 'asset.bin');
  await withServer((req, res) => {
    seen.push(String(req.headers.range || 'no-range'));
    res.writeHead(200, { 'Content-Length': payload.length });
    res.end(payload);
  }, (url) => downloadToFile(url, dest, fetch, { expectedSize: payload.length, connections: 4, minRangeBytes: 32 * 1024, retryDelayMs: 1 }));
  assert.deepEqual(fs.readFileSync(dest), payload);
  assert.ok(seen.some((item) => item.startsWith('bytes=')));
  assert.equal(seen[seen.length - 1], 'no-range');
  assert.deepEqual(fs.readdirSync(dir), ['asset.bin']);
});
test('Delta 资产：来源校验 0/4、预算在清单前裁剪全部 delta、清单保留 from 并按实际文件重算', async (t) => {
  const deltaNames = PRODUCTS.map((p) => `${p}-Delta-${VERSION}.zip`);
  const baseAssets = ASSETS.map((name) => ({ name, size: 100, digest: 'sha256:' + '0'.repeat(64), browser_download_url: 'https://example.test/' + name }));
  const deltaAssets = deltaNames.map((name) => ({ name, size: 1024, digest: 'sha256:' + '0'.repeat(64), browser_download_url: 'https://example.test/' + name }));
  const release = fakeRelease({ assets: baseAssets.concat(deltaAssets) });
  const plan = planGiteeAssets({ release, version: VERSION, platforms: 'windows,macos', deltaFrom: '5.2.0.9' });
  assert.equal(plan.names.length, 20, '16 基础 + 4 delta');
  assert.deepEqual(plan.deltaNames, deltaNames.slice().sort());
  assert.equal(plan.deltaFrom, '5.2.0.9');
  const partial = fakeRelease({ assets: release.assets.filter((asset) => asset.name !== deltaNames[0]) });
  assert.throws(() => planGiteeAssets({ release: partial, version: VERSION, platforms: 'windows,macos', deltaFrom: '5.2.0.9' }), /0 或 4/);
  const noFrom = planGiteeAssets({ release, version: VERSION, platforms: 'windows,macos' });
  assert.deepEqual([noFrom.deltaNames.length, noFrom.deltaDropped, noFrom.deltaReason], [0, true, 'delta-from-invalid']);
  const tight = planGiteeAssets({ release, version: VERSION, platforms: 'windows,macos', deltaFrom: '5.2.0.9', maxBytes: 2000 });
  assert.deepEqual([tight.deltaNames.length, tight.deltaDropped, tight.deltaReason, tight.names.length], [0, true, 'delta-budget-exceeded', 16]);
  const hugeRelease = fakeRelease({ assets: release.assets.map((asset) => asset.name === deltaNames[0] ? { ...asset, size: 101 * 1024 * 1024 } : asset) });
  const perAsset = planGiteeAssets({ release: hugeRelease, version: VERSION, platforms: 'windows,macos', deltaFrom: '5.2.0.9', maxBytes: 2 * 1024 * 1024 * 1024 });
  assert.deepEqual([perAsset.deltaNames.length, perAsset.deltaReason], [0, 'delta-single-asset-limit']);
  const dir = tempDir(t);
  const localDir = path.join(dir, 'local');
  fs.mkdirSync(localDir);
  const payloads = new Map(plan.names.map((name) => [name, Buffer.from('gitee-local-delta:' + name)]));
  for (const name of plan.names) fs.writeFileSync(path.join(localDir, name), payloads.get(name));
  const assetsByName = new Map(plan.names.map((name) => [name, {
    name, size: payloads.get(name).length + 7, digest: 'sha256:' + 'f'.repeat(64), browser_download_url: 'https://example.test/' + name,
  }]));
  const result = await resolvePublishAssets({
    options: { assetDirs: [localDir], fromGithub: false, dryRun: false },
    plan: { ...plan, assetsByName }, tag: TAG, assetDirs: [localDir], cacheDir: path.join(dir, 'cache'), log: () => {},
    fetchImpl: async () => { throw new Error('显式本地目录不应下载'); },
  });
  const manifest = JSON.parse(fs.readFileSync(result.manifestPath, 'utf8'));
  const cnDelta = manifest.products['workbuddy-cn'].windows.delta;
  assert.equal(cnDelta.asset, deltaNames[0]);
  assert.equal(cnDelta.from, '5.2.0.9');
  assert.equal(cnDelta.sha256, sha256(payloads.get(deltaNames[0])), 'delta 摘要按 Gitee 实际上传文件重算');
  assert.equal(cnDelta.size, payloads.get(deltaNames[0]).length);
  assert.equal(result.files.length, 22, '20 个包 + update-manifest + SHA256SUMS');
  assert.ok(fs.readFileSync(result.checksumPath, 'utf8').includes(sha256(payloads.get(deltaNames[0])) + '  ' + deltaNames[0]));
});
test('--from-github 镜像 4 个 Delta 资产：字节原样下载，Gitee 清单保留 from 并重算摘要', async (t) => {
  const dir = tempDir(t);
  const setup = `WorkDaddy-CN-Setup-${VERSION}.exe`;
  const deltaNames = PRODUCTS.map((p) => `${p}-Delta-${VERSION}.zip`);
  const names = [setup].concat(deltaNames);
  const payloads = new Map(names.map((name) => [name, Buffer.from('github-mirror:' + name)]));
  const assetsByName = new Map(names.map((name) => [name, {
    name, size: payloads.get(name).length, digest: 'sha256:' + sha256(payloads.get(name)),
    browser_download_url: 'https://example.test/release/' + name,
  }]));
  const plan = { version: VERSION, names: names.slice().sort(), baseNames: [setup], deltaNames: deltaNames.slice().sort(), deltaFrom: '5.2.0.9', assetsByName };
  const downloads = [];
  const result = await resolvePublishAssets({
    options: { assetDirs: [], fromGithub: true, dryRun: false }, plan, tag: TAG, assetDirs: [], cacheDir: path.join(dir, 'cache'), log: () => {},
    fetchImpl: async (url) => { downloads.push(path.basename(String(url))); return new Response(payloads.get(path.basename(String(url))), { status: 200 }); },
  });
  assert.equal(downloads.length, 5, '基础 Setup 与 4 个 Delta 全部从 GitHub 下载');
  for (const name of deltaNames) assert.ok(fs.readFileSync(path.join(dir, 'cache', name)).equals(payloads.get(name)), '镜像字节与来源一致: ' + name);
  const manifest = JSON.parse(fs.readFileSync(result.manifestPath, 'utf8'));
  assert.equal(manifest.products['codebuddy-intl'].windows.delta.from, '5.2.0.9');
  assert.equal(manifest.products['workbuddy-cn'].windows.delta.sha256, sha256(payloads.get(deltaNames[0])));
  assert.equal(result.files.length, 7, '5 个下载包 + update-manifest + SHA256SUMS');
});
