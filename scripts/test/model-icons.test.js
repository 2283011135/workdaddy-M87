'use strict';
// 宿主模型图标目录单元测试：SVG 清洗与 ID 幂等命名空间、data:/外链安全边界、local_storage 解析、
// 源码沙箱求值（模板/正则抗干扰、深度0遮蔽隔离、ESM 跟随、webpack n.d 与展开 map）、
// asar 与 unpacked 读取、下架与 used 钉住跨重启保留、淘汰上限不碰 used。全程离线、临时目录、无外部网络。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const zlib = require('node:zlib');

const m = require('../model-icons.js');
const profiles = require('../profiles.js');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'wbs-micons-'));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  });
  return dir;
}

const S1 = '<svg viewBox="0 0 16 16"><path fill="#3970FB" d="M1 1h6v6H1z"/></svg>';
const S2 = '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5" fill="#10A37F"/></svg>';
const dSvg = (markup) => 'data:image/svg+xml,' + encodeURIComponent(markup);
const dSvg64 = (markup) => 'data:image/svg+xml;base64,' + Buffer.from(markup, 'utf8').toString('base64');

test('SVG 清洗：剥离脚本/事件/style/foreignObject/外链 image 与外部 url，保留 currentColor 与品牌色', () => {
  const dirty = [
    '<svg width="24" height="24" viewBox="0 0 24 24" onload="alert(1)">',
    '<script>alert(2)</script><style>.evil{fill:red}</style>',
    '<foreignObject><div><img src=x onerror="alert(3)"/>evil-text</div></foreignObject>',
    '<a href="https://evil.example/x"><path d="M9 9h1v1H9z"/></a>',
    '<image href="https://evil.example/i.png" width="10" height="10"/>',
    '<mask id="m1" width="24" height="24" mask-type="luminance"><rect width="24" height="24" fill="#fff"/></mask>',
    '<defs><linearGradient id="g"><stop offset="0" stop-color="var(--brand, #3970FB)"/></linearGradient><clipPath id="c"><circle r="5"/></clipPath></defs>',
    '<path d="M2 2h8v8H2z" fill="var(--icon-fg, #333333)" stroke="url(https://evil.example/s.svg#g)"/>',
    '<path d="M4 4h4v4H4z" fill="url(#g)" clip-path="url(#c)" mask="url(#m1)" style="fill:var(--x);stroke:#3970FB"/>',
    '<use href="#g" xlink:href="javascript:alert(4)"/>',
    '</svg>',
  ].join('');
  const clean = m.rebuildSvg(dirty);
  assert.ok(clean.startsWith('<svg ') && clean.includes('viewBox="0 0 24 24"'));
  for (const bad of [/onload\s*=/i, /onerror\s*=/i, /<script/i, /<style/i, /foreignobject/i, /evil-text/, /<image\b/i, /<a\b/i, /https?:\/\//i, /javascript:/i, /var\(/i]) {
    assert.ok(!bad.test(clean), '清洗结果不得残留 ' + bad + ': ' + clean);
  }
  assert.ok(!/<svg[^>]*\bwidth=/.test(clean) && !/<svg[^>]*\bheight=/.test(clean), '根 svg 固定宽高必须移除');
  assert.match(clean, /^<svg[^>]*\bfill="currentColor"/, '根 svg 默认 fill=currentColor 适配深浅色');
  assert.match(clean, /<mask[^>]*width="24"[^>]*height="24"|<mask[^>]*height="24"[^>]*width="24"/, 'mask 尺寸保留');
  assert.match(clean, /d="M2 2h8v8H2z"[^>]*fill="currentColor"/, '灰色系 CSS 变量回退转 currentColor');
  assert.ok(clean.includes('stop-color="#3970FB"'), '非中性品牌色回退保留');

  const gradId = (clean.match(/<linearGradient id="([^"]+)"/) || [])[1];
  assert.ok(gradId && gradId.startsWith('wbsi-'), '渐变 id 必须加命名空间');
  assert.ok(clean.includes('fill="url(#' + gradId + ')"'), 'url(#id) 引用同步改名');
  assert.ok(clean.includes('href="#' + gradId + '"'), 'href 引用同步改名且外链 href 被剥离');

  // 幂等 + 确定性 + 不同图标同名 id 不串色
  assert.equal(m.rebuildSvg(clean), clean, '重复清洗幂等');
  assert.equal(m.rebuildSvg(dirty), clean, '同输入输出一致');
  const other = m.rebuildSvg('<svg><defs><linearGradient id="g"><stop offset="0" stop-color="#FF0000"/></linearGradient></defs><rect width="4" height="4" fill="url(#g)"/></svg>');
  assert.ok(!other.includes('id="' + gradId + '"'), '不同图标哈希前缀不同，渐变/裁剪不冲突');
});

test('iconFromUrl 与 normalizeIconDescriptor：只放行内联 SVG 与 data 位图，拒绝 file/http 直接下发', () => {
  const a = m.iconFromUrl(dSvg('<svg onload="alert(1)"><path d="M1 1h3v3H1z" fill="#333"/></svg>'));
  assert.equal(a.type, 'svg');
  assert.ok(!a.markup.includes('onload'));
  assert.equal(m.iconFromUrl(dSvg64(S1)).type, 'svg', 'base64 data svg 转内联 svg');
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  assert.deepEqual(m.iconFromUrl(png), { type: 'img', src: png });
  assert.equal(m.iconFromUrl('data:image/jpg;base64,iVBORw0KGgo=').src.startsWith('data:image/jpeg;base64,'), true);
  assert.equal(m.iconFromUrl('data:image/png;base64,abc!'), null);
  assert.deepEqual(m.iconFromUrl('https://cdn.example.com/a.svg'), { type: 'remote', src: 'https://cdn.example.com/a.svg' });
  for (const bad of ['file:///C:/Windows/win.ini', 'http://169.254.169.254/latest/meta-data', 'javascript:alert(1)', 'data:text/html,<script>x</script>', '', null]) {
    assert.equal(m.iconFromUrl(bad), null, '必须拒绝: ' + bad);
  }
  assert.equal(m.normalizeIconDescriptor({ type: 'img', src: 'https://evil.example/a.png' }), null, '远程 img 描述符不得进入存储/响应');
  const n = m.normalizeIconDescriptor({ type: 'svg', markup: '<svg><script>x</script><path d="M1 1h2v2H1z"/></svg>' });
  assert.equal(n.type, 'svg');
  assert.ok(!n.markup.includes('<script'));
});

test('parseLocalStorageRaw 支持 JSON、双重 JSON 字符串与 base64 gzip', () => {
  const obj = { models: [{ id: 'a', name: 'A' }] };
  assert.deepEqual(m.parseLocalStorageRaw(JSON.stringify(obj)), obj);
  assert.deepEqual(m.parseLocalStorageRaw(JSON.stringify(JSON.stringify(obj))), obj);
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(obj), 'utf8')).toString('base64');
  assert.deepEqual(m.parseLocalStorageRaw(JSON.stringify(gz)), obj, 'JSON 字符串包裹的 gzip+base64');
  assert.equal(m.parseLocalStorageRaw('not json'), null);
});

