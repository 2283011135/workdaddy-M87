'use strict';

// 交互式用量看板离线导出打包器。
// 原则：绝不维护第二套报表模板——CSS（#wbs-style + daddy-ui.css）与运行时（onTokenStats、图表函数、
// 满足感洞察纯函数、i18n 词典与 applyI18n）全部按稳定锚点从 scripts/inject.js 原样提取，
// 导出的 HTML 只是给这套原版代码喂入一份本机用量快照 JSON，并提供不联网的 api() 本地适配器。

const fs = require('fs');
const path = require('path');
const vm = require('vm');

function safeJsonForScript(value) {
  return JSON.stringify(value == null ? null : value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function inlineScriptSafe(script) {
  return String(script || '').replace(/<\/script/gi, '<\\/script');
}

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  if (start < 0) throw new Error('用量导出提取起点缺失: ' + startMarker.slice(0, 60));
  const end = source.indexOf(endMarker, start + startMarker.length);
  if (end < 0 || end <= start) throw new Error('用量导出提取终点缺失: ' + endMarker.slice(0, 60));
  return source.slice(start, end);
}

// 跳过字符串、模板串、注释与正则字面量后匹配成对括号。
function matchBracket(source, openIndex, openCh, closeCh) {
  let depth = 0;
  let prev = '';
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      prev = ';';
      continue;
    }
    if (ch === '/' && next === '*') {
      const close = source.indexOf('*/', i + 2);
      i = close < 0 ? source.length : close + 1;
      prev = ';';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === quote) break;
        i++;
      }
      prev = 'x';
      continue;
    }
    if (ch === '/') {
      const before = source.slice(Math.max(0, i - 24), i).trimEnd();
      const lastCh = before.slice(-1);
      if (!prev || /[=(,:;!&|?{}[]/.test(lastCh) || /(?:return|typeof|case)$/.test(before)) {
        let j = i + 1;
        let inClass = false;
        while (j < source.length) {
          if (source[j] === '\\') { j += 2; continue; }
          if (source[j] === '\n') break;
          if (source[j] === '[') inClass = true;
          else if (source[j] === ']') inClass = false;
          else if (source[j] === '/' && !inClass) { j++; break; }
          j++;
        }
        i = j - 1;
        prev = 'x';
        continue;
      }
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
    if (!/\s/.test(ch)) prev = ch;
  }
  throw new Error('括号未闭合，无法原样提取函数');
}

function extractFunction(source, name) {
  const anchor = 'function ' + name + '(';
  const start = source.indexOf(anchor);
  if (start < 0) throw new Error('未找到函数: ' + name);
  if (source.indexOf(anchor, start + anchor.length) >= 0) throw new Error('函数锚点不唯一: ' + name);
  const open = source.indexOf('{', start);
  const close = matchBracket(source, open, '{', '}');
  return source.slice(start, close + 1);
}

// 导出页只把软件内的弹窗外壳铺成整页（与独立应用全页模式一致），卡片、图表、配色完全沿用原样式。
const EXPORT_SHELL_CSS = [
  'html,body{margin:0;padding:0;height:100%;background:var(--us-bg,#f4f5f7);}',
  'body.wbs-export-page{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased;}',
  'body.wbs-export-page #wbs-token-stats-modal.wbs-usage-modal-mask,body.wbs-export-page .wbs-modal-mask.wbs-usage-modal-mask{position:static!important;inset:auto!important;z-index:auto!important;display:block!important;padding:0!important;border-radius:0!important;background:var(--us-bg,#f4f5f7)!important;min-height:100vh;}',
  'body.wbs-export-page #wbs-token-stats-modal .wbs-token-stats-modal{width:100%!important;max-width:none!important;height:100vh!important;min-height:100vh!important;max-height:none!important;margin:0!important;border:0!important;border-radius:0!important;box-shadow:none!important;}',
  'body.wbs-export-page #wbs-token-stats-modal [data-token-close],body.wbs-export-page #wbs-token-stats-modal [data-usage-export],body.wbs-export-page #wbs-token-stats-modal [data-usage-refresh],body.wbs-export-page #wbs-token-stats-modal [data-us-sync-btn]{display:none!important;}',
  'body.wbs-export-page .wbs-export-stamp{display:inline-flex;align-items:center;font-size:12px;line-height:1.5;padding:3px 10px;border-radius:999px;background:var(--us-segment-bg);color:var(--us-text-3);white-space:nowrap;user-select:none;}',
  '@media(max-width:620px){body.wbs-export-page .wbs-export-stamp{font-size:11px;padding:2px 8px;}}',
].join('\n');

// 离线运行时外壳：固定时钟、本地快照 api()、无遥测/无宿主浮层垫片、原样挂载 onTokenStats。
// 注意：本模板内部不得出现 '</script'（外层统一再做 inlineScriptSafe）。
const OFFLINE_BOOTSTRAP = [
  '(function () {',
  "  'use strict';",
  '  var SNAP = window.__WBS_USAGE_EXPORT__ || {};',
  '  window.__WBS_USAGE_MODEL_ICONS__ = SNAP.modelIcons || null;',
  '  window.__WBS_USAGE_ICONS_OFFLINE__ = true;',
  '  var exportErrors = [];',
  '  window.__wbsExportErrors = exportErrors;',
  "  window.addEventListener('error', function (event) { exportErrors.push(String(event && event.message || event)); });",
  "  window.addEventListener('unhandledrejection', function (event) { exportErrors.push(String(event && event.reason && event.reason.message || event.reason || event)); });",
  '',
  '  // 先还原主题与语言属性，再执行任何渲染，保证首帧即与软件内一致。',
  '  var theme = SNAP.theme || {};',
  '  var htmlEl = document.documentElement;',
  '  htmlEl.setAttribute(\'lang\', SNAP.language === \'en\' ? \'en\' : \'zh-CN\');',
  '  htmlEl.setAttribute(\'data-wbs-language\', SNAP.language === \'en\' ? \'en\' : \'zh\');',
  '  var htmlAttrs = theme.htmlAttrs || {};',
  "  ['data-wbs-theme-id', 'data-theme'].forEach(function (name) {",
  '    if (htmlAttrs[name]) htmlEl.setAttribute(name, htmlAttrs[name]); else htmlEl.removeAttribute(name);',
  '  });',
  '  if (typeof htmlAttrs.className === \'string\') htmlEl.className = htmlAttrs.className;',
  '  var bodyAttrs = theme.bodyAttrs || {};',
  '  if (bodyAttrs.vscodeThemeName) document.body.setAttribute(\'data-vscode-theme-name\', bodyAttrs.vscodeThemeName);',
  '  else document.body.removeAttribute(\'data-vscode-theme-name\');',
  "  if (typeof bodyAttrs.className === 'string' && bodyAttrs.className) {",
  '    bodyAttrs.className.split(/\\s+/).forEach(function (cls) { if (cls && cls !== \'wbs-export-page\') document.body.classList.add(cls); });',
  '  }',
  "  document.body.classList.add('wbs-export-page');",
  "  document.body.setAttribute('data-wdd-standalone', '1');",
  '  var rootVars = theme.rootVars || {};',
  '  Object.keys(rootVars).forEach(function (name) {',
  '    if (!/^--(?:wb|wdd|cb)-[a-z0-9-]+$/i.test(name)) return;',
  '    var value = String(rootVars[name] == null ? \'\' : rootVars[name]);',
  '    if (!value || value.length > 600 || /[<>]/.test(value)) return;',
  '    try { htmlEl.style.setProperty(name, value); } catch (_) {}',
  '  });',
  '',
  '  // 固定时钟：所有「近 N 天 / 本月 / 本年 / 连击」窗口锚定在导出时刻，日后打开也不会漂移到无数据的未来。',
  '  var RealDate = window.Date;',
  '  var fixedNow = Number(SNAP.exportedAtMs) || RealDate.now();',
  '  function FixedDate() {',
  '    var args = Array.prototype.slice.call(arguments);',
  '    if (!(this instanceof FixedDate)) return new RealDate(fixedNow).toString();',
  '    if (!args.length) return new RealDate(fixedNow);',
  '    return new (Function.prototype.bind.apply(RealDate, [null].concat(args)))();',
  '  }',
  '  FixedDate.prototype = RealDate.prototype;',
  '  FixedDate.now = function () { return fixedNow; };',
  '  FixedDate.UTC = function () { return RealDate.UTC.apply(RealDate, arguments); };',
  '  FixedDate.parse = function (v) { return RealDate.parse(v); };',
  '  var Date = FixedDate;',
  '',
  '  var WBS_LANGUAGE = SNAP.language === \'en\' ? \'en\' : \'zh\';',
  '  var root = document.body;',
  '  var i18nTextSources = typeof WeakMap !== \'undefined\' ? new WeakMap() : null;',
  '  var i18nAttrSources = typeof WeakMap !== \'undefined\' ? new WeakMap() : null;',
  '  var i18nApplying = false;',
  '  function wbsUsageTrack() {}',
  '  function registerDisposer() {}',
  '  function hideCreditTooltip() {}',
  '  function closeDailyProgressPopover() {}',
  '  function toast(message, isError) {',
  '    var node = document.createElement(\'div\');',
  '    node.textContent = String(message || \'\');',
  '    node.style.cssText = \'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483647;padding:8px 14px;border-radius:8px;font-size:12px;line-height:1.5;box-shadow:0 8px 24px rgba(0,0,0,.18);background:\' + (isError ? \'#c94a3c\' : \'#1f2328\') + \';color:#fff;\';',
  '    document.body.appendChild(node);',
  '    setTimeout(function () { try { node.remove(); } catch (_) {} }, 3200);',
  '  }',
  '  function resolveAccountLabel(account, fallbackName) {',
  '    account = account || {};',
  '    var uid = String(account.uid || \'\');',
  '    var labels = SNAP.accountLabels || {};',
  '    if (uid && Object.prototype.hasOwnProperty.call(labels, uid)) return String(labels[uid]);',
  '    return String(account.nickname || account.note || account.phone || fallbackName || uid || \'\');',
  '  }',
  '  function usageThemeDark() {',
  '    try {',
  '      var html = document.documentElement;',
  '      var themeId = String(html.getAttribute(\'data-wbs-theme-id\') || \'\');',
  '      if (themeId === \'dark\' || themeId === \'nebula\' || /-dark$/.test(themeId) || themeId === \'gemini\' || themeId === \'deepseek\' || themeId === \'minimax\') return true;',
  '      if (String(html.getAttribute(\'data-theme\') || \'\') === \'dark\') return true;',
  '      if (/\\bcb-dark\\b/.test(String(html.className || \'\'))) return true;',
  '      var name = document.body ? String(document.body.getAttribute(\'data-vscode-theme-name\') || \'\') : \'\';',
  '      return /dark/i.test(name);',
  '    } catch (_) { return false; }',
  '  }',
  '',
  '  // 本地快照 api() 适配器：覆盖 onTokenStats 用到的全部接口，永不发起任何网络请求。',
  '  var lastOfflineJob = null;',
  '  function offlineDayKey(d) {',
  '    var m = d.getMonth() + 1, day = d.getDate();',
  "    return d.getFullYear() + '-' + (m < 10 ? '0' + m : m) + '-' + (day < 10 ? '0' + day : day);",
  '  }',
  '  function buildOfflineCreditJob(days) {',
  '    var credit = SNAP.credit || {};',
  '    var srcJob = credit.job || null;',
  '    var span = Math.max(1, Math.min(3650, Number(days) || 3650));',
  '    var end = new Date(); end.setHours(0, 0, 0, 0);',
  '    var start = new Date(end); start.setDate(start.getDate() - (span - 1));',
  '    var fromKey = offlineDayKey(start), toKey = offlineDayKey(end);',
  '    var allDaily = (srcJob && Array.isArray(srcJob.daily)) ? srcJob.daily : [];',
  '    var daily = credit.available ? allDaily.filter(function (row) { return row && row.date >= fromKey && row.date <= toKey; }) : [];',
  '    var accounts = credit.accounts || [];',
  '    var job = {',
  "      id: 'offline-snapshot-' + span,",
  '      running: false, hasCachedData: true, cacheHit: true, complete: true,',
  '      percent: 100, completed: accounts.length, synced: accounts.length, total: accounts.length, current: \'\',',
  '      from: fromKey, to: toKey, daily: daily,',
  '      previous: (srcJob && srcJob.previous) || null,',
  '      failures: credit.available ? ((srcJob && srcJob.failures) || []) : [],',
  '    };',
  '    lastOfflineJob = job;',
  '    return job;',
  '  }',
  '  function api(path, opts) {',
  '    opts = opts || {};',
  '    var method = String(opts.method || \'GET\').toUpperCase();',
  '    var rawPath = String(path || \'\');',
  '    var clean = rawPath.split(\'?\')[0];',
  "    if (clean === '/api/token-stats') {",
  "      if (rawPath.indexOf('cacheStatus=1') >= 0 && rawPath.indexOf('dimensions=1') < 0) return Promise.resolve({ ok: true, cacheReady: true });",
  '      return Promise.resolve({ ok: true, stats: (SNAP.token && SNAP.token.stats) || {}, accounts: (SNAP.token && SNAP.token.accounts) || [] });',
  '    }',
  "    if (clean === '/api/usage-insights') return Promise.resolve(SNAP.insights || { ok: true });",
  "    if (clean === '/api/credit-stats' && method === 'POST') {",
  '      var body = {};',
  "      try { body = JSON.parse(opts.body || '{}'); } catch (_) {}",
  "      var job = (SNAP.credit && SNAP.credit.available) ? buildOfflineCreditJob(body.days || 3650) : { id: 'offline-empty', running: false, hasCachedData: true, cacheHit: true, complete: true, percent: 100, completed: 0, synced: 0, total: 0, from: '', to: '', daily: [], previous: null, failures: [] };",
  '      lastOfflineJob = job;',
  '      return Promise.resolve({ ok: true, job: job, accounts: (SNAP.credit && SNAP.credit.accounts) || [] });',
  '    }',
  "    if (clean === '/api/credit-stats/sync') return Promise.resolve({ ok: true, job: lastOfflineJob || { id: 'offline-idle', running: false, percent: 100, failures: [] } });",
  "    if (clean === '/api/model-icons') return Promise.resolve({ ok: true, version: (SNAP.modelIcons && SNAP.modelIcons.version) || 1, models: (SNAP.modelIcons && SNAP.modelIcons.models) || {}, icons: (SNAP.modelIcons && SNAP.modelIcons.icons) || {}, families: (SNAP.modelIcons && SNAP.modelIcons.families) || {} });",
  "    return Promise.reject(new Error('离线快照不支持实时接口'));",
  '  }',
  '',
  '  // ===== 以下代码片段全部从 scripts/inject.js 原样提取，与软件内渲染逻辑逐字一致 =====',
  '__VERBATIM_SOURCE__',
  '  // ===== 原版片段结束 =====',
  '',
  '  var modalNode = null;',
  '  try {',
  '    onTokenStats();',
  '    modalNode = document.getElementById(\'wbs-token-stats-modal\');',
  '  } catch (err) {',
  '    exportErrors.push(String(err && err.stack || err));',
  '  }',
  '  if (!modalNode) {',
  '    document.body.innerHTML = \'<div style="padding:40px;font-size:14px;color:#888;">\' + (WBS_LANGUAGE === \'en\' ? \'Unable to render usage snapshot\' : \'无法渲染用量快照\') + \'</div>\';',
  '    return;',
  '  }',
  '',
  '  // 英文模式下用与软件相同的 applyI18n 同步翻译所有非洞察标签（跳过 data-wbs-i18n-skip 子树）。',
  '  if (WBS_LANGUAGE === \'en\' && typeof MutationObserver === \'function\') {',
  '    var i18nScheduled = false;',
  '    var i18nObserver = new MutationObserver(function () {',
  '      if (i18nApplying || i18nScheduled) return;',
  '      i18nScheduled = true;',
  '      setTimeout(function () {',
  '        i18nScheduled = false;',
  '        if (modalNode && modalNode.isConnected) applyI18n(modalNode);',
  '      }, 0);',
  '    });',
  '    i18nObserver.observe(modalNode, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: [\'title\', \'aria-label\', \'placeholder\', \'data-tip\'] });',
  '    applyI18n(modalNode);',
  '  }',
  '',
  '  // 顶栏右侧放置离线快照时间标识（替代隐藏掉的实时刷新与导出按钮）。',
  '  var stampHost = modalNode.querySelector(\'.wbs-usage-head-actions\');',
  '  if (stampHost) {',
  '    var stamp = document.createElement(\'span\');',
  "    stamp.className = 'wbs-export-stamp';",
  "    stamp.setAttribute('data-wbs-i18n-skip', '1');",
  '    var at = new RealDate(fixedNow);',
  '    var pad2 = function (n) { return n < 10 ? \'0\' + n : String(n); };',
  '    var stampTime = at.getFullYear() + \'-\' + pad2(at.getMonth() + 1) + \'-\' + pad2(at.getDate()) + \' \' + pad2(at.getHours()) + \':\' + pad2(at.getMinutes());',
  '    stamp.textContent = (WBS_LANGUAGE === \'en\' ? \'Offline snapshot / \' : \'离线快照 / \') + stampTime;',
  '    stamp.title = WBS_LANGUAGE === \'en\' ? \'Data frozen at export time; no network needed\' : \'数据固化于导出时刻 离线无需联网\';',
  '    stampHost.appendChild(stamp);',
  '  }',
  '',
  '  // 离线页面中 Escape 只收起巅峰日抽屉，绝不关闭整张看板。',
  "  window.addEventListener('keydown', function (event) {",
  "    if (event.key !== 'Escape') return;",
  '    event.preventDefault();',
  '    event.stopPropagation();',
  '    var closeBtn = modalNode.querySelector(\'.wbs-us-peak-drawer [data-us-act="us-peak-close"]\');',
  '    if (closeBtn) closeBtn.click();',
  '  }, true);',
  '',
  '  // 恢复导出时所在的页签与统计周期，让打开导出文件看到的画面与软件里一致。',
  '  var restored = false;',
  '  function restoreInitialView() {',
  '    if (restored || !modalNode.isConnected) return;',
  '    restored = true;',
  '    var iv = SNAP.initialView || {};',
  "    if (iv.tab === 'token') {",
  '      var tabBtn = modalNode.querySelector(\'[data-usage-tab="token"]\');',
  '      if (tabBtn && !tabBtn.classList.contains(\'active\')) tabBtn.click();',
  '    }',
  "    ['credit', 'token'].forEach(function (kind) {",
  '      var period = iv[kind + \'Period\'];',
  '      if (!period) return;',
  '      var btn = modalNode.querySelector(\'[data-\' + kind + \'-period="\' + period + \'"]\');',
  '      if (btn && !btn.disabled && btn.getAttribute(\'aria-pressed\') !== \'true\') btn.click();',
  '    });',
  '  }',
  "  modalNode.addEventListener('pointerdown', function () { restored = true; }, true);",
  '  setTimeout(function () {',
  '    restoreInitialView();',
  "    document.documentElement.setAttribute('data-wbs-export-ready', '1');",
  '    window.__wbsExportReady = true;',
  '  }, 60);',
  '})();',
].join('\n');

let packCache = { key: '', value: null };

function buildVerbatimSource(injectSource) {
  const i18nDict = sliceBetween(injectSource, 'var WBS_I18N_EN = {', '  function wbsSystemLanguage(');
  const i18nLogic = sliceBetween(injectSource, '  var wbsI18nMatchers = null;', '  function wbsIsBuiltinAutomation(');
  const usageStackBucketsFn = extractFunction(injectSource, 'usageStackBuckets');
  const fmtCreditsFn = extractFunction(injectSource, 'fmtCredits');
  const escFn = extractFunction(injectSource, 'esc');
  const escAttrFn = extractFunction(injectSource, 'escAttr');
  const applyI18nFn = extractFunction(injectSource, 'applyI18n');
  const refreshIconVar = sliceBetween(injectSource, 'var USAGE_REFRESH_ICON =', "</svg>';") + "</svg>';";
  const chartBlock = sliceBetween(injectSource, '    function formatTokenCount(value) {', '    // === 用量满足感洞察纯函数开始');
  const insightBlock = sliceBetween(injectSource, '    // === 用量满足感洞察纯函数开始', '    function onTokenStats() {');
  const modalBlock = sliceBetween(injectSource, '    function onTokenStats() {', '    // ===== Tab 懒加载 =====');

  if (!insightBlock.includes('function usInsightMilestones') || !insightBlock.includes('function usageTimeSegmentHtml') || insightBlock.includes('buildUsageReportHtml')) {
    throw new Error('用量洞察纯函数切片边界异常');
  }
  if (!modalBlock.includes('function renderCredits') || !modalBlock.includes('function renderTokenStats') || modalBlock.includes('buildUsageReportHtml')) {
    throw new Error('用量看板主函数切片包含旧静态报表模板或缺少渲染函数');
  }
  return [
    escFn, escAttrFn, fmtCreditsFn, usageStackBucketsFn, refreshIconVar,
    i18nDict, i18nLogic, applyI18nFn,
    chartBlock, insightBlock, modalBlock,
  ].join('\n\n');
}

function extractStyleText(injectSource, daddyUiCss) {
  const cssBlock = sliceBetween(injectSource, '  var WBS_CARET_MASK =', "].join('');") + "].join('');";
  const sandbox = {
    document: { createElement: () => ({}) },
    __WBS_DADDY_UI_CSS__: daddyUiCss,
  };
  vm.createContext(sandbox);
  vm.runInContext(cssBlock + '\n;this.__wbsCssText = css.textContent;', sandbox);
  const cssText = String(sandbox.__wbsCssText || '');
  if (!cssText.includes('.wbs-usage-modal-mask') || !cssText.includes('.wbs-us-hero')) {
    throw new Error('提取的用量看板样式不完整');
  }
  return cssText;
}

function getUsageExportPack(options = {}) {
  const scriptsDir = options.scriptsDir || __dirname;
  const injectFile = options.injectFile || path.join(scriptsDir, 'inject.js');
  const daddyCssFile = options.daddyCssFile || path.join(scriptsDir, 'daddy-ui.css');
  const injectStat = fs.statSync(injectFile);
  const daddyStat = fs.statSync(daddyCssFile);
  const key = [injectFile, injectStat.mtimeMs, injectStat.size, daddyStat.mtimeMs, daddyStat.size, options.noCache ? Math.random() : ''].join('|');
  if (!options.noCache && packCache.key === key && packCache.value) return packCache.value;

  const injectSource = fs.readFileSync(injectFile, 'utf8');
  const daddyUiCss = fs.readFileSync(daddyCssFile, 'utf8');
  const cssText = extractStyleText(injectSource, daddyUiCss);
  const verbatim = buildVerbatimSource(injectSource);
  const runtimeScript = inlineScriptSafe(OFFLINE_BOOTSTRAP.replace('__VERBATIM_SOURCE__', () => verbatim));

  const beforeSnapshot = '<!doctype html>\n' +
    '<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    // CSP 硬性禁网：即便未来代码里误写了 fetch/外链资源，浏览器也会直接拦截，确保分享出去的是纯离线文件。
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data: blob:; font-src data:; connect-src \'none\'; object-src \'none\'; base-uri \'none\'; form-action \'none\'">\n' +
    '<meta name="color-scheme" content="light dark">\n' +
    '<title>用量统计</title>\n' +
    '<style id="wbs-style">\n' + cssText.replace(/<\/style/gi, '<\\/style') + '\n</style>\n' +
    '<style id="wbs-export-shell">\n' + EXPORT_SHELL_CSS + '\n</style>\n' +
    '</head>\n<body class="wbs-export-page">\n' +
    '<script>window.__WBS_USAGE_EXPORT__ = ';
  const afterSnapshot = ';</script>\n<script>\n' + runtimeScript + '\n</script>\n</body>\n</html>\n';

  const pack = {
    ok: true,
    version: 1,
    beforeSnapshot,
    afterSnapshot,
    css: cssText,
    shellCss: EXPORT_SHELL_CSS,
    runtimeScript,
  };
  if (!options.noCache) packCache = { key, value: pack };
  return pack;
}

function assembleUsageExportHtml(pack, snapshot) {
  return String(pack.beforeSnapshot) + safeJsonForScript(snapshot) + String(pack.afterSnapshot);
}

function renderUsageExportHtml(snapshot, options = {}) {
  return assembleUsageExportHtml(getUsageExportPack(options), snapshot);
}

module.exports = {
  getUsageExportPack,
  renderUsageExportHtml,
  assembleUsageExportHtml,
  safeJsonForScript,
};
