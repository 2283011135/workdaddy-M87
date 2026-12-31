'use strict';
// 面板与「模型限制」浮层排版守卫：两行摘要、单行账号摘要、标题口径、高度拖拽与浮层退出窗口拖拽区。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
function cssRule(selector) {
  const needle = selector + '{';
  const start = injectSource.indexOf(needle);
  assert.notEqual(start, -1, `找不到样式规则 ${selector}`);
  const end = injectSource.indexOf('}', start);
  assert.notEqual(end, -1, `样式规则 ${selector} 未闭合`);
  return injectSource.slice(start + needle.length, end);
}

test('模型限制摘要紧凑单行圆环排布，主题色跟随且免费额度用健康绿标签', () => {
  const row = injectSource.slice(injectSource.indexOf('.wbs-model-rate-limit-detail,.wbs-model-rate-limit-summary-row{'),
    injectSource.indexOf('.wbs-model-rate-limit-detail,.wbs-model-rate-limit-summary-row{') + 160);
  assert.match(row, /display:grid/);
  assert.match(row, /grid-template-columns:36px minmax\(0,1fr\) auto/);
  assert.match(cssRule('.wbs-status-popover.is-rate-limit-summary'), /width:340px/);
  const cardStart = injectSource.indexOf('.wbs-model-rate-limit-summary-row{min-height:');
  assert.match(injectSource.slice(cardStart, injectSource.indexOf('}', cardStart)), /min-height:40px/);
  assert.match(cssRule('.wbs-limit-ring'), /width:36px;height:36px/);
  const head = cssRule('.wbs-model-rate-limit-summary-head .wbs-model-rate-limit-model');
  for (const part of ['min-width:0', 'overflow:hidden', 'text-overflow:ellipsis', 'white-space:nowrap']) assert.ok(head.includes(part), part);
  const detail = cssRule('.wbs-model-rate-limit-detail .wbs-model-rate-limit-model');
  for (const part of ['overflow:hidden', 'text-overflow:ellipsis']) assert.ok(detail.includes(part), part);
  assert.doesNotMatch(injectSource, /class="wbs-model-rate-limit-model" title=/);
  assert.match(injectSource, /wbs-model-rate-limit-summary-head"><b class="wbs-model-rate-limit-model"/);
  assert.doesNotMatch(injectSource, /wbs-model-rate-limit-summary-meta/, '冗余倒计时行已移除');
  assert.match(injectSource, /modelLimitRingHtml\(record, now\)/, '限流行带圆环倒计时');
  assert.match(cssRule('.wbs-limit-ring-arc'), /stroke:var\(--wb-button-primary-bg,var\(--wbs-credit-theme-color,var\(--wbs-primary\)\)\)/, '圆环与其他 UI 功能同源跟随宿主主题色');
  assert.match(injectSource, /:is\(\.wbs-root,\.wbs-status-popover,\.wbs-credit-summary-popover\)\{--wbs-credit-theme-color:var\(--wb-button-primary-bg\)\}/, '浮层内主题色变量同源覆盖');
  assert.doesNotMatch(injectSource, /\.wbs-limit-kind-tag\{/, '非免费额度不显示标签');
  assert.doesNotMatch(injectSource, /\.wbs-limit-ring-arc\.is-free/, '免费额度不做独立红环');
  assert.match(cssRule('.wbs-limit-kind-tag.is-free'), /color:#1f7a45;background:rgba\(52,168,83,\.14\)/, '绿色标签与账号健康标签同色');
  assert.match(injectSource, /html\.cb-dark \.wbs-limit-kind-tag\.is-free:not\(:where\(\[data-wbs-appearance="light"\] \*,\.wbs-panel-light \*\)\)[^{]*\{color:#7ad39a;background:rgba\(52,168,83,\.2\)/, '深色主题与浅色浮层自适应');
});
test('账号卡片四项信息共用一行且行高收紧', () => {
  assert.doesNotMatch(injectSource, /wbs-meta wbs-secondary-row/);
  assert.doesNotMatch(injectSource, /\.wbs-secondary-row\{/);
  assert.match(injectSource, /function creditBlockHtml\(credits, segments, account, metaHtml\)/);
  assert.match(injectSource, /'<div class="wbs-credit-line">' \+ left \+ meta \+ \(right \|\| ''\) \+ '<\/div>'/);
  const start = injectSource.indexOf('function accountMetaCellsHtml');
  const metaCells = injectSource.slice(start, start + 900);
  assert.match(metaCells, /class="wbs-mi wbs-phone-cell/);
  assert.match(metaCells, /class="wbs-mi wbs-token-cell/);
  assert.equal((injectSource.match(/creditBlockHtml\([^;]*?accountMetaCellsHtml\(account\)\)/g) || []).length, 2);
  assert.match(injectSource, /var metaCells = accountMetaCellsHtml\(a\);/);
  assert.match(cssRule('.wbs-card'), /padding:8px 12px/);
  const row1 = cssRule('.wbs-row1');
  assert.match(row1, /margin-bottom:4px/);
  assert.match(row1, /min-height:22px/);
  const line = cssRule('.wbs-credit-line');
  assert.match(line, /justify-content:flex-start/);
  assert.match(line, /margin-bottom:5px/);
  assert.match(cssRule('.wbs-phone-cell'), /margin-right:auto/);
  assert.match(cssRule('.wbs-mi'), /line-height:1\.35/);
});
test('账号标题备注优先显示手机号，设置弹窗不显示原始 uid', () => {
  const start = injectSource.indexOf('function accountDisplayName');
  assert.notEqual(start, -1);
  const fn = injectSource.slice(start, start + 1200);
  assert.match(fn, /var note = String\(account\.note \|\| ''\)\.trim\(\);/);
  assert.match(fn, /var label = note \|\| phone/);
  assert.match(fn, /looksOfficiallyMasked\(nickname\)/);
  assert.match(injectSource, /nameEl\.textContent = accountDisplayName\(updated, state\.mask\)/);
  assert.doesNotMatch(injectSource, /var name = a\.nickname \|\| '未命名';/);
});
test('面板高度可拖动并落盘，重开沿用同一高度', () => {
  assert.match(injectSource, /<div class="wbs-panel">',\s*\n\s*'<div class="wbs-panel-resize"/);
  const rule = cssRule('.wbs-panel-resize');
  assert.match(rule, /cursor:ns-resize/);
  assert.match(rule, /touch-action:none/);
  assert.match(injectSource, /applyPanelHeight\(startHeight \+ drag\.y - event\.clientY, false\)/);
  assert.match(injectSource, /var PANEL_HEIGHT_KEY = 'wbs-panel-height-v1'/);
  assert.match(injectSource, /localStorage\.setItem\(PANEL_HEIGHT_KEY, String\(next\)\)/);
  assert.match(injectSource, /function readPanelHeight\(\)[\s\S]{0,200}clampPanelHeight\(raw\)/);
  assert.match(injectSource, /Math\.round\(window\.innerHeight - 110\)/);
  assert.match(injectSource, /handle\.addEventListener\('dblclick'[\s\S]{0,200}PANEL_HEIGHT_DEFAULT, true\)/);
  assert.match(injectSource, /handle\.addEventListener\('keydown'[\s\S]{0,240}ArrowUp/);
});
test('面板拉高后各页吃满高度，顶栏与浮层退出窗口拖拽区', () => {
  const body = cssRule('.wbs-body');
  assert.match(body, /flex:1 1 0%/);
  assert.match(body, /min-height:0/);
  assert.doesNotMatch(body, /height:calc\(/);
  assert.match(cssRule('.wbs-head'), /flex:0 0 auto/);
  assert.match(cssRule('.wbs-tabs'), /flex:0 0 auto/);
  assert.ok(!injectSource.includes('.wbs-body{max-height:calc(min(78vh'));
  assert.ok(injectSource.includes("'.wbs-body{max-height:none}'"));
  assert.ok(injectSource.includes('.wbs-body:has(>[data-pane="account"].active){max-height:none;overflow:hidden}'));
  const pane = cssRule('.wbs-pane.active');
  for (const part of ['flex-direction:column', 'height:100%', 'min-height:0']) assert.ok(pane.includes(part), part);
  assert.ok(!injectSource.includes("panel.style.height = '650px'"));
  assert.ok(!injectSource.includes('lockPanelHeight'));
  assert.match(injectSource, /document\.documentElement\.setAttribute\('data-wbs-panel-open', '1'\)/);
  assert.match(injectSource, /document\.documentElement\.removeAttribute\('data-wbs-panel-open'\)/);
  const dragRule = injectSource.match(/html\[data-wbs-panel-open="1"\][^']*\{[^}]*\}/);
  assert.ok(dragRule);
  for (const needle of ['#workbuddy-menubar-container', '.workbuddy-topbar', '.part.titlebar', '-webkit-app-region:no-drag!important']) assert.ok(dragRule[0].includes(needle), needle);
  assert.match(injectSource, /listen\(document, 'pointerdown', closePanelOnOutsidePointerDown, true\)/);
  for (const selector of ['.wbs-root', '.wbs-fab', '.wbs-panel']) {
    const rule = cssRule(selector);
    assert.match(rule, /-webkit-app-region:no-drag/);
    assert.match(rule, /app-region:no-drag/);
  }
  assert.match(injectSource, /\.wbs-automation-stop\{position:fixed;z-index:2147483647;-webkit-app-region:no-drag;app-region:no-drag;/);
});