test('resolveFamilyKey 品牌别名、colon 尾段、档位与 default 兜底', () => {
  const fams = {};
  for (const k of ['openai', 'minimax', 'kimi', 'hunyuan', 'hy', 'deepseek', 'fast', 'default']) fams[k] = { type: 'svg', markup: S1 };
  assert.equal(m.resolveFamilyKey('minimax-m3', fams), 'minimax');
  assert.equal(m.resolveFamilyKey('Kimi-K2.7', fams), 'kimi');
  assert.equal(m.resolveFamilyKey('hy4.1-flash', fams), 'hy');
  assert.equal(m.resolveFamilyKey('gpt-5.2', fams), 'openai');
  assert.equal(m.resolveFamilyKey('o3-mini', fams), 'openai');
  assert.equal(m.resolveFamilyKey('moonshot-v1', fams), 'kimi');
  assert.equal(m.resolveFamilyKey('vendor:deepseek-v4', fams), 'deepseek');
  assert.equal(m.resolveFamilyKey('fast-model', fams), 'fast');
  assert.equal(m.resolveFamilyKey('unknown-model-xyz', fams), 'default');
  assert.equal(m.resolveFamilyKey('', fams), null);
});

test('源码提取：嵌套模板与正则抗干扰、深度0局部遮蔽隔离、ESM import/再导出跟随、{url} 转内联 SVG', () => {
  const files = {
    '/src/icons-b.js': 'export const K = () => jsx("svg", {viewBox:"0 0 16 16", children:jsx("rect", {width:6, height:6, fill:"#3970FB"})});',
    '/src/icons-a.js': 'import { K as Inner } from "./icons-b.js"; export { Inner as O }; export const Deep = () => jsx("svg", {viewBox:"0 0 16 16", children:jsx("circle", {r:4})});',
  };
  const src = [
    'import { O as OpenAI, Deep as DeepIcon } from "./icons-a.js";',
    'const tpl = `outer ${ `inner } with "quote` } end`;',
    'const re = /["\'}]/g; // "openai: deepseek 假注释',
    '/* {openai: 1, deepseek: 2} */',
    'function wrap() { const Claude = () => null; const Kimi = () => null; return { Claude, Kimi }; }',
    'const Claude = () => jsx("svg", {viewBox:"0 0 16 16", children:jsx("path", {d:"M5 5h6v6H5z", fill:"#D97757"})});',
    'const Kimi = () => jsx("svg", {viewBox:"0 0 16 16", children:jsx("ellipse", {rx:5, ry:3})});',
    'const UrlIcon = { url: "' + dSvg('<svg><path d="M2 2h4v4H2z" fill="#3970FB"/></svg>') + '" };',
    'const map = { openai: OpenAI, deepseek: DeepIcon, claude: Claude, kimi: Kimi, hunyuan: UrlIcon };',
  ].join('\n');
  const { families } = m.extractFamiliesFromSource(src, '/src', (rel) => files[rel] || null);
  assert.ok(families.openai && families.openai.markup.includes('M5 5h6v6H5z') === false && families.openai.markup.includes('<rect'), 'ESM 跨两级 import/再导出解析到 icons-b');
  assert.ok(families.deepseek && families.deepseek.markup.includes('<circle'), '命名 import 解析成功');
  assert.ok(families.claude && families.claude.markup.includes('M5 5h6v6H5z'), '不被函数内局部同名变量遮蔽');
  assert.ok(families.hunyuan && families.hunyuan.markup.includes('M2 2h4v4H2z'), '{url} 常量转清洗后的内联 SVG');
  assert.equal(families.hy, families.hy3, 'hy/hy3 别名补齐');
});

test('源码提取：webpack 模块加载、n.d 导出 getter 与深度0展开 map 合并', () => {
  const filler = [];
  for (let i = 1; i <= 25; i++) filler.push(i + '(module, exports, __webpack_require__) { exports["m' + i + '"] = 1; }');
  const src = 'var __webpack_modules__ = {' + filler.join(',') + ',' +
    '501(e, t, n) { n.d(t, { N8: () => fT }); const A = () => jsx("svg", {viewBox:"0 0 8 8", children:jsx("path", {d:"M1 1h3v3H1z", fill:"#3970FB"})}); const B = () => jsx("svg", {viewBox:"0 0 8 8", children:jsx("circle", {r:2})}); const fT = { openai: A, deepseek: B, claude: A, kimi: B, fast: A }; },' +
    '502(e, t, n) { const R = n(501); const seed = { openai: 1, deepseek: 1 }; const extra = { ...R.N8, hunyuan: () => jsx("svg", {children:jsx("rect", {width:5, height:5})}) }; }' +
    '};';
  const { families } = m.extractFamiliesFromSource(src, '/', null);
  assert.ok(families.openai && families.openai.markup.includes('M1 1h3v3H1z'), '通过 R = n(501) + n.d getter 解析展开表');
  assert.ok(families.hunyuan && families.hunyuan.markup.includes('width="5"'), '展开表新增品牌合并成功');
  assert.equal(families['fast-model'], families.fast, '档位别名 fast-model <-> fast');
});

test('asar 二进制包内 JS 粗筛提取与 app.asar.unpacked 兄弟 chunk 回退读取', (t) => {
  const dir = makeTempDir(t, 'wbs-asar-');
  const chunkSrc = 'export const Extra = () => jsx("svg", {viewBox:"0 0 8 8", children:jsx("path", {d:"M8 8h2v2H8z"})});';
  const mainSrc = [
    'import { Extra } from "./icons-extra.js";',
    'const A = () => jsx("svg", {viewBox:"0 0 8 8", children:jsx("path", {d:"M1 1h4v4H1z"})});',
    'const B = () => jsx("svg", {viewBox:"0 0 8 8", children:jsx("circle", {r:3})});',
    'const map = {openai:A,deepseek:B,claude:A,kimi:B,glm:Extra};',
    'export { map };',
  ].join('\n');
  const mainBuf = Buffer.from(mainSrc, 'utf8');
  const headerJson = JSON.stringify({
    files: {
      renderer: {
        files: {
          'main.js': { size: mainBuf.length, offset: '0' },
          'icons-extra.js': { size: chunkSrc.length, unpacked: true },
        },
      },
    },
  });
  const jsonBuf = Buffer.from(headerJson, 'utf8');
  const pSize = 8 + jsonBuf.length; // dataOffset = 8 + pSize = 16 + jsonBuf.length
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(pSize, 4);
  prefix.writeUInt32LE(4 + jsonBuf.length, 8);
  prefix.writeUInt32LE(jsonBuf.length, 12);
  const asarPath = path.join(dir, 'app.asar');
  fs.writeFileSync(asarPath, Buffer.concat([prefix, jsonBuf, mainBuf]));
  const unpackedDir = path.join(dir, 'app.asar.unpacked', 'renderer');
  fs.mkdirSync(unpackedDir, { recursive: true });
  fs.writeFileSync(path.join(unpackedDir, 'icons-extra.js'), chunkSrc, 'utf8');

  const res = m.extractFamiliesFromAsar(asarPath);
  assert.ok(res.signature && Object.keys(res.families).length >= 5);
  assert.ok(res.families.glm && res.families.glm.markup.includes('M8 8h2v2H8z'), '通过 app.asar.unpacked 读取跨 chunk import');
});

test('目录服务：local_storage/快照采集、远程 iconUrl 落盘缓存、模型下架与 used 跨重启永久保留', async (t) => {
  const dataDir = makeTempDir(t, 'wbs-mi-data-');
  const dataRoot = makeTempDir(t, 'wbs-mi-root-');
  fs.mkdirSync(path.join(dataRoot, 'product-snapshots'), { recursive: true });
  fs.mkdirSync(path.join(dataRoot, 'local_storage'), { recursive: true });
  const snapPath = path.join(dataRoot, 'product-snapshots', 'acc-product-config-v3-1.json');
  fs.writeFileSync(snapPath, JSON.stringify({
    models: [
      { id: 'minimax-m3', name: 'MiniMax M3', iconUrl: dSvg(S1), maxInputTokens: 1000 },
      { id: 'remote-m1', name: 'Remote M1', iconUrl: 'https://cdn.example.com/rm1.svg', maxInputTokens: 1000 },
      { id: 's1', name: 'S1', iconUrl: 'https://cdn.example.com/s1.svg' },
    ],
  }));
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify({ models: [{ id: 'kimi-k2.7', name: 'Kimi K2.7', iconId: 'kimi' }] }))).toString('base64');
  fs.writeFileSync(path.join(dataRoot, 'local_storage', 'a.info'), JSON.stringify(gz));

  // 预置持久化品牌表（kimi/default），不依赖本机宿主 bundle
  const storePath = path.join(dataDir, m.STORE_FILE_NAME);
  const remoteCalls = [];
  const fetchRemote = async (url) => {
    remoteCalls.push(url);
    return { type: 'svg', markup: m.rebuildSvg(S2) };
  };
  fs.writeFileSync(storePath, JSON.stringify({
    version: 1, models: {}, iconUrls: {},
    families: { kimi: { type: 'svg', markup: m.rebuildSvg(S2) }, default: { type: 'svg', markup: m.rebuildSvg(S1) } },
  }));
  const opts = {
    dataDir, dataRoot, storePath, hostTtlMs: 0, deferInitialExtract: true,
    binaryCandidates: [], extraResourceDirs: [], fetchRemote,
  };

  const s1 = m.createModelIconService(opts);
  t.after(() => { try { s1.close(); } catch (_) {} });
  await s1.refresh({ waitRemote: true });
  const cat1 = s1.getCatalog({ force: true });
  assert.ok(cat1.models['minimax-m3'] && cat1.models['minimax-m3'].i, '显式 data: iconUrl 立即可用');
  assert.ok(cat1.models['remote-m1'] && cat1.models['remote-m1'].i, '远程 iconUrl 下载后转内联');
  assert.ok(cat1.icons[cat1.models['kimi-k2.7'].i] || cat1.families.kimi, 'local_storage gzip 模型被采集');

  const post1 = s1.mergeClientPayload({ usedModels: ['minimax-m3', 'minimax-m3', 'delisted-before-sync'] });
  assert.equal(post1.changed, true, '首次钉住 used 模型');
  const vPinned = post1.version;
  assert.deepEqual(s1.getCatalog({ sinceVersion: vPinned }), { ok: true, unchanged: true, version: vPinned, extracting: false }, '版本未变走 unchanged 短路');

  // 模拟宿主下架：清空快照与 local_storage 的模型列表
  fs.writeFileSync(snapPath, JSON.stringify({ models: [{ id: 'brand-new', name: 'Brand New', iconUrl: dSvg(S1) }] }));
  fs.writeFileSync(path.join(dataRoot, 'local_storage', 'a.info'), JSON.stringify({ models: [] }));
  const catAfterDelist = s1.getCatalog({ force: true });
  assert.ok(catAfterDelist.models['minimax-m3'] && catAfterDelist.models['minimax-m3'].i, '下架模型 icon 不删除');
  assert.ok(catAfterDelist.models['kimi-k2.7'], '下架 kimi-k2.7 仍在目录里');
  assert.equal(catAfterDelist.families.kimi.markup.includes('fill="#10A37F"'), true);
  assert.ok(catAfterDelist.models['delisted-before-sync'], '同步前就下架但使用过的模型钉住');

  s1.flushSync();
  s1.close();
  assert.ok(fs.existsSync(storePath));
  const callsBeforeRestart = remoteCalls.filter((u) => u === 'https://cdn.example.com/rm1.svg').length;
  assert.ok(callsBeforeRestart >= 1);

  // 跨进程重启：新实例加载同一 DATA_DIR，不重新下载已缓存 iconUrl，下架模型依旧有图标
  const s2 = m.createModelIconService(opts);
  t.after(() => { try { s2.close(); } catch (_) {} });
  await s2.refresh({ waitRemote: true });
  const cat2 = s2.getCatalog({ force: true });
  assert.equal(remoteCalls.filter((u) => u === 'https://cdn.example.com/rm1.svg').length, callsBeforeRestart, '重启后复用已缓存 iconUrl 不重复请求');
  assert.equal(cat2.models['minimax-m3'].i, catAfterDelist.models['minimax-m3'].i, '重启后下架模型图标引用一致');
  const m3Icon = cat2.icons[cat2.models['minimax-m3'].i];
  assert.equal(m3Icon && m3Icon.type, 'svg');
  assert.ok(m3Icon.markup.includes('#3970FB'), '下架模型仍展示原品牌图标');
  for (const desc of Object.values(cat2.icons)) {
    assert.ok(desc.type === 'svg' || (desc.type === 'img' && desc.src.startsWith('data:image/')), '输出绝不含 http/file 图标');
  }
});

test('目录服务：非 used 超上限淘汰不碰 used，加载时重新清洗存量 SVG 防 XSS', (t) => {
  const dataDir = makeTempDir(t, 'wbs-mi-prune-data-');
  const dataRoot = makeTempDir(t, 'wbs-mi-prune-root-');
  const models = { 'used-oldest': { id: 'used-oldest', name: 'used-oldest', used: true, lastSeenAt: 1, icon: { type: 'svg', markup: '<svg onload="alert(1)"><script>x</script><path d="M1 1h2v2H1z"/></svg>' } } };
  for (let i = 0; i < 1600; i++) models['u' + i] = { id: 'u' + i, name: 'u' + i, used: false, lastSeenAt: 1000 + i };
  models['evil-remote-img'] = { id: 'evil-remote-img', used: false, lastSeenAt: 999999, icon: { type: 'img', src: 'https://evil.example/x.png' } };
  fs.writeFileSync(path.join(dataDir, m.STORE_FILE_NAME), JSON.stringify({ version: 1, models, families: {} }));
  // dataRoot models.json 里只放 1 个新模型，触发 syncHostConfig changed -> pruneModels
  fs.writeFileSync(path.join(dataRoot, 'models.json'), JSON.stringify({ models: [{ id: 'trigger-new', name: 'trigger-new', iconUrl: dSvg(S1) }] }));

  const svc = m.createModelIconService({ dataDir, dataRoot, hostTtlMs: 0, deferInitialExtract: true, binaryCandidates: [], extraResourceDirs: [], fetchRemote: async () => null });
  t.after(() => { try { svc.close(); } catch (_) {} });
  svc.getCatalog({ force: true });
  svc.flushSync();
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, m.STORE_FILE_NAME), 'utf8'));
  assert.ok(saved.models['used-oldest'] && saved.models['used-oldest'].used, '最早时间但 used=true 的模型永不淘汰');
  assert.ok(Object.keys(saved.models).length <= 1502, '非 used 模型被裁剪到上限附近: ' + Object.keys(saved.models).length);
  assert.equal(saved.models['evil-remote-img'].icon, null, '远程 img 存量描述符加载即丢弃');
  const cat = svc.getCatalog();
  assert.ok(cat.models['used-oldest'].i, 'used-oldest 有清洗后图标');
  assert.ok(!cat.icons[cat.models['used-oldest'].i].markup.includes('onload') && !cat.icons[cat.models['used-oldest'].i].markup.includes('<script'), '加载存储时重新执行 SVG 清洗');
  assert.ok(!JSON.stringify(cat).includes('https://evil.example'), '响应不泄露外部图片 URL');
});

test('构建矩阵与守护进程路由门禁：进入四产品运行时、接口鉴权且不计被动图标遥测', () => {
  assert.ok(profiles.BUILD_RUNTIME_FILES.includes('model-icons.js'), 'model-icons.js 必须在 BUILD_RUNTIME_FILES');
  const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8');
  assert.ok(daemonSource.includes("require('./model-icons.js')") && daemonSource.includes("'/api/model-icons'"));
  const slice = (start, end) => {
    const i = daemonSource.indexOf(start);
    const j = daemonSource.indexOf(end, i + start.length);
    assert.ok(i >= 0 && j > i, '锚点缺失: ' + start);
    return daemonSource.slice(i, j);
  };
  assert.ok(!slice('const USAGE_ROUTE_FEATURES = Object.freeze({', '});').includes('/api/model-icons'), '图标轮询不得计入 usage 功能遥测');
  assert.ok(!slice('const PUBLIC_API_PATHS = new Set([', ']);').includes('/api/model-icons'), '图标目录接口必须要求鉴权');
});
