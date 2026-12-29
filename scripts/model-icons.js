'use strict';
// 宿主模型图标抓取与持久化目录：
// - 只读宿主的 product-snapshots / local_storage / models.json 与安装目录 JS bundle，不写宿主文件、不注入宿主、不走 CDP。
// - 把宿主品牌图标提取为清洗后的内联 SVG（currentColor 跟随深浅色主题），渐变/裁剪 ID 做确定性命名空间隔离。
// - 远程 iconUrl 后台抓取后转为内联 SVG 或 data: 图片永久缓存，离线导出只携带 svg / data: 描述符，绝不带 http/file 链接。
// - 持久化在 WorkDaddy 自己的 DATA_DIR/model-icon-catalog.json：模型下架不删除，使用过的模型 used=true 永不淘汰。

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');
const http = require('http');
const https = require('https');

// ============================================================================
// 1. JS 词法扫描器（单模式栈：正确处理模板字符串 ${} 嵌套、正则字面量、注释）
// ============================================================================

function canStartRegex(src, i, minBound) {
  let j = i - 1;
  while (j >= minBound) {
    const c = src[j];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') { j--; continue; }
    if (/[A-Za-z_$]/.test(c)) {
      let k = j;
      while (k >= minBound && /[A-Za-z0-9_$]/.test(src[k])) k--;
      const word = src.slice(k + 1, j + 1);
      return /^(return|typeof|case|in|of|void|delete|throw|yield|new|instanceof|await|else|do)$/.test(word);
    }
    return /[(\[,=:;!&|?{}<>+\-*~^%]/.test(c);
  }
  return true;
}

function scanJs(src, start, end, onCode) {
  const modes = [];
  let depth = 0;
  for (let i = start; i < end; i++) {
    const ch = src[i];
    const top = modes.length ? modes[modes.length - 1] : '';
    if (top === 'line') {
      if (ch === '\n') modes.pop();
      continue;
    }
    if (top === 'block') {
      if (ch === '*' && src[i + 1] === '/') { modes.pop(); i++; }
      continue;
    }
    if (top === 'regex') {
      if (ch === '\\') { i++; continue; }
      if (ch === '[') { modes.push('class'); continue; }
      if (ch === '\n' || ch === '\r') { modes.pop(); continue; }
      if (ch === '/') {
        modes.pop();
        while (i + 1 < end && /[a-z]/i.test(src[i + 1])) i++;
      }
      continue;
    }
    if (top === 'class') {
      if (ch === '\\') { i++; continue; }
      if (ch === ']' || ch === '\n') modes.pop();
      continue;
    }
    if (top === 'sq' || top === 'dq' || top === 'tpl') {
      if (ch === '\\') { i++; continue; }
      if (top === 'tpl' && ch === '$' && src[i + 1] === '{') {
        modes.push('expr');
        depth++;
        i++;
        continue;
      }
      if ((top === 'sq' && ch === "'") || (top === 'dq' && ch === '"') || (top === 'tpl' && ch === '`')) modes.pop();
      continue;
    }
    const stop = onCode && onCode(i, ch, depth) === false;
    if (stop) return i;
    if (ch === '"' || ch === "'" || ch === '`') { modes.push(ch === '"' ? 'dq' : ch === "'" ? 'sq' : 'tpl'); continue; }
    if (ch === '/' && src[i + 1] === '/') { modes.push('line'); i++; continue; }
    if (ch === '/' && src[i + 1] === '*') { modes.push('block'); i++; continue; }
    if (ch === '/' && canStartRegex(src, i, start)) { modes.push('regex'); continue; }
    if (ch === '(' || ch === '[' || ch === '{') {
      modes.push(ch === '(' ? 'paren' : ch === '[' ? 'bracket' : 'brace');
      depth++;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (depth > 0 && modes.length) {
        const expected = ch === ')' ? 'paren' : ch === ']' ? 'bracket' : (top === 'expr' ? 'expr' : 'brace');
        if (top === expected) { modes.pop(); depth--; }
      }
      continue;
    }
  }
  return end;
}

function scanEnd(src, start, stopChars) {
  return scanJs(src, start, src.length, (i, ch, depth) => !(depth === 0 && stopChars.includes(ch)));
}

function buildDepthFlags(src, start, end) {
  const flags = new Uint8Array(Math.max(0, end - start));
  scanJs(src, start, end, (i, _ch, depth) => {
    flags[i - start] = depth === 0 ? 1 : 0;
    return true;
  });
  return flags;
}

function findEnclosingModule(fileText, offset) {
  const re = /[,{]\s*(\d{1,6})\s*\(([A-Za-z0-9_$,\s]*)\)\s*\{/g;
  let m, best = null;
  while ((m = re.exec(fileText)) && m.index <= offset) {
    if (m[2].length < 60) best = m;
  }
  if (!best) return null;
  const openBrace = best.index + best[0].lastIndexOf('{');
  const closeBrace = scanEnd(fileText, openBrace + 1, ['}']);
  if (closeBrace < offset) return null;
  return {
    id: best[1],
    params: best[2].split(',').map((s) => s.trim()).filter(Boolean),
    openBrace,
    bodyStart: openBrace + 1,
    bodyEnd: closeBrace,
  };
}

// ============================================================================
// 2. SVG 清洗、颜色变量归一、确定性 ID 命名空间
// ============================================================================

const ICON_TAGS = {
  svg: 1, g: 1, path: 1, rect: 1, circle: 1, ellipse: 1, line: 1, polygon: 1, polyline: 1,
  defs: 1, clipPath: 1, mask: 1, title: 1, linearGradient: 1, radialGradient: 1, stop: 1, use: 1,
};
const SVG_VOID_TAGS = { path: 1, rect: 1, circle: 1, ellipse: 1, line: 1, polygon: 1, polyline: 1, stop: 1, use: 1 };
const ICON_ATTRS = {
  d: 1, fill: 1, 'fill-rule': 1, 'fill-opacity': 1, 'clip-path': 1, 'clip-rule': 1, transform: 1,
  viewBox: 1, width: 1, height: 1, xmlns: 1, r: 1, cx: 1, cy: 1, x: 1, y: 1, rx: 1, ry: 1,
  points: 1, stroke: 1, 'stroke-width': 1, 'stroke-linecap': 1, 'stroke-linejoin': 1, 'stroke-miterlimit': 1,
  'stroke-dasharray': 1, 'stroke-dashoffset': 1, 'vector-effect': 1, opacity: 1, id: 1, style: 1,
  offset: 1, 'stop-color': 1, 'stop-opacity': 1, x1: 1, x2: 1, y1: 1, y2: 1,
  gradientUnits: 1, gradientTransform: 1, patternUnits: 1, patternContentUnits: 1, patternTransform: 1,
  spreadMethod: 1, href: 1, 'xlink:href': 1, preserveAspectRatio: 1,
  mask: 1, 'mask-type': 1, maskUnits: 1, maskContentUnits: 1,
};
const TAG_CASE_MAP = { clippath: 'clipPath', lineargradient: 'linearGradient', radialgradient: 'radialGradient' };

function attrName(key) {
  const special = {
    viewBox: 1, preserveAspectRatio: 1, gradientUnits: 1, gradientTransform: 1,
    patternUnits: 1, patternContentUnits: 1, patternTransform: 1, spreadMethod: 1,
    maskUnits: 1, maskContentUnits: 1, href: 1, 'xlink:href': 1, 'xlink:title': 1,
  };
  const k = String(key);
  if (special[k]) return k;
  if (k.toLowerCase() === 'viewbox') return 'viewBox';
  if (k.toLowerCase() === 'preserveaspectratio') return 'preserveAspectRatio';
  return k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
}

function escapeXmlText(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function isNonNeutralHex(hex) {
  const raw = String(hex || '').replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(raw)) return false;
  const r = parseInt(raw.slice(0, 2), 16), g = parseInt(raw.slice(2, 4), 16), b = parseInt(raw.slice(4, 6), 16);
  return Math.max(r, g, b) - Math.min(r, g, b) > 28;
}

function extractVarFallback(str) {
  // 取出 var(--x, fallback) 的 fallback（支持嵌套 var），没有 fallback 返回 null。
  const s = String(str || '');
  const open = s.indexOf('(');
  if (open < 0 || s[s.length - 1] !== ')') return null;
  let depth = 0, comma = -1;
  for (let i = open; i < s.length - 1; i++) {
    const ch = s[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 1) { comma = i; break; }
  }
  if (comma < 0) return null;
  return s.slice(comma + 1, s.length - 1).trim();
}

function safeColorValue(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s || s.length > 200 || /[<>;"'\\]/.test(s)) return '';
  if (/var\s*\(/i.test(s)) {
    const m = s.match(/^var\s*\(/i);
    if (!m) return 'currentColor';
    const fb = extractVarFallback(s);
    if (fb != null) {
      const cleaned = safeColorValue(fb);
      if (cleaned && cleaned !== 'currentColor' && cleaned !== 'none' && isNonNeutralHex(cleaned)) return cleaned;
    }
    // 宿主文本/背景变量统一转为 currentColor，保证深色浅色主题自适应。
    return 'currentColor';
  }
  if (/url\s*\(/i.test(s)) {
    const m = s.match(/^url\(\s*['"]?(#[\w:.-]+)['"]?\s*\)$/i);
    return m ? 'url(' + m[1] + ')' : '';
  }
  if (/^(currentColor|none|transparent|inherit)$/i.test(s)) return s;
  if (/^#[0-9a-fA-F]{3,8}$/.test(s)) return s;
  if (/^rgba?\([\d.,\s%/]+\)$/i.test(s)) return s;
  if (/^[a-zA-Z]{3,24}$/.test(s)) return s; // 命名颜色（white/black/red 等）
  return '';
}

function safeLocalUrlValue(v) {
  const s = String(v == null ? '' : v).trim();
  const m = s.match(/^url\(\s*['"]?(#[\w:.-]+)['"]?\s*\)$/i);
  return m ? 'url(' + m[1] + ')' : '';
}

function cleanStyleValue(prop, value) {
  const pk = String(prop || '').toLowerCase();
  const pv = String(value || '').trim();
  if (!pv || pv.length > 200) return '';
  if (pk === 'opacity' || pk === 'fill-opacity' || pk === 'stroke-opacity' || pk === 'stop-opacity') {
    return /^(?:0|1|0?\.\d+|100%|\d{1,2}%)$/.test(pv) ? pv : '';
  }
  if (pk === 'mask-type') return /^(?:luminance|alpha)$/i.test(pv) ? pv : '';
  if (!/^(fill|stroke|color|stop-color)$/.test(pk)) return '';
  if (pk === 'color' && /var\s*\(/i.test(pv)) return 'currentColor';
  return safeColorValue(pv);
}

function fnv1aHex(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return ('00000000' + h.toString(16)).slice(-8);
}

function namespaceSvgIds(markup) {
  if (!markup || markup.indexOf('id="') < 0) return markup;
  // 先剥掉旧的 wbsi 前缀再算哈希，保证 rebuildSvg 幂等、重复清洗不叠加前缀。
  const stripOld = (id) => String(id).replace(/^(?:wbsi-[0-9a-f]{8}-)+/i, '');
  const idMatches = [];
  markup = markup.replace(/ id="([^"]+)"/g, (_all, id) => {
    const cleanId = stripOld(id);
    if (!cleanId || cleanId.length > 160) return '';
    idMatches.push(cleanId);
    return ' id="' + escapeXmlText(cleanId) + '"';
  });
  // 哈希前同时剥掉 url(#...) / href="#..." 引用里的旧 wbsi 前缀，保证二次清洗哈希输入完全一致（幂等）。
  const hash = fnv1aHex(markup.replace(/wbsi-[0-9a-f]{8}-/gi, ''));
  const prefix = 'wbsi-' + hash + '-';
  if (!idMatches.length) return markup;
  const idSet = new Set(idMatches);
  markup = markup.replace(/ id="([^"]+)"/g, (_all, id) => ' id="' + prefix + stripOld(id) + '"');
  markup = markup.replace(/url\(\s*['"]?(#[^)'"\s]+)['"]?\s*\)/g, (all, ref) => {
    const raw = stripOld(ref.slice(1));
    return idSet.has(raw) ? 'url(#' + prefix + raw + ')' : all;
  });
  markup = markup.replace(/(href=")#([^"]+)(")/g, (all, pre, ref, post) => {
    const raw = stripOld(ref);
    return idSet.has(raw) ? pre + '#' + prefix + raw + post : all;
  });
  return markup;
}

function parseSvgAttrs(str) {
  const out = [];
  const aRe = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>/]+))/g;
  let am;
  while ((am = aRe.exec(str))) {
    const k = am[1];
    const v = am[2] !== undefined ? am[2] : am[3] !== undefined ? am[3] : (am[4] || '');
    out.push([k, v]);
  }
  return out;
}

function renderCleanNode(node, isRoot) {
  let attrs = '';
  let width = '', height = '', hasViewBox = false, hasFill = false;
  for (const [k, rawV] of node.attrs) {
    const kl = k.toLowerCase();
    if (kl === 'width') { width = String(rawV).replace(/px$/i, '').trim(); if (isRoot) continue; }
    if (kl === 'height') { height = String(rawV).replace(/px$/i, '').trim(); if (isRoot) continue; }
    if (kl === 'class' || kl === 'classname' || kl.startsWith('on') || kl === 'xmlns:xlink') continue;
    if (k === 'style') {
      const css = String(rawV).split(';').map((s) => s.trim()).filter(Boolean).map((decl) => {
        const ci = decl.indexOf(':');
        if (ci < 0) return '';
        const pk = decl.slice(0, ci).trim().toLowerCase();
        if (isRoot && (pk === 'color' || pk === 'width' || pk === 'height')) return '';
        const cv = cleanStyleValue(pk, decl.slice(ci + 1).trim());
        return cv ? pk + ':' + cv : '';
      }).filter(Boolean).join(';');
      if (css) attrs += ' style="' + css + '"';
      continue;
    }
    const name = attrName(k);
    if (!ICON_ATTRS[name]) continue;
    if (name === 'viewBox') hasViewBox = true;
    if (name === 'fill') {
      hasFill = true;
      const cv = safeColorValue(rawV);
      if (cv) attrs += ' fill="' + escapeXmlText(cv) + '"';
      continue;
    }
    if (name === 'stroke' || name === 'stop-color' || name === 'color') {
      if (isRoot && name === 'color') continue; // 根节点 color 强制继承外层主题文字色
      const cv = safeColorValue(rawV);
      if (cv) attrs += ' ' + name + '="' + escapeXmlText(cv) + '"';
      continue;
    }
    if (name === 'fill-opacity' || name === 'stroke-opacity' || name === 'opacity' || name === 'stop-opacity') {
      const cv = cleanStyleValue(name, rawV);
      if (cv) attrs += ' ' + name + '="' + cv + '"';
      continue;
    }
    if (name === 'clip-path' || name === 'mask') {
      const uv = safeLocalUrlValue(rawV);
      if (uv) attrs += ' ' + name + '="' + uv + '"';
      continue;
    }
    const sv = String(rawV);
    if (/url\s*\(/i.test(sv)) {
      const uv = safeLocalUrlValue(sv);
      if (!uv) continue;
      attrs += ' ' + name + '="' + escapeXmlText(uv) + '"';
      continue;
    }
    if (name === 'href' || name === 'xlink:href') {
      if (!/^#[\w:.-]+$/.test(sv)) continue;
    }
    if (sv.length > 20000 || /[<>]/.test(sv)) continue;
    attrs += ' ' + name + '="' + escapeXmlText(sv) + '"';
  }
  if (node.tag === 'svg') {
    if (!hasViewBox && /^\d+(?:\.\d+)?$/.test(width) && /^\d+(?:\.\d+)?$/.test(height) && Number(width) > 0 && Number(height) > 0) {
      attrs += ' viewBox="0 0 ' + width + ' ' + height + '"';
    }
    // 根节点未显式声明 fill 时默认 currentColor，避免未写 fill 的路径在深色模式下渲染成纯黑。
    if (!hasFill) attrs += ' fill="currentColor"';
    attrs += ' aria-hidden="true"';
  }
  const inner = node.children.map((c) => (c.text !== undefined ? escapeXmlText(c.text) : renderCleanNode(c, false))).join('');
  if (SVG_VOID_TAGS[node.tag]) return '<' + node.tag + attrs + '/>';
  return '<' + node.tag + attrs + '>' + inner + '</' + node.tag + '>';
}

function tokenizeSvgTags(src) {
  // 引号感知标签切分：避免属性值里出现 '>' 时切断标签。
  const tokens = [];
  let i = 0, lastText = 0;
  const n = src.length;
  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt < 0) break;
    if (src.startsWith('<!--', lt)) {
      if (lt > lastText) tokens.push({ text: src.slice(lastText, lt) });
      const end = src.indexOf('-->', lt + 4);
      i = end < 0 ? n : end + 3;
      lastText = i;
      continue;
    }
    if (src[lt + 1] === '?' || src[lt + 1] === '!') {
      const end = src.indexOf('>', lt + 2);
      if (lt > lastText) tokens.push({ text: src.slice(lastText, lt) });
      i = end < 0 ? n : end + 1;
      lastText = i;
      continue;
    }
    const m = /^<(\/?)([a-zA-Z][\w:-]*)/.exec(src.slice(lt, lt + 80));
    if (!m) { i = lt + 1; continue; }
    let j = lt + m[0].length, quote = '';
    while (j < n) {
      const ch = src[j];
      if (quote) { if (ch === quote) quote = ''; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '>') break;
      j++;
    }
    if (j >= n) break;
    const inner = src.slice(lt + m[0].length, j);
    const selfClosing = /\/\s*$/.test(inner);
    const attrText = selfClosing ? inner.replace(/\/\s*$/, '') : inner;
    tokens.push({ text: src.slice(lastText, lt), closing: m[1] === '/', rawTag: m[2], attrText, selfClosing });
    i = j + 1;
    lastText = i;
  }
  if (lastText < n) tokens.push({ text: src.slice(lastText) });
  return tokens;
}

function rebuildSvg(svgSrc) {
  if (typeof svgSrc !== 'string' || !svgSrc) return '';
  const start = svgSrc.search(/<svg\b/i);
  if (start < 0) return '';
  const closeIdx = svgSrc.toLowerCase().lastIndexOf('</svg>');
  const src = closeIdx > start ? svgSrc.slice(start, closeIdx + 6) : svgSrc.slice(start);
  if (src.length > 1024 * 1024) return '';
  const tokens = tokenizeSvgTags(src);
  let root = null;
  const stack = [];
  for (const tok of tokens) {
    const top = stack.length ? stack[stack.length - 1] : null;
    if (!tok.rawTag) {
      if (top && !top.skip && tok.text) top.children.push({ text: tok.text });
      continue;
    }
    const rawLower = tok.rawTag.toLowerCase();
    const tag = ICON_TAGS[tok.rawTag] ? tok.rawTag : (TAG_CASE_MAP[rawLower] || null);
    if (tok.closing) {
      for (let i = stack.length - 1; i >= 0; i--) {
        const entry = stack[i];
        const matches = entry.skip ? entry.rawLower === rawLower : entry.tag === tag;
        if (matches) { stack.length = i; break; }
      }
      continue;
    }
    if (!tag) {
      // 非白名单容器（style/script/foreignObject/a 等）压入跳过帧，内部子节点与文本一并丢弃；
      // image 视作叶子直接丢弃不压栈，避免未自闭合写法吞掉后面的正常图形。
      if (!tok.selfClosing && rawLower !== 'image') stack.push({ skip: true, rawLower, children: [] });
      continue;
    }
    const node = { tag, attrs: parseSvgAttrs(tok.attrText || ''), children: [] };
    if (!root) {
      if (tag !== 'svg') continue;
      root = node;
    } else if (top && !top.skip) {
      top.children.push(node);
    } else {
      continue; // 跳过帧内或根 svg 外的节点丢弃
    }
    if (!tok.selfClosing && !SVG_VOID_TAGS[tag]) stack.push(node);
  }
  if (!root) return '';
  const clean = renderCleanNode(root, true);
  if (!clean || !/<svg\b[^>]*>/.test(clean)) return '';
  return namespaceSvgIds(clean);
}

function iconFromUrl(url) {
  const src = String(url || '').trim();
  if (!src || src.length > 400000) return null;
  if (/^data:image\/svg\+xml/i.test(src)) {
    try {
      const comma = src.indexOf(',');
      if (comma < 0) return null;
      const meta = src.slice(0, comma);
      const data = src.slice(comma + 1);
      const svgText = /;base64/i.test(meta) ? Buffer.from(data, 'base64').toString('utf8') : decodeURIComponent(data);
      const markup = rebuildSvg(svgText);
      if (markup) return { type: 'svg', markup };
      if (/;base64/i.test(meta)) return { type: 'img', src: 'data:image/svg+xml;base64,' + Buffer.from(svgText, 'utf8').toString('base64') };
      return null;
    } catch (_) { return null; }
  }
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(src)) {
    const cleanSrc = src.replace(/^data:image\/jpg;base64,/i, 'data:image/jpeg;base64,');
    if (cleanSrc.length > 300000 || !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(cleanSrc)) return null;
    return { type: 'img', src: cleanSrc };
  }
  if (/^https?:\/\//i.test(src)) {
    try {
      const u = new URL(src);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
      if (u.hostname === '169.254.169.254' || u.hostname === 'metadata.google.internal') return null;
      return { type: 'remote', src: u.toString() };
    } catch (_) { return null; }
  }
  // file:// 与其它协议一律拒绝，避免把本机任意文件读入接口响应。
  return null;
}

function normalizeIconDescriptor(value) {
  if (!value || typeof value !== 'object') return null;
  if (value.type === 'svg' && typeof value.markup === 'string') {
    const clean = rebuildSvg(value.markup);
    return clean ? { type: 'svg', markup: clean } : null;
  }
  if (value.type === 'img' && typeof value.src === 'string') {
    return iconFromUrl(value.src) && value.src.startsWith('data:image/') ? iconFromUrl(value.src) : null;
  }
  return null;
}

// ============================================================================
// 3. 沙箱化源码求值器（把宿主图标组件渲染成 SVG 字符串，不执行 DOM/网络副作用）
// ============================================================================

function createSourceEvaluator(fileText, selfDir, readFromDir, sharedState, scopeHintStart, scopeHintEnd) {
  const state = sharedState || { evaluators: new Map(), modules: new Map(), subReadCache: new Map() };
  const scopeStart = scopeHintStart != null ? scopeHintStart : 0;
  const scopeEnd = scopeHintEnd != null ? scopeHintEnd : fileText.length;

  const moduleIndex = new Map();
  {
    const re = /[,{]\s*(\d{1,6})\s*\(([A-Za-z0-9_$,\s]*)\)\s*\{/g;
    let m;
    while ((m = re.exec(fileText))) {
      if (m[2].length < 60 && !moduleIndex.has(m[1])) {
        moduleIndex.set(m[1], {
          openBrace: m.index + m[0].lastIndexOf('{'),
          params: m[2].split(',').map((s) => s.trim()).filter(Boolean),
        });
      }
    }
  }

  const importBindings = Object.create(null);
  {
    const importRe = /import\s*(?:([\w$]+)\s*,\s*)?(?:\{([^}]*)\}|\*\s*as\s+([\w$]+)|([\w$]+))?\s*from\s*["']([^"']+)["']/g;
    let m;
    while ((m = importRe.exec(fileText))) {
      const spec = m[5];
      if (!spec.startsWith('.') && !spec.startsWith('/')) continue;
      const bindDefault = m[1] || m[4];
      if (bindDefault) importBindings[bindDefault] = { spec, name: 'default' };
      if (m[3]) importBindings[m[3]] = { spec, namespace: true };
      if (m[2]) {
        for (const part of m[2].split(',')) {
          const mm = part.trim().match(/^([\w$]+)(?:\s+as\s+([\w$]+))?$/);
          if (mm) importBindings[mm[2] || mm[1]] = { spec, name: mm[1] };
        }
      }
    }
  }

  const SENTINEL = Symbol.for('react.memo_cache_sentinel');
  const runtime = {};
  runtime.Fragment = 'g';
  runtime.jsx = runtime.jsxs = runtime.jsxDEV = (type, props, key) => {
    const p = Object.assign({}, props || {});
    if (key !== undefined) p.key = key;
    return { type, props: p };
  };
  runtime.createElement = (type, props, ...children) => {
    const p = Object.assign({}, props || {});
    if (children.length) p.children = children.length === 1 ? children[0] : children;
    return { type, props: p };
  };
  runtime.memo = (fn) => (props) => { try { return typeof fn === 'function' ? fn(props) : fn; } catch (_) { return null; } };
  runtime.forwardRef = (fn) => (props) => { try { return fn(props, null); } catch (_) { return null; } };
  runtime.c = (n) => new Array(Math.min(64, Math.max(8, Number(n) || 16))).fill(SENTINEL);
  runtime.useState = (v) => [typeof v === 'function' ? (() => { try { return v(); } catch (_) { return undefined; } })() : v, () => {}];
  runtime.useRef = (v) => ({ current: v });
  runtime.useMemo = (fn) => { try { return fn(); } catch (_) { return undefined; } };
  runtime.useCallback = (fn) => fn;
  runtime.useEffect = runtime.useLayoutEffect = () => {};
  runtime.useId = () => 'wbs-id';
  runtime.useReducer = (_r, init) => [init, () => {}];

  const NS_PROPS = {
    jsx: runtime.jsx, jsxs: runtime.jsxs, jsxDEV: runtime.jsxDEV,
    createElement: runtime.createElement, Fragment: 'g',
    c: runtime.c, memo: runtime.memo, forwardRef: runtime.forwardRef,
    useState: runtime.useState, useRef: runtime.useRef, useMemo: runtime.useMemo,
    useCallback: runtime.useCallback, useEffect: runtime.useEffect, useLayoutEffect: runtime.useLayoutEffect,
    useId: runtime.useId, useReducer: runtime.useReducer,
  };
  const nsProxy = new Proxy(function () { return null; }, {
    get(_t, prop) {
      if (typeof prop === 'symbol') return undefined;
      if (prop === 'default') return nsProxy;
      if (prop === 'then' || prop === 'style') return undefined;
      if (Object.prototype.hasOwnProperty.call(NS_PROPS, prop)) return NS_PROPS[prop];
      return nsProxy;
    },
    apply() { return null; },
    set() { return true; },
  });

  const SAFE_BUILTINS = { Symbol, Object, Array, Math, JSON, String, Number, Boolean, RegExp, Error, TypeError, Map, Set, Promise, parseInt, parseFloat, isNaN, isFinite, NaN, Infinity, undefined, Date };
  const BLOCKED_GLOBALS = new Set([
    'window', 'document', 'process', 'global', 'globalThis', 'self', 'require', 'module', 'exports',
    'navigator', 'fetch', 'XMLHttpRequest', 'localStorage', 'sessionStorage', 'console', 'eval',
    'Function', 'DOMParser', 'XMLSerializer', 'URL', 'WebSocket', 'Worker', 'setTimeout', 'setInterval',
  ]);

  const contexts = new Map();
  const depthMasks = new Map();
  const identCache = new Map();

  function getFlags(s, e) {
    const key = s + ':' + e;
    if (!depthMasks.has(key)) depthMasks.set(key, buildDepthFlags(fileText, s, e));
    return depthMasks.get(key);
  }

  function getContext(s, e, extra) {
    const key = s + ':' + e + ':' + (extra ? 'm' : 's');
    if (contexts.has(key)) return contexts.get(key);
    const globalProxy = new Proxy({}, {
      has(_t, prop) {
        if (typeof prop === 'symbol') return false;
        if (BLOCKED_GLOBALS.has(prop)) return false;
        return true;
      },
      get(_t, prop) {
        if (typeof prop === 'symbol') return undefined;
        if (extra && Object.prototype.hasOwnProperty.call(extra, prop)) return extra[prop];
        if (Object.prototype.hasOwnProperty.call(NS_PROPS, prop)) return NS_PROPS[prop];
        if (Object.prototype.hasOwnProperty.call(SAFE_BUILTINS, prop)) return SAFE_BUILTINS[prop];
        return resolveIdent(String(prop), s, e, 0, new Set());
      },
      set() { return true; },
    });
    const ctx = vm.createContext(globalProxy, { codeGeneration: { strings: false, wasm: false } });
    contexts.set(key, ctx);
    return ctx;
  }

  function makeRequire(depth) {
    const req = function (id) { return loadModule(String(id), depth + 1); };
    req.d = function (exp, a, b) {
      try {
        if (!exp) return;
        if (b && typeof b === 'object') {
          for (const k of Object.keys(b)) {
            if (!(k in exp)) {
              try { Object.defineProperty(exp, k, { value: b[k], enumerable: true, configurable: true }); } catch (_) {}
            }
          }
          return;
        }
        if (a && typeof a === 'object') {
          for (const k of Object.keys(a)) {
            if (typeof a[k] !== 'function') continue;
            if (!(k in exp)) {
              try { Object.defineProperty(exp, k, { get: function () { try { return a[k](); } catch (_) { return undefined; } }, enumerable: true, configurable: true }); } catch (_) {}
            }
          }
        }
      } catch (_) {}
    };
    req.r = (exp) => { try { if (exp) Object.defineProperty(exp, '__esModule', { value: true }); } catch (_) {} };
    req.o = (obj, k) => Object.prototype.hasOwnProperty.call(obj || {}, k);
    req.n = (mod) => (mod && mod.__esModule ? mod.default : mod);
    req.p = '';
    return new Proxy(req, { get(t, prop) { return prop in t ? t[prop] : undefined; } });
  }

  function loadModule(id, depth) {
    id = String(id);
    const cacheKey = 'm:' + id;
    if (state.modules.has(cacheKey)) return state.modules.get(cacheKey);
    if (depth > 6 || state.modules.size > 120) return nsProxy;
    const info = moduleIndex.get(id);
    if (!info) { state.modules.set(cacheKey, nsProxy); return nsProxy; }
    const end = info.bodyEnd || (info.bodyEnd = scanEnd(fileText, info.openBrace + 1, ['}']));
    const body = fileText.slice(info.openBrace + 1, end);
    if (body.length > 120000) { state.modules.set(cacheKey, nsProxy); return nsProxy; }
    const exportsObj = {};
    const moduleObj = { exports: exportsObj };
    state.modules.set(cacheKey, exportsObj);
    const reqFn = makeRequire(depth);
    const context = getContext(info.openBrace + 1, end, {
      module: moduleObj, exports: exportsObj, __webpack_require__: reqFn, __webpack_exports__: exportsObj,
    });
    const argVals = [];
    for (let i = 0; i < Math.min(3, info.params.length); i++) argVals.push(i === 0 ? moduleObj : i === 1 ? exportsObj : reqFn);
    try {
      const fn = vm.runInContext('(function(' + info.params.slice(0, 3).join(',') + ') {\n' + body + '\n})', context, { timeout: 200 });
      fn.apply(null, argVals);
      const result = (moduleObj.exports && (typeof moduleObj.exports === 'object' || typeof moduleObj.exports === 'function')) ? moduleObj.exports : exportsObj;
      state.modules.set(cacheKey, result);
      return result;
    } catch (_) {
      state.modules.set(cacheKey, nsProxy);
      return nsProxy;
    }
  }

  function topLevelCandidates(name, s, e) {
    const flags = getFlags(s, e);
    const out = [];
    const escName = name.replace(/\$/g, '\\$');
    const re = new RegExp('([,;]\\s*(?:var\\s+|let\\s+|const\\s+)?|(?:var|let|const)\\s+)' + escName + '\\s*=(?![=>])|function\\s+' + escName + '\\s*\\(', 'g');
    re.lastIndex = s;
    let m;
    while ((m = re.exec(fileText)) && m.index < e) {
      const isFn = m[0].indexOf('function') === 0;
      let valStart = isFn ? m.index : m.index + m[0].length;
      if (!isFn) { while (valStart < e && /\s/.test(fileText[valStart])) valStart++; }
      const fIdx = valStart - s;
      if (fIdx >= 0 && fIdx < flags.length && flags[fIdx] === 1) {
        out.push({ start: valStart, isFunctionDecl: isFn });
      }
    }
    return out;
  }

  function extractCandidateText(start, isFunctionDecl, e) {
    if (isFunctionDecl) {
      const brace = fileText.indexOf('{', start);
      if (brace < 0 || brace > e) return '';
      const close = scanEnd(fileText, brace + 1, ['}']);
      return fileText.slice(start, close + 1).trim();
    }
    const end = scanEnd(fileText, start, [',', ';', '\n']);
    return fileText.slice(start, end).trim();
  }

  function extractUrlFromCandidate(cand) {
    const m = cand.match(/^([A-Za-z_$][\w$]*\s*\(\s*)?(\{\s*url\s*:\s*)/);
    if (!m) return null;
    const objStart = m[1] ? m[1].length : 0;
    const objEnd = scanEnd(cand, objStart + 1, ['}']);
    const objText = cand.slice(objStart, objEnd + 1);
    if (objText.length > 100000) return null;
    try {
      const val = vm.runInNewContext('(' + objText + ')', { String, Object }, { timeout: 30 });
      if (val && typeof val.url === 'string') return val.url;
    } catch (_) {}
    return null;
  }

  function readSpecFromHere(spec) {
    if (!readFromDir) return null;
    const fullRel = spec.startsWith('/') ? path.posix.normalize(spec) : path.posix.normalize(path.posix.join(selfDir, spec));
    if (state.subReadCache.has(fullRel)) return state.subReadCache.get(fullRel);
    let txt = null;
    try { txt = readFromDir(fullRel); } catch (_) {}
    state.subReadCache.set(fullRel, txt);
    return txt;
  }

  function getSubEvaluator(fullRel, targetDir, targetText) {
    const cacheKey = 'sub:' + fullRel;
    if (state.evaluators.has(cacheKey)) return state.evaluators.get(cacheKey);
    const sub = createSourceEvaluator(targetText, targetDir, readFromDir, state, 0, targetText.length);
    state.evaluators.set(cacheKey, sub);
    return sub;
  }

  function resolveImportBinding(binding, depth, seen) {
    if (!binding || depth > 8 || !readFromDir) return nsProxy;
    if (binding.namespace) return nsProxy;
    const fullRel = path.posix.normalize(path.posix.join(selfDir, binding.spec));
    const key = 'imp:' + fullRel + ':' + binding.name;
    if (identCache.has(key)) return identCache.get(key);
    if (seen.has(key)) return nsProxy;
    seen.add(key);
    const targetText = readSpecFromHere(binding.spec);
    if (!targetText) return nsProxy;
    const targetDir = path.posix.dirname(fullRel);
    const sub = getSubEvaluator(fullRel, targetDir, targetText);
    const val = sub.resolveExport(binding.name, depth + 1, seen);
    identCache.set(key, val);
    return val;
  }

  function resolveIdent(name, s, e, depth, seen) {
    if (!name || depth > 12) return nsProxy;
    if (importBindings[name] && s <= scopeStart + 1) {
      return resolveImportBinding(importBindings[name], depth, seen || new Set());
    }
    const cacheKey = name + '@' + s + ':' + e;
    if (identCache.has(cacheKey)) return identCache.get(cacheKey);
    if (Object.prototype.hasOwnProperty.call(NS_PROPS, name)) return NS_PROPS[name];
    const positions = topLevelCandidates(name, s, e);
    for (const pos of positions.slice(0, 12)) {
      const cand = extractCandidateText(pos.start, pos.isFunctionDecl, e);
      if (!cand || cand.length < 2 || cand.length > 80000) continue;
      const url = extractUrlFromCandidate(cand);
      if (url) {
        const marker = { __iconUrl: url };
        identCache.set(cacheKey, marker);
        return marker;
      }
      const reqCall = cand.match(/^([A-Za-z_$][\w$]*)\(\s*(\d+)\s*\)$/);
      if (reqCall && moduleIndex.size > 20) {
        const mod = loadModule(reqCall[2], depth + 1);
        identCache.set(cacheKey, mod);
        return mod;
      }
      if (cand[0] !== '{' && !/svg|jsx|createElement|\.c\(|memo|forwardRef/.test(cand)) continue;
      try {
        const ctx = getContext(s, e);
        const val = vm.runInContext('(' + cand + ')', ctx, { timeout: 120 });
        if (val && (typeof val === 'function' || typeof val === 'object')) {
          identCache.set(cacheKey, val);
          return val;
        }
      } catch (_) { /* 尝试下一个候选 */ }
    }
    return nsProxy;
  }

  function serializeNode(node, depth = 0) {
    if (node == null || depth > 16 || node === false || node === true) return '';
    if (typeof node === 'string') return node.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    if (typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map((n) => serializeNode(n, depth)).join('');
    if (typeof node === 'function') {
      try { return serializeNode(node({}), depth + 1); } catch (_) { return ''; }
    }
    if (typeof node !== 'object') return '';
    if (node.__iconUrl) return '<img src="' + escapeXmlText(node.__iconUrl) + '"/>';
    const type = node.type;
    const props = node.props || {};
    if (type && typeof type === 'object') {
      if (type.__iconUrl) return '<img src="' + escapeXmlText(type.__iconUrl) + '"/>';
      if (typeof type.render === 'function') { try { return serializeNode(type.render(props, null), depth + 1); } catch (_) { return ''; } }
      if (type.type) return serializeNode({ type: type.type, props }, depth + 1);
      return '';
    }
    if (typeof type === 'function') {
      let out;
      try { out = type.prototype && type.prototype.isReactComponent ? new type(props).render() : type(props); } catch (_) { return ''; }
      return serializeNode(out, depth + 1);
    }
    if (typeof type !== 'string' || !ICON_TAGS[type]) return '';
    let attrs = '';
    for (const key of Object.keys(props)) {
      if (key === 'children' || key === 'key' || key === 'ref') continue;
      const value = props[key];
      if (key === 'style' && value && typeof value === 'object') {
        const css = Object.keys(value).map((k) => {
          const v = value[k];
          if (v == null || (typeof v !== 'string' && typeof v !== 'number')) return '';
          const prop = k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
          const cv = prop === 'color' && /var\s*\(/i.test(String(v)) ? 'currentColor' : cleanStyleValue(prop, v);
          return cv ? prop + ':' + cv : '';
        }).filter(Boolean).join(';');
        if (css) attrs += ' style="' + css + '"';
        continue;
      }
      if (value === null || value === undefined || typeof value === 'object' || typeof value === 'function' || typeof value === 'boolean') continue;
      const name = attrName(key);
      if (!ICON_ATTRS[name] || name === 'class') continue;
      if (name === 'fill' || name === 'stroke' || name === 'stop-color' || name === 'color') {
        if (name === 'color') continue;
        const cv = safeColorValue(value);
        if (cv) attrs += ' ' + name + '="' + escapeXmlText(cv) + '"';
        continue;
      }
      if (name === 'fill-opacity' || name === 'stroke-opacity' || name === 'opacity' || name === 'stop-opacity') {
        const cv = cleanStyleValue(name, value);
        if (cv) attrs += ' ' + name + '="' + cv + '"';
        continue;
      }
      const sv = String(value);
      if (/url\s*\(/i.test(sv)) {
        const uv = safeLocalUrlValue(sv);
        if (!uv) continue;
        attrs += ' ' + name + '="' + escapeXmlText(uv) + '"';
        continue;
      }
      if ((name === 'href' || name === 'xlink:href') && !/^#[\w:.-]+$/.test(sv)) continue;
      if (sv.length > 20000 || /[<>]/.test(sv)) continue;
      attrs += ' ' + name + '="' + escapeXmlText(sv) + '"';
    }
    const voidTag = !!SVG_VOID_TAGS[type];
    if (voidTag) return '<' + type + attrs + '/>';
    return '<' + type + attrs + '>' + serializeNode(props.children, depth + 1) + '</' + type + '>';
  }

  function entryToIcon(entry) {
    if (!entry) return null;
    if (entry.__iconUrl) return iconFromUrl(entry.__iconUrl);
    if (typeof entry === 'object' && entry.type && typeof entry.type === 'object' && entry.type.__iconUrl) return iconFromUrl(entry.type.__iconUrl);
    let markup = '';
    try {
      const node = (typeof entry === 'object' && entry.type !== undefined) ? entry :
        (typeof entry === 'function' || (typeof entry === 'object' && (entry.render || entry.type))) ? { type: entry, props: {} } : null;
      if (node) markup = serializeNode(node, 0);
    } catch (_) { markup = ''; }
    if (markup) {
      if (/<svg\b/i.test(markup)) {
        const clean = rebuildSvg(markup);
        if (clean) return { type: 'svg', markup: clean };
      }
      const imgMatch = markup.match(/<img\b[^>]*\bsrc="([^"]+)"/i);
      if (imgMatch) return iconFromUrl(imgMatch[1]);
    }
    return null;
  }

  return {
    resolveLocalName(name, depth = 0, seen = new Set()) {
      return resolveIdent(name, scopeStart, scopeEnd, depth, seen);
    },
    resolveExport(exportName, depth = 0, seen = new Set()) {
      const eKey = 'exp:' + exportName;
      if (identCache.has(eKey)) return identCache.get(eKey);
      const re = /export\s*\{([^}]*)\}(?:\s*from\s*["']([^"']+)["'])?/g;
      let m;
      let localName = null;
      let reExport = null;
      while ((m = re.exec(fileText))) {
        for (const part of m[1].split(',')) {
          const mm = part.trim().match(/^([\w$]+)(?:\s+as\s+([\w$]+))?$/);
          if (mm && (mm[2] || mm[1]) === exportName) {
            if (m[2]) reExport = { spec: m[2], name: mm[1] };
            else localName = mm[1];
            break;
          }
        }
        if (localName || reExport) break;
      }
      let val = nsProxy;
      if (reExport) {
        const fullRel = path.posix.normalize(path.posix.join(selfDir, reExport.spec));
        const targetText = readSpecFromHere(reExport.spec);
        if (targetText) {
          const sub = getSubEvaluator(fullRel, path.posix.dirname(fullRel), targetText);
          val = sub.resolveExport(reExport.name, depth + 1, seen || new Set());
        }
      } else if (localName) {
        val = resolveIdent(localName, scopeStart, scopeEnd, depth + 1, seen);
      } else if (new RegExp('export\\s+(?:const|let|var|function)\\s+' + exportName.replace(/\$/g, '\\$') + '\\b').test(fileText)) {
        val = resolveIdent(exportName, scopeStart, scopeEnd, depth + 1, seen);
      }
      identCache.set(eKey, val);
      return val;
    },
    evalMapAt(openBrace, scopeStartArg, scopeEndArg) {
      const closeBrace = scanEnd(fileText, openBrace + 1, ['}']);
      const text = fileText.slice(openBrace, closeBrace + 1);
      if (text.length > 300000) return {};
      let obj = null;
      try {
        obj = vm.runInContext('(' + text + ')', getContext(scopeStartArg, scopeEndArg), { timeout: 400 });
      } catch (_) {
        return {};
      }
      const out = {};
      if (!obj || typeof obj !== 'object') return out;
      for (const key of Object.keys(obj)) {
        out[String(key).toLowerCase()] = entryToIcon(obj[key]);
      }
      return out;
    },
  };
}

// ============================================================================
// 4. 从单个 bundle 源码中发现并合并品牌图标表
// ============================================================================

const BRAND_PROBE_KEYS = ['openai', 'deepseek', 'claude', 'kimi', 'gemini', 'hunyuan', 'glm', 'minimax'];
const TIER_ALIASES = { 'fast-model': 'fast', 'balanced-model': 'balanced', 'primary-model': 'primary', 'deep-model': 'deep' };

function scoreFamilyMap(map) {
  const keys = Object.keys(map).filter((k) => map[k] && (map[k].type === 'svg' || map[k].type === 'img'));
  if (keys.length < 4) return 0;
  const brandHits = BRAND_PROBE_KEYS.filter((k) => map[k]).length;
  if (brandHits < 2) return 0;
  return keys.length * 10 + brandHits * 25 + ((map.default || map.auto) ? 15 : 0) + (map.stepfun ? 5 : 0);
}

function extractFamiliesFromSource(fileText, selfDir, readFromDir, options = {}) {
  const families = {};
  const remoteUrls = {};
  if (typeof fileText !== 'string' || fileText.length < 64) return { families, remoteUrls };
  const budgetMs = Number(options.timeBudgetMs) > 0 ? Number(options.timeBudgetMs) : 6000;
  const deadline = Date.now() + budgetMs;
  const sharedState = { evaluators: new Map(), modules: new Map(), subReadCache: new Map() };
  const ev = createSourceEvaluator(fileText, selfDir, readFromDir, sharedState, 0, fileText.length);

  const scopes = new Map();
  const openRe = /\{\s*["']?openai["']?\s*:/g;
  let m;
  while ((m = openRe.exec(fileText)) && scopes.size < 8) {
    const snippet = fileText.slice(m.index, m.index + 500);
    if (!/deepseek/i.test(snippet)) continue;
    const braceIdx = m.index;
    const mod = findEnclosingModule(fileText, braceIdx);
    const bodyStart = mod && mod.bodyStart < braceIdx && braceIdx < mod.bodyEnd ? mod.bodyStart : 0;
    const bodyEnd = mod && mod.bodyStart < braceIdx && braceIdx < mod.bodyEnd ? mod.bodyEnd : fileText.length;
    const sKey = bodyStart + ':' + bodyEnd;
    if (!scopes.has(sKey)) scopes.set(sKey, { bodyStart, bodyEnd, braces: [] });
    const sc = scopes.get(sKey);
    if (sc.braces.length < 10 && !sc.braces.includes(braceIdx)) sc.braces.push(braceIdx);
  }

  const candidates = [];
  for (const sc of scopes.values()) {
    const braces = sc.braces.slice();
    if (candidates.length < 40) {
      const flags = buildDepthFlags(fileText, sc.bodyStart, sc.bodyEnd);
      const spreadRe = /[,;]\s*(?:var\s+|let\s+|const\s+)?[A-Za-z_$][\w$]*\s*=\s*\{\s*\.\.\./g;
      spreadRe.lastIndex = sc.bodyStart;
      let sm, spreadCount = 0;
      while ((sm = spreadRe.exec(fileText)) && sm.index < sc.bodyEnd && spreadCount < 12) {
        const braceIdx = sm.index + sm[0].lastIndexOf('{');
        const fIdx = braceIdx - sc.bodyStart;
        if (fIdx >= 0 && fIdx < flags.length && flags[fIdx] === 1 && !braces.includes(braceIdx)) {
          braces.push(braceIdx);
          spreadCount++;
        }
      }
    }
    for (const b of braces) candidates.push({ openBrace: b, scopeStart: sc.bodyStart, scopeEnd: sc.bodyEnd });
  }

  const rankedMaps = [];
  for (const c of candidates.slice(0, 48)) {
    if (Date.now() > deadline) break;
    const map = ev.evalMapAt(c.openBrace, c.scopeStart, c.scopeEnd);
    const score = scoreFamilyMap(map);
    if (score > 0) rankedMaps.push({ map, score });
  }
  rankedMaps.sort((a, b) => b.score - a.score);
  for (const { map } of rankedMaps) {
    for (const key of Object.keys(map)) {
      const icon = map[key];
      if (icon && (icon.type === 'svg' || icon.type === 'img')) {
        if (!families[key]) families[key] = icon;
      } else if (icon && icon.type === 'remote' && icon.src) {
        if (!remoteUrls[key] && !families[key]) remoteUrls[key] = icon.src;
      }
    }
  }
  // 档位别名补齐（fast <-> fast-model 等），以及 default 兜底。
  for (const [a, b] of Object.entries(TIER_ALIASES)) {
    if (!families[a] && families[b]) families[a] = families[b];
    if (!families[b] && families[a]) families[b] = families[a];
  }
  if (!families.hy && families.hunyuan) families.hy = families.hunyuan;
  if (!families.hy3 && families.hy) families.hy3 = families.hy;
  if (!families.default && families.auto) families.default = families.auto;
  return { families, remoteUrls };
}

// ============================================================================
// 5. asar 与安装目录资源发现（纯 fs 只读，支持 versions/<ver>/ 多层目录）
// ============================================================================

function readAsarHeader(asarFile) {
  const fd = fs.openSync(asarFile, 'r');
  try {
    const b = Buffer.alloc(16);
    if (fs.readSync(fd, b, 0, 16, 0) < 16) return null;
    const headerSize = b.readUInt32LE(12);
    if (headerSize <= 0 || headerSize > 128 * 1024 * 1024) return null;
    const hbuf = Buffer.alloc(headerSize);
    fs.readSync(fd, hbuf, 0, headerSize, 16);
    const json = JSON.parse(hbuf.toString('utf8'));
    const dataOffset = 8 + b.readUInt32LE(4);
    return { json, dataOffset };
  } finally {
    fs.closeSync(fd);
  }
}

function readAsarFile(asarFile, relPath) {
  const cleanRel = String(relPath || '').replace(/^[/\\]+/, '');
  if (!cleanRel || cleanRel.includes('..')) return null;
  const header = readAsarHeader(asarFile);
  if (!header) return null;
  let cur = header.json;
  for (const p of cleanRel.split('/').filter(Boolean)) {
    if (!cur || !cur.files) return null;
    cur = cur.files[p];
  }
  if (!cur) return null;
  const localUnpacked = path.join(path.dirname(asarFile), 'app.asar.unpacked', ...cleanRel.split('/'));
  if (cur.unpacked || cur.offset === undefined) {
    return fs.readFileSync(localUnpacked);
  }
  const size = Number(cur.size);
  if (!Number.isFinite(size) || size < 0 || size > 64 * 1024 * 1024) return null;
  const fd = fs.openSync(asarFile, 'r');
  try {
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, header.dataOffset + Number(cur.offset));
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

function makeAsarReader(asarFile) {
  const cache = new Map();
  return (fullRel) => {
    const clean = String(fullRel || '').startsWith('/') ? String(fullRel) : '/' + String(fullRel || '');
    if (cache.has(clean)) return cache.get(clean);
    let txt = null;
    try {
      const buf = readAsarFile(asarFile, clean);
      if (buf && buf.length <= 32 * 1024 * 1024) txt = buf.toString('utf8');
    } catch (_) { txt = null; }
    cache.set(clean, txt);
    return txt;
  };
}

function walkAsarRanges(json, dataOffset) {
  const ranges = [];
  (function walk(node, prefix) {
    for (const k of Object.keys(node.files || {})) {
      const f = node.files[k];
      const fp = prefix + '/' + k;
      if (f.files) walk(f, fp);
      else if (fp.endsWith('.js') && !f.unpacked && f.offset !== undefined) {
        const size = Number(f.size) || 0;
        ranges.push({ start: dataOffset + Number(f.offset), size, end: dataOffset + Number(f.offset) + size, rel: fp });
      }
    }
  })(json, '');
  ranges.sort((a, b) => a.start - b.start);
  return ranges;
}

function findRelForOffset(ranges, offset) {
  let lo = 0, hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = ranges[mid];
    if (offset < r.start) hi = mid - 1;
    else if (offset >= r.end) lo = mid + 1;
    else return r.rel;
  }
  return null;
}

function bufferHasIconMapNeedle(buf, start, end) {
  // 粗筛 needle 命中位置（relative 到 buf），校验前面是 { 或 , 且附近出现 deepseek。
  const needles = [Buffer.from('openai:'), Buffer.from('"openai":')];
  const hits = [];
  for (const needle of needles) {
    let idx = 0;
    while (hits.length < 64 && (idx = buf.indexOf(needle, idx)) !== -1) {
      const abs = start + idx;
      if (abs < start || abs >= end) { idx += needle.length; continue; }
      let p = idx - 1;
      while (p >= 0 && (buf[p] === 32 || buf[p] === 9 || buf[p] === 10 || buf[p] === 13)) p--;
      const prevOk = p < 0 || buf[p] === 0x7b /* { */ || buf[p] === 0x2c /* , */;
      if (prevOk) {
        const tail = buf.subarray(idx, Math.min(buf.length, idx + 400)).toString('utf8');
        if (/deepseek/i.test(tail)) hits.push(abs);
      }
      idx += needle.length;
    }
  }
  return hits;
}

function scanAsarCandidateRelPaths(asarFile, header) {
  const ranges = walkAsarRanges(header.json, header.dataOffset);
  const st = fs.statSync(asarFile);
  const fd = fs.openSync(asarFile, 'r');
  const found = new Set();
  try {
    const CHUNK = 32 * 1024 * 1024, OVERLAP = 1024;
    const buf = Buffer.alloc(CHUNK + OVERLAP);
    const size = st.size;
    let pos = header.dataOffset;
    while (pos < size) {
      const readStart = Math.max(header.dataOffset, pos - OVERLAP);
      const want = Math.min(size - readStart, CHUNK + (pos - readStart));
      const got = fs.readSync(fd, buf, 0, want, readStart);
      if (got <= 0) break;
      const nextPos = pos + CHUNK;
      const view = buf.subarray(0, got);
      const endOffset = nextPos < size ? Math.min(readStart + got - OVERLAP, size) : size;
      const hits = bufferHasIconMapNeedle(view, readStart, endOffset);
      for (const abs of hits) {
        const rel = findRelForOffset(ranges, abs);
        if (rel) found.add(rel);
      }
      if (got < want) break;
      pos = nextPos;
    }
  } finally {
    fs.closeSync(fd);
  }
  return Array.from(found).slice(0, 16);
}

function listDirCandidateJsFiles(appDir, maxFiles = 80) {
  const out = [];
  const priorityDirs = ['extensions/genie/out/webviews', 'out/webviews', 'webviews', 'renderer/assets', 'renderer', 'out', 'dist'];
  const seen = new Set();
  const pushFile = (full, rel) => {
    if (seen.has(rel)) return;
    try {
      const st = fs.statSync(full);
      if (!st.isFile() || st.size > 30 * 1024 * 1024) return;
      seen.add(rel);
      out.push({ full, rel: '/' + rel.split(path.sep).join('/'), size: st.size, mtimeMs: st.mtimeMs });
    } catch (_) {}
  };
  for (const sub of priorityDirs) {
    const base = path.join(appDir, ...sub.split('/'));
    let entries = [];
    try { entries = fs.readdirSync(base); } catch (_) { continue; }
    entries = entries.filter((f) => f.endsWith('.js')).sort();
    for (const f of entries) {
      if (out.length >= maxFiles) break;
      pushFile(path.join(base, f), sub + '/' + f);
    }
    if (out.length >= maxFiles) break;
  }
  return out;
}

function directoryBundleSignature(appDir, jsFiles) {
  let h = '';
  try { h += 'dir:' + fs.statSync(appDir).mtimeMs + ';'; } catch (_) {}
  for (const f of jsFiles.slice(0, 60)) h += f.rel + ':' + f.size + ':' + Math.floor(f.mtimeMs) + ';';
  return 'd' + fnv1aHex(h);
}

function extractFamiliesFromDir(appDir) {
  const jsFiles = listDirCandidateJsFiles(appDir, 80);
  const signature = directoryBundleSignature(appDir, jsFiles);
  const families = {};
  const remoteUrls = {};
  let filesUsed = 0;
  for (const f of jsFiles) {
    if (filesUsed >= 10) break;
    let buf = null;
    try { buf = fs.readFileSync(f.full); } catch (_) { continue; }
    if (!bufferHasIconMapNeedle(buf, 0, buf.length).length) continue;
    filesUsed++;
    const txt = buf.toString('utf8');
    const reader = (fullRel) => {
      try {
        const clean = String(fullRel || '').replace(/^[/\\]+/, '');
        if (!clean || clean.split(/[\\/]/).includes('..')) return null;
        return fs.readFileSync(path.join(appDir, clean), 'utf8');
      } catch (_) { return null; }
    };
    const res = extractFamiliesFromSource(txt, path.posix.dirname(f.rel), reader, { timeBudgetMs: 5000 });
    for (const k of Object.keys(res.families)) if (!families[k]) families[k] = res.families[k];
    for (const k of Object.keys(res.remoteUrls)) if (!remoteUrls[k] && !families[k]) remoteUrls[k] = res.remoteUrls[k];
  }
  return { families, remoteUrls, signature };
}

function extractFamiliesFromAsar(asarFile, precomputedSignature) {
  const header = readAsarHeader(asarFile);
  if (!header) return { families: {}, remoteUrls: {}, signature: precomputedSignature || '' };
  const st = fs.statSync(asarFile);
  const signature = precomputedSignature || (st.size + ':' + st.mtimeMs);
  const relPaths = scanAsarCandidateRelPaths(asarFile, header);
  const families = {};
  const remoteUrls = {};
  const reader = makeAsarReader(asarFile);
  for (const rel of relPaths.slice(0, 10)) {
    let txt = '';
    try {
      const buf = readAsarFile(asarFile, rel);
      if (!buf) continue;
      txt = buf.toString('utf8');
    } catch (_) { continue; }
    const res = extractFamiliesFromSource(txt, path.posix.dirname(rel), reader, { timeBudgetMs: 6000 });
    for (const k of Object.keys(res.families)) if (!families[k]) families[k] = res.families[k];
    for (const k of Object.keys(res.remoteUrls)) if (!remoteUrls[k] && !families[k]) remoteUrls[k] = res.remoteUrls[k];
  }
  return { families, remoteUrls, signature };
}

function safeStat(p) {
  try { return fs.statSync(p); } catch (_) { return null; }
}

function findResourceCandidatesInDir(dir, out, addCandidate, priority) {
  if (!dir) return;
  const asarCandidates = [path.join(dir, 'resources', 'app.asar'), path.join(dir, 'Resources', 'app.asar')];
  const dirCandidates = [path.join(dir, 'resources', 'app'), path.join(dir, 'Resources', 'app')];
  for (const a of asarCandidates) {
    const st = safeStat(a);
    if (st && st.isFile()) addCandidate({ kind: 'asar', path: a, priority }, priority);
  }
  for (const d of dirCandidates) {
    const st = safeStat(d);
    if (st && st.isDirectory()) addCandidate({ kind: 'dir', path: d, priority }, priority);
  }
}

function discoverHostResources(options = {}) {
  const binaries = [];
  if (typeof options.getBinaryCandidates === 'function') {
    try {
      const list = options.getBinaryCandidates() || [];
      for (const b of list) if (b && typeof b === 'string') binaries.push(b);
    } catch (_) {}
  }
  for (const b of options.binaryCandidates || []) if (b && typeof b === 'string') binaries.push(b);

  const out = [];
  const seen = new Set();
  const pathKey = (p) => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));
  const addCandidate = (item, priority) => {
    const pk = pathKey(item.path);
    if (seen.has(pk)) return;
    seen.add(pk);
    item.priority = priority;
    out.push(item);
  };

  (options.extraResourceDirs || []).forEach((p, idx) => {
    if (!p) return;
    const st = safeStat(p);
    if (!st) return;
    if (st.isFile() && p.endsWith('.asar')) addCandidate({ kind: 'asar', path: p }, -100 + idx);
    else if (st.isDirectory()) {
      const nestedAsar = path.join(p, 'resources', 'app.asar');
      if (safeStat(nestedAsar)) addCandidate({ kind: 'asar', path: nestedAsar }, -100 + idx);
      else addCandidate({ kind: 'dir', path: p }, -100 + idx);
    }
  });

  const dirs = new Set();
  const versionDirs = [];
  binaries.forEach((raw, bi) => {
    const b = String(raw || '').trim().replace(/^"(.*)"$/, '$1');
    if (!b) return;
    let dir = path.dirname(b);
    for (let level = 0; level < 5 && dir && path.dirname(dir) !== dir; level++) {
      dirs.add(dir);
      for (const vRoot of [path.join(dir, 'versions'), path.join(path.dirname(dir), 'versions')]) {
        const st = safeStat(vRoot);
        if (!st || !st.isDirectory()) continue;
        let names = [];
        try { names = fs.readdirSync(vRoot); } catch (_) { continue; }
        for (const name of names) {
          const vd = path.join(vRoot, name);
          const vst = safeStat(vd);
          if (vst && vst.isDirectory()) versionDirs.push({ dir: vd, mtimeMs: vst.mtimeMs, bi });
        }
      }
      dir = path.dirname(dir);
    }
  });
  versionDirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const recentVersions = new Set();
  for (const v of versionDirs.slice(0, 8)) {
    dirs.add(v.dir);
    recentVersions.add(v.dir);
  }
  let idx = 0;
  for (const d of dirs) {
    findResourceCandidatesInDir(d, out, addCandidate, (recentVersions.has(d) ? 10 : 50) + idx++);
  }
  out.sort((a, b) => a.priority - b.priority);

  for (const item of out) {
    try {
      if (item.kind === 'asar') {
        const st = fs.statSync(item.path);
        item.signature = st.size + ':' + st.mtimeMs;
        item.key = 'asar:' + item.path;
      } else {
        item.key = 'dir:' + item.path;
        item.signature = directoryBundleSignature(item.path, listDirCandidateJsFiles(item.path, 80));
      }
    } catch (_) { item.skip = true; }
  }
  return out.filter((item) => !item.skip);
}

// ============================================================================
// 6. 宿主模型配置收集（快照 / local_storage(.info gzip+base64 或 JSON) / models.json）
// ============================================================================

const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/+~-]{0,159}$/;
const LOCAL_INFO_MAX_BYTES = 24 * 1024 * 1024;

function tryJsonParse(text) {
  try { return JSON.parse(text); } catch (_) { return undefined; }
}

function parseLocalStorageRaw(raw) {
  let val = tryJsonParse(raw);
  if (val === undefined) return null;
  for (let hop = 0; hop < 3 && typeof val === 'string'; hop++) {
    const s = val.trim();
    const direct = tryJsonParse(s);
    if (direct !== undefined) { val = direct; continue; }
    try {
      const un = zlib.gunzipSync(Buffer.from(s, 'base64'), { maxOutputLength: 64 * 1024 * 1024 }).toString('utf8');
      val = JSON.parse(un);
    } catch (_) { return null; }
  }
  return typeof val === 'object' && val !== null ? val : null;
}

function extractIconFields(obj) {
  let iconUrl = '';
  for (const k of ['iconUrl', 'icon_url', 'icon', 'logo', 'avatar']) {
    const v = obj[k];
    if (typeof v === 'string' && (/^data:image\//i.test(v) || /^https?:\/\//i.test(v))) { iconUrl = v.trim(); break; }
  }
  let iconId = '';
  for (const k of ['iconId', 'iconKey', 'icon_key']) {
    if (typeof obj[k] === 'string' && obj[k].trim()) { iconId = obj[k].trim(); break; }
  }
  if (!iconId && typeof obj.icon === 'string' && !/^(?:https?:|data:|\/)/i.test(obj.icon) && obj.icon.length <= 48) {
    iconId = obj.icon.trim();
  }
  const aliases = [];
  if (Array.isArray(obj.aliases)) {
    for (const a of obj.aliases) if (typeof a === 'string' && MODEL_ID_RE.test(a) && aliases.length < 32) aliases.push(a);
  }
  if (typeof obj.alias === 'string' && MODEL_ID_RE.test(obj.alias) && aliases.length < 32) aliases.push(obj.alias);
  return { iconUrl, iconId, aliases };
}

function looksLikeModelObject(obj, parentKey, hintKey) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  let id = typeof obj.id === 'string' ? obj.id : (typeof obj.modelId === 'string' ? obj.modelId : '');
  const name = typeof obj.name === 'string' ? obj.name : (typeof obj.modelName === 'string' ? obj.modelName : '');
  const hasModelSignal = !!(
    obj.iconId || obj.iconUrl || obj.icon_url || obj.icon || obj.maxInputTokens || obj.contextWindow ||
    obj.supportsToolCall || obj.supportsReasoning || obj.credits || obj.vendor || obj.reasoning || obj.maxAllowedSize
  );
  if (!id && hintKey && MODEL_ID_RE.test(hintKey) && (parentKey === 'models' || hasModelSignal) && (name || hasModelSignal)) {
    id = hintKey;
  }
  if (!id || !MODEL_ID_RE.test(id)) return false;
  if (parentKey === 'models') return true;
  return !!(name && hasModelSignal);
}

function collectModelsFromJson(root, sink, docMeta) {
  const stack = [{ v: root, parentKey: '', hintKey: '' }];
  let visited = 0;
  while (stack.length && visited < 60000) {
    const item = stack.pop();
    const v = item.v;
    if (!v || typeof v !== 'object') continue;
    visited++;
    if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) {
        if (v[i] && typeof v[i] === 'object') stack.push({ v: v[i], parentKey: item.parentKey, hintKey: '' });
      }
      continue;
    }
    if (looksLikeModelObject(v, item.parentKey, item.hintKey)) {
      const id = String(v.id || v.modelId || item.hintKey).trim();
      const name = (typeof v.name === 'string' && v.name.trim()) ? v.name.trim() : ((typeof v.modelName === 'string' && v.modelName.trim()) ? v.modelName.trim() : id);
      const f = extractIconFields(v);
      sink.push({ id, name, iconId: f.iconId, iconUrl: f.iconUrl, aliases: f.aliases, rank: docMeta.rank, mtimeMs: docMeta.mtimeMs });
    }
    for (const k of Object.keys(v)) {
      const child = v[k];
      if (child && typeof child === 'object') {
        // 跳过 agents 下挂的非 models 数组里的杂项由 looksLikeModelObject 把关，这里正常遍历。
        stack.push({ v: child, parentKey: k, hintKey: Array.isArray(child) ? '' : k });
      }
    }
  }
}

function computeHostConfigFiles(dataRoot, modelsFile) {
  const files = [];
  const pushGroup = (dir, filter, rank, limit) => {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { return; }
    const rows = [];
    for (const name of names) {
      if (!filter(name)) continue;
      const full = path.join(dir, name);
      const st = safeStat(full);
      if (st && st.isFile() && st.size >= 2 && st.size <= (rank === 2 ? LOCAL_INFO_MAX_BYTES : 40 * 1024 * 1024)) {
        rows.push({ full, mtimeMs: st.mtimeMs, size: st.size, rank, kind: rank === 2 ? 'info' : 'json' });
      }
    }
    rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const r of rows.slice(0, limit)) files.push(r);
  };
  pushGroup(path.join(dataRoot, 'product-snapshots'), (n) => /^acc-product-config-.*\.json$/i.test(n) || n.endsWith('.json'), 3, 3);
  pushGroup(path.join(dataRoot, 'local_storage'), (n) => n.endsWith('.info'), 2, 12);
  const mf = modelsFile || path.join(dataRoot, 'models.json');
  if (mf) {
    const st = safeStat(mf);
    if (st && st.isFile() && st.size <= 8 * 1024 * 1024) files.push({ full: mf, mtimeMs: st.mtimeMs, size: st.size, rank: 1, kind: 'json' });
  }
  files.sort((a, b) => (b.rank - a.rank) || (b.mtimeMs - a.mtimeMs));
  return files;
}

function collectHostModelsSignature(files) {
  return files.map((f) => f.full + ':' + f.size + ':' + Math.floor(f.mtimeMs)).join('|');
}

function collectHostModelsFromFiles(files) {
  const merged = new Map();
  const rawRows = [];
  for (const f of files) {
    try {
      const raw = fs.readFileSync(f.full, 'utf8');
      const parsed = f.kind === 'info' ? parseLocalStorageRaw(raw) : tryJsonParse(raw);
      if (parsed && typeof parsed === 'object') collectModelsFromJson(parsed, rawRows, { rank: f.rank, mtimeMs: f.mtimeMs });
    } catch (_) { /* 单个宿主缓存文件损坏不影响其它来源 */ }
  }
  rawRows.sort((a, b) => (b.rank - a.rank) || (b.mtimeMs - a.mtimeMs));
  for (const r of rawRows) {
    const key = r.id.toLowerCase();
    let cur = merged.get(key);
    if (!cur) {
      cur = { id: r.id, name: r.name || r.id, iconId: '', iconUrl: '', aliases: new Set(), lastSeenAt: r.mtimeMs };
      merged.set(key, cur);
    }
    if (!cur.name && r.name) cur.name = r.name;
    if (!cur.iconId && r.iconId) cur.iconId = r.iconId;
    if (!cur.iconUrl && r.iconUrl) cur.iconUrl = r.iconUrl;
    if (r.name && r.name !== r.id && cur.name === cur.id && r.rank >= 3) cur.name = r.name;
    for (const a of r.aliases || []) if (cur.aliases.size < 32) cur.aliases.add(a);
    if (r.mtimeMs > cur.lastSeenAt) cur.lastSeenAt = r.mtimeMs;
  }
  return Array.from(merged.values()).map((m) => ({
    id: m.id, name: m.name, iconId: m.iconId, iconUrl: m.iconUrl, aliases: Array.from(m.aliases), lastSeenAt: m.lastSeenAt,
  }));
}

// ============================================================================
// 7. 远程 iconUrl 转内联 SVG / data: 图片（后台执行，不进客户端接口响应前的同步阻塞）
// ============================================================================

function detectRasterMime(buf, contentType) {
  const ct = String(contentType || '').toLowerCase();
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6 && buf.subarray(0, 6).toString('ascii').startsWith('GIF8')) return 'image/gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (ct.includes('image/png')) return 'image/png';
  if (ct.includes('image/jpeg') || ct.includes('image/jpg')) return 'image/jpeg';
  if (ct.includes('image/gif')) return 'image/gif';
  if (ct.includes('image/webp')) return 'image/webp';
  return '';
}

function fetchRemoteIconOnce(url, options = {}, redirectsLeft = 3) {
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(url);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') { resolve(null); return; }
      if (u.hostname === '169.254.169.254' || u.hostname === 'metadata.google.internal') { resolve(null); return; }
    } catch (_) { resolve(null); return; }
    const mod = u.protocol === 'http:' ? http : https;
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 5000;
    const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : 512 * 1024;
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    let req;
    try {
      req = mod.get(u, { headers: { Accept: 'image/svg+xml,image/*,*/*;q=0.8', 'User-Agent': 'WorkDaddy-ModelIcons/1.0' }, timeout: timeoutMs }, (res) => {
        const code = res.statusCode || 0;
        if (code >= 300 && code < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) { finish(null); return; }
          let nextUrl = '';
          try { nextUrl = new URL(res.headers.location, u).toString(); } catch (_) { finish(null); return; }
          finish(fetchRemoteIconOnce(nextUrl, options, redirectsLeft - 1));
          return;
        }
        if (code < 200 || code >= 300) { res.resume(); finish(null); return; }
        const declared = Number(res.headers['content-length']) || 0;
        if (declared > maxBytes) { res.destroy(); finish(null); return; }
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          if (settled) return;
          size += chunk.length;
          if (size > maxBytes) { res.destroy(); finish(null); return; }
          chunks.push(chunk);
        });
        res.on('error', () => finish(null));
        res.on('end', () => {
          if (settled) return;
          const buf = Buffer.concat(chunks);
          const ct = String(res.headers['content-type'] || '');
          const headText = buf.subarray(0, Math.min(buf.length, 8192)).toString('utf8');
          if (ct.includes('svg') || /<svg[\s>]/i.test(headText)) {
            const fullText = buf.toString('utf8');
            const markup = rebuildSvg(fullText);
            finish(markup ? { type: 'svg', markup } : null);
            return;
          }
          const mime = detectRasterMime(buf, ct);
          if (mime && buf.length <= 300 * 1024) {
            finish({ type: 'img', src: 'data:' + mime + ';base64,' + buf.toString('base64') });
            return;
          }
          finish(null);
        });
      });
    } catch (_) { finish(null); return; }
    req.on('timeout', () => { try { req.destroy(); } catch (_) {} finish(null); });
    req.on('error', () => finish(null));
  });
}

// ============================================================================
// 8. 品牌 family 匹配（镜像宿主 getModelIconByName，并扩展常见别名）
// ============================================================================

const HOST_TIER_KEYS = ['fast', 'balanced', 'primary', 'deep'];
const BRAND_MATCH_ORDER = [
  'openai', 'deepseek', 'gemini', 'claude', 'kimi', 'grok', 'xai', 'hunyuan', 'hy',
  'auto-chat', 'auto', 'glm', 'minimax', 'qwen', 'stepfun', 'doubao', 'xiaomi-mimo', 'mimo', 'xiaomi', 'moonshot', 'anthropic',
];
const BRAND_TARGET_ALIAS = {
  gpt: 'openai', moonshot: 'kimi', anthropic: 'claude', mimo: 'xiaomi-mimo',
};

function familyIconForKey(families, key) {
  if (!families || !key) return null;
  const k = String(key).toLowerCase();
  if (families[k] && (families[k].type === 'svg' || families[k].type === 'img')) return families[k];
  if (TIER_ALIASES[k] && families[TIER_ALIASES[k]]) return families[TIER_ALIASES[k]];
  for (const [a, b] of Object.entries(TIER_ALIASES)) {
    if (b === k && families[a]) return families[a];
  }
  return null;
}

function resolveFamilyKey(label, families) {
  const s = String(label == null ? '' : label).trim().toLowerCase();
  if (!s || !families) return null;
  const candidates = [s];
  const colon = s.lastIndexOf(':');
  if (colon >= 0 && colon + 1 < s.length) candidates.push(s.slice(colon + 1));

  for (const c of candidates) {
    if (families[c] && (families[c].type === 'svg' || families[c].type === 'img')) return c;
    if (TIER_ALIASES[c] && familyIconForKey(families, TIER_ALIASES[c])) return TIER_ALIASES[c];
  }
  for (const c of candidates) {
    const norm = c.includes('gpt') ? 'openai' : c;
    if (/(^|[^a-z0-9])o[134](?:-|$)/.test(c) && families.openai) return 'openai';
    for (const token of BRAND_MATCH_ORDER) {
      if (!norm.includes(token)) continue;
      const target = BRAND_TARGET_ALIAS[token] || token;
      if (familyIconForKey(families, target)) return target;
      if (target === 'xiaomi-mimo' && familyIconForKey(families, 'xiaomi')) return 'xiaomi';
    }
  }
  if (families.default) return 'default';
  if (families.auto) return 'auto';
  return null;
}

// ============================================================================
// 9. 持久化图标目录服务
// ============================================================================

const STORE_FILE_NAME = 'model-icon-catalog.json';
const MAX_NON_USED_MODELS = 1500;
const MAX_TOTAL_MODELS = 5000;
const URL_FAIL_RETRY_MS = 10 * 60 * 1000;
const ICON_REGISTRY_LIMIT = 800;

function safeFileKey(str) {
  return String(str || '').trim().toLowerCase();
}

function createModelIconService(options = {}) {
  const dataDir = options.dataDir;
  if (!dataDir || typeof dataDir !== 'string') throw new Error('createModelIconService 需要 dataDir');
  const fsImpl = options.fs || fs;
  const dataRoot = String(options.dataRoot || '');
  const modelsFile = options.modelsFile || (dataRoot ? path.join(dataRoot, 'models.json') : '');
  const storePath = options.storePath || path.join(dataDir, STORE_FILE_NAME);
  const hostTtlMs = Number(options.hostTtlMs) >= 0 ? Number(options.hostTtlMs) : 30000;
  const fetchRemote = typeof options.fetchRemote === 'function'
    ? options.fetchRemote
    : (url) => fetchRemoteIconOnce(url, options.remoteOptions || {});

  const emptyStore = () => ({
    version: 1,
    updatedAt: 0,
    models: {},
    iconUrls: {},
    iconUrlFailedAt: {},
    families: {},
    familyRemoteUrls: {},
    bundleResourceKey: '',
    bundleSignature: '',
  });

  function sanitizeLoadedStore(raw) {
    const st = emptyStore();
    if (!raw || typeof raw !== 'object') return st;
    st.version = Number.isFinite(Number(raw.version)) && Number(raw.version) > 0 ? Number(raw.version) : 1;
    st.updatedAt = Number(raw.updatedAt) || 0;
    st.bundleResourceKey = typeof raw.bundleResourceKey === 'string' ? raw.bundleResourceKey : '';
    st.bundleSignature = typeof raw.bundleSignature === 'string' ? raw.bundleSignature : '';
    if (raw.models && typeof raw.models === 'object') {
      let count = 0;
      for (const [k, m] of Object.entries(raw.models)) {
        if (!m || typeof m !== 'object' || count >= MAX_TOTAL_MODELS) continue;
        const id = String(m.id || k).slice(0, 160);
        if (!id) continue;
        const icon = normalizeIconDescriptor(m.icon);
        const iconUrl = typeof m.iconUrl === 'string' && iconFromUrl(m.iconUrl) ? m.iconUrl.slice(0, 2000) : '';
        st.models[k.toLowerCase()] = {
          id,
          name: String(m.name || id).slice(0, 200),
          iconId: String(m.iconId || '').slice(0, 60),
          iconUrl,
          aliases: Array.isArray(m.aliases) ? m.aliases.filter((a) => typeof a === 'string' && MODEL_ID_RE.test(a)).slice(0, 32) : [],
          icon,
          used: !!m.used,
          lastSeenAt: Number(m.lastSeenAt) || 0,
          lastUsedAt: Number(m.lastUsedAt) || 0,
        };
        count++;
      }
    }
    for (const mapName of ['families', 'iconUrls']) {
      if (!raw[mapName] || typeof raw[mapName] !== 'object') continue;
      for (const [k, v] of Object.entries(raw[mapName])) {
        const icon = normalizeIconDescriptor(v);
        if (icon && k.length <= 2000) st[mapName][mapName === 'families' ? k.toLowerCase() : k] = icon;
      }
    }
    if (raw.familyRemoteUrls && typeof raw.familyRemoteUrls === 'object') {
      for (const [k, u] of Object.entries(raw.familyRemoteUrls)) {
        if (typeof u === 'string' && iconFromUrl(u) && !st.families[k.toLowerCase()]) st.familyRemoteUrls[k.toLowerCase()] = u;
      }
    }
    if (raw.iconUrlFailedAt && typeof raw.iconUrlFailedAt === 'object') {
      for (const [u, ts] of Object.entries(raw.iconUrlFailedAt)) if (Number(ts) > 0) st.iconUrlFailedAt[u] = Number(ts);
    }
    return st;
  }

  let store = emptyStore();
  try {
    if (fsImpl.existsSync(storePath)) {
      const raw = JSON.parse(fsImpl.readFileSync(storePath, 'utf8'));
      store = sanitizeLoadedStore(raw);
    }
  } catch (_) { store = emptyStore(); }

  let catalogVersion = Math.max(Date.now(), Number(store.version) || 0);
  store.version = catalogVersion;
  let dirty = false;
  let saveTimer = null;
  let closed = false;
  let lastHostSyncAt = 0;
  let lastHostSignature = '';
  let hostFilesSnapshot = [];
  let bundleResourceSnapshot = null;
  let bundleResourceResolvedAt = 0;
  let extractingPromise = null;
  let hostSyncRunning = false;
  let cachedPayload = null;
  const remoteQueue = [];
  const remoteQueued = new Set();
  let remoteWorkers = 0;
  let remoteDrainPromise = null;
  let remoteResolveWaiters = [];

  function bumpVersion() {
    catalogVersion = Math.max(Date.now(), catalogVersion + 1);
    store.version = catalogVersion;
    store.updatedAt = catalogVersion;
    cachedPayload = null;
  }

  function writeStoreSync() {
    dirty = false;
    const tmp = storePath + '.tmp-' + process.pid;
    try {
      fsImpl.mkdirSync(path.dirname(storePath), { recursive: true });
      // 落盘只写必要字段（version 用持久化计数，重载时会与 Date.now 取大）。
      fsImpl.writeFileSync(tmp, JSON.stringify(store), 'utf8');
      fsImpl.renameSync(tmp, storePath);
      return true;
    } catch (_) {
      try { if (fsImpl.existsSync(tmp)) fsImpl.unlinkSync(tmp); } catch (__) {}
      return false;
    }
  }

  function scheduleSave() {
    dirty = true;
    if (saveTimer || closed) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      if (dirty && !closed) writeStoreSync();
    }, 250);
    if (saveTimer && typeof saveTimer.unref === 'function') saveTimer.unref();
  }

  function flushSync() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (dirty) return writeStoreSync();
    return true;
  }

  function touchRemoteQueue(url) {
    if (!url || store.iconUrls[url] || remoteQueued.has(url)) return;
    const failAt = Number(store.iconUrlFailedAt[url]) || 0;
    if (failAt && Date.now() - failAt < URL_FAIL_RETRY_MS) return;
    if (remoteQueue.length >= 800) return;
    remoteQueue.push(url);
    remoteQueued.add(url);
  }

  function notifyRemoteIdleIfDone() {
    if (remoteWorkers === 0 && remoteQueue.length === 0) {
      const waiters = remoteResolveWaiters;
      remoteResolveWaiters = [];
      remoteDrainPromise = null;
      for (const w of waiters) w();
    }
  }

  function pumpRemoteQueue() {
    if (closed) return;
    while (remoteWorkers < 4 && remoteQueue.length) {
      const url = remoteQueue.shift();
      remoteWorkers++;
      Promise.resolve()
        .then(() => fetchRemote(url))
        .then((icon) => {
          const clean = normalizeIconDescriptor(icon);
          if (clean) {
            store.iconUrls[url] = clean;
            delete store.iconUrlFailedAt[url];
            let familiesChanged = false;
            for (const [fk, fu] of Object.entries(store.familyRemoteUrls)) {
              if (fu === url && !store.families[fk]) {
                store.families[fk] = clean;
                familiesChanged = true;
              }
            }
            bumpVersion();
            scheduleSave();
            return familiesChanged;
          }
          store.iconUrlFailedAt[url] = Date.now();
          return false;
        })
        .catch(() => { store.iconUrlFailedAt[url] = Date.now(); })
        .finally(() => {
          remoteWorkers--;
          remoteQueued.delete(url);
          pumpRemoteQueue();
          notifyRemoteIdleIfDone();
        });
    }
    if (remoteWorkers === 0 && remoteQueue.length === 0) notifyRemoteIdleIfDone();
  }

  function whenRemoteIdle() {
    if (remoteWorkers === 0 && remoteQueue.length === 0) return Promise.resolve();
    if (!remoteDrainPromise) remoteDrainPromise = new Promise((resolve) => remoteResolveWaiters.push(resolve));
    return remoteDrainPromise;
  }

  function applyInlineIconUrlOnEntry(entry) {
    if (entry.iconUrl && /^data:image\//i.test(entry.iconUrl)) {
      const inline = iconFromUrl(entry.iconUrl);
      if (inline && (inline.type === 'svg' || inline.type === 'img')) entry.icon = inline;
    }
  }

  function pruneModels() {
    const keys = Object.keys(store.models);
    if (keys.length <= MAX_NON_USED_MODELS) return;
    const unused = keys
      .map((k) => ({ k, m: store.models[k] }))
      .filter((x) => !x.m.used)
      .sort((a, b) => (b.m.lastSeenAt || 0) - (a.m.lastSeenAt || 0));
    const keepUnused = Math.min(MAX_NON_USED_MODELS, Math.max(0, MAX_TOTAL_MODELS - keys.filter((k) => store.models[k].used).length));
    let changed = false;
    for (let i = keepUnused; i < unused.length; i++) {
      delete store.models[unused[i].k];
      changed = true;
    }
    if (changed) bumpVersion();
  }

  function syncHostConfig(force) {
    if (!dataRoot) return false;
    if (hostSyncRunning) return false;
    const nowMs = Date.now();
    if (!force && lastHostSyncAt && nowMs - lastHostSyncAt < hostTtlMs) return false;
    lastHostSyncAt = nowMs;
    hostSyncRunning = true;
    try {
      const files = computeHostConfigFiles(dataRoot, modelsFile);
      hostFilesSnapshot = files;
      const sig = collectHostModelsSignature(files);
      if (!force && sig === lastHostSignature) return false;
      lastHostSignature = sig;
      const models = collectHostModelsFromFiles(files);
      let changed = false;
      for (const m of models) {
        const key = safeFileKey(m.id);
        if (!key) continue;
        const prev = store.models[key];
        if (!prev) {
          const entry = {
            id: m.id, name: m.name || m.id, iconId: m.iconId || '', iconUrl: m.iconUrl || '',
            aliases: (m.aliases || []).slice(0, 32), icon: null, used: false,
            lastSeenAt: m.lastSeenAt || Date.now(), lastUsedAt: 0,
          };
          applyInlineIconUrlOnEntry(entry);
          store.models[key] = entry;
          changed = true;
          if (entry.iconUrl && !entry.icon) touchRemoteQueue(entry.iconUrl);
        } else {
          let rowChanged = false;
          if (m.name && (prev.name !== m.name)) { prev.name = m.name; rowChanged = true; }
          if (m.iconId && prev.iconId !== m.iconId) { prev.iconId = m.iconId; rowChanged = true; }
          if (m.iconUrl && prev.iconUrl !== m.iconUrl) {
            prev.iconUrl = m.iconUrl;
            prev.icon = null;
            applyInlineIconUrlOnEntry(prev);
            rowChanged = true;
          } else if (!prev.icon && prev.iconUrl && /^data:image\//i.test(prev.iconUrl)) {
            applyInlineIconUrlOnEntry(prev);
            rowChanged = true;
          }
          const aliasSet = new Set(prev.aliases || []);
          for (const a of m.aliases || []) {
            if (aliasSet.size >= 32) break;
            if (!aliasSet.has(a)) { aliasSet.add(a); rowChanged = true; }
          }
          prev.aliases = Array.from(aliasSet);
          prev.lastSeenAt = Math.max(prev.lastSeenAt || 0, m.lastSeenAt || 0);
          if (rowChanged) {
            changed = true;
            if (prev.iconUrl && !prev.icon) touchRemoteQueue(prev.iconUrl);
          }
        }
      }
      // 补充所有存量未缓存 iconUrl 的后台抓取（包括本次新合并进来的）
      for (const entry of Object.values(store.models)) {
        if (entry.iconUrl && !entry.icon && !store.iconUrls[entry.iconUrl]) touchRemoteQueue(entry.iconUrl);
      }
      for (const url of Object.values(store.familyRemoteUrls)) touchRemoteQueue(url);
      if (changed) {
        pruneModels();
        bumpVersion();
        scheduleSave();
      }
      return changed;
    } finally {
      hostSyncRunning = false;
    }
  }

  function resolveBundleResource(forceResolve) {
    const now = Date.now();
    if (!forceResolve && bundleResourceSnapshot && now - bundleResourceResolvedAt < 60000) return bundleResourceSnapshot;
    const list = discoverHostResources(options);
    bundleResourceSnapshot = list;
    bundleResourceResolvedAt = now;
    return list;
  }

  function applyExtractedFamilies(extracted) {
    const fam = extracted && extracted.families || {};
    let changed = false;
    for (const [k, v] of Object.entries(fam)) {
      const key = k.toLowerCase();
      const clean = normalizeIconDescriptor(v);
      if (clean) {
        if (JSON.stringify(store.families[key] || null) !== JSON.stringify(clean)) { store.families[key] = clean; changed = true; }
        if (store.familyRemoteUrls[key]) { delete store.familyRemoteUrls[key]; changed = true; }
      }
    }
    for (const [k, url] of Object.entries(extracted && extracted.remoteUrls || {})) {
      const key = k.toLowerCase();
      if (!store.families[key]) {
        if (store.iconUrls[url]) { store.families[key] = store.iconUrls[url]; changed = true; }
        else if (store.familyRemoteUrls[key] !== url) { store.familyRemoteUrls[key] = url; touchRemoteQueue(url); changed = true; }
      }
    }
    // default 与混元短 key 兜底：宿主部分品牌表只有 hunyuan/auto/default-model。
    if (!store.families.hy && store.families.hunyuan) { store.families.hy = store.families.hunyuan; changed = true; }
    if (!store.families.hy3 && store.families.hy) { store.families.hy3 = store.families.hy; changed = true; }
    if (!store.families.default && store.families.auto) { store.families.default = store.families.auto; changed = true; }
    for (const [a, b] of Object.entries(TIER_ALIASES)) {
      if (!store.families[a] && store.families[b]) { store.families[a] = store.families[b]; changed = true; }
      if (!store.families[b] && store.families[a]) { store.families[b] = store.families[a]; changed = true; }
    }
    return changed;
  }

  function ensureBundleExtraction(forceResolve) {
    const resources = resolveBundleResource(!!forceResolve);
    // 优先选「签名与已缓存一致」的资源（宿主升级后旧 versions 目录还在时避免反复提取旧版或新版打架）；
    // 否则选第一个可提取的资源。
    let chosen = null;
    for (const r of resources.slice(0, 6)) {
      if (r.key === store.bundleResourceKey && r.signature === store.bundleSignature && Object.keys(store.families).length) {
        chosen = null;
        break; // 已是最新且已提取过，无需重跑
      }
      if (!chosen) chosen = r;
    }
    if (!chosen) return Promise.resolve(false);
    if (extractingPromise) return extractingPromise;
    const target = chosen;
    extractingPromise = new Promise((resolve) => {
      setImmediate(() => {
        let result = { families: {}, remoteUrls: {}, signature: target.signature };
        try {
          result = target.kind === 'asar'
            ? extractFamiliesFromAsar(target.path, target.signature)
            : extractFamiliesFromDir(target.path);
        } catch (_) {
          result = { families: {}, remoteUrls: {}, signature: target.signature };
        }
        let changed = false;
        const gotIcons = Object.keys(result.families || {}).length > 0;
        if (gotIcons) {
          changed = applyExtractedFamilies(result) || changed;
          if (store.bundleResourceKey !== target.key || store.bundleSignature !== result.signature) {
            store.bundleResourceKey = target.key;
            store.bundleSignature = result.signature || target.signature;
            changed = true;
          }
        }
        // 即使本次没提到（例如无权限读取），若 families 已有历史持久化图标也保留不删。
        if (changed) {
          bumpVersion();
          scheduleSave();
        }
        resolve(changed);
      });
    }).finally(() => {
      extractingPromise = null;
    });
    return extractingPromise;
  }

  function resolveModelEntry(entry, families) {
    if (entry.icon && (entry.icon.type === 'svg' || entry.icon.type === 'img')) return entry.icon;
    if (entry.iconUrl) {
      const cached = store.iconUrls[entry.iconUrl];
      if (cached) return cached;
      if (/^data:image\//i.test(entry.iconUrl)) {
        const inline = iconFromUrl(entry.iconUrl);
        if (inline && (inline.type === 'svg' || inline.type === 'img')) return inline;
      }
    }
    if (entry.iconId) {
      const famById = familyIconForKey(families, entry.iconId.toLowerCase()) ||
        familyIconForKey(families, (resolveFamilyKey(entry.iconId, families) || ''));
      if (famById) return famById;
    }
    const famKey = resolveFamilyKey(entry.id, families) || resolveFamilyKey(entry.name, families);
    return famKey ? familyIconForKey(families, famKey) : null;
  }

  function buildPayload() {
    const families = {};
    for (const [k, v] of Object.entries(store.families)) {
      const clean = normalizeIconDescriptor(v);
      if (clean) families[k] = clean;
    }
    // 用模型自带的显式图标（iconId / iconUrl）补全 bundle 品牌表里没列出的 family（如 stepfun、qwen）：
    // 只补空缺 key，绝不覆盖宿主 bundle 提取到的品牌图标；也绝不把 default 兜底图标学成某品牌图标。
    const learnBrandKeys = ['qwen', 'stepfun', 'doubao', 'xiaomi', 'grok', 'openai', 'deepseek', 'kimi', 'minimax', 'glm', 'claude', 'gemini'];
    const allEntries = Object.values(store.models).slice(0, MAX_TOTAL_MODELS);
    for (const entry of allEntries) {
      const explicitIcon = entry.icon || (entry.iconUrl && store.iconUrls[entry.iconUrl]) || null;
      if (!explicitIcon) continue;
      const fillKey = (k) => {
        const key = String(k || '').toLowerCase();
        if (key && key.length <= 32 && /^[a-z0-9][a-z0-9-]*$/.test(key) && !families[key]) families[key] = explicitIcon;
      };
      if (entry.iconId) fillKey(entry.iconId);
      const idLow = String(entry.id || '').toLowerCase();
      for (const bk of learnBrandKeys) {
        if (idLow.includes(bk)) { fillKey(bk); break; }
      }
    }
    if (!families.hy && families.hunyuan) families.hy = families.hunyuan;
    if (!families.hy3 && families.hy) families.hy3 = families.hy;
    if (!families.default && families.auto) families.default = families.auto;
    const icons = {};
    const iconRefByJson = new Map();
    const internIcon = (icon) => {
      if (!icon) return '';
      const key = JSON.stringify(icon);
      let ref = iconRefByJson.get(key);
      if (ref) return ref;
      ref = 'i' + (Object.keys(icons).length + 1);
      iconRefByJson.set(key, ref);
      icons[ref] = icon;
      return ref;
    };
    const modelsOut = {};
    const addAlias = (aliasKey, famKey, ref) => {
      const ak = safeFileKey(aliasKey);
      if (!ak || ak.length > 200) return;
      if (!modelsOut[ak]) modelsOut[ak] = { i: ref || '', k: famKey || '' };
      else {
        if (!modelsOut[ak].i && ref) modelsOut[ak].i = ref;
        if (!modelsOut[ak].k && famKey) modelsOut[ak].k = famKey;
      }
    };
    // 先输出具体模型自己的 icon（优先级高），后输出别名（不覆盖已有模型 key）。
    const entries = allEntries.sort((a, b) => Number(b.used) - Number(a.used) || (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
    for (const entry of entries.slice(0, MAX_TOTAL_MODELS)) {
      const icon = resolveModelEntry(entry, families);
      const ref = icon ? internIcon(icon) : '';
      const famKey = resolveFamilyKey(entry.iconId || '', families) || resolveFamilyKey(entry.id, families) || resolveFamilyKey(entry.name, families) || '';
      const key = safeFileKey(entry.id);
      modelsOut[key] = { i: ref || '', k: famKey };
      // 名称与别名只作为补充索引（不覆盖别的模型自己的主 id）
      if (entry.name && safeFileKey(entry.name) !== key) addAlias(entry.name, famKey, ref);
      for (const a of entry.aliases || []) addAlias(a, famKey, ref);
      const colon = key.lastIndexOf(':');
      if (colon >= 0 && colon + 1 < key.length) addAlias(key.slice(colon + 1), famKey, ref);
    }
    cachedPayload = {
      ok: true,
      version: catalogVersion,
      updatedAt: store.updatedAt || catalogVersion,
      extracting: !!extractingPromise,
      models: modelsOut,
      icons,
      families,
    };
    return cachedPayload;
  }

  function getCatalog(opts = {}) {
    syncHostConfig(!!opts.force);
    ensureBundleExtraction(false);
    const since = Number(opts.sinceVersion);
    if (!opts.force && Number.isFinite(since) && since === catalogVersion) {
      return { ok: true, unchanged: true, version: catalogVersion, extracting: !!extractingPromise };
    }
    return buildPayload();
  }

  function mergeClientPayload(body) {
    body = body && typeof body === 'object' ? body : {};
    const rawUsed = Array.isArray(body.usedModels) ? body.usedModels.slice(0, 2000) : [];
    if (!rawUsed.length) return { ok: true, version: catalogVersion, changed: false };
    const now = Date.now();
    // 索引 id / name / alias 方便把看板上的模型标签与已存模型关联。
    const byLookup = new Map();
    for (const [k, m] of Object.entries(store.models)) {
      byLookup.set(k, m);
      if (m.name) {
        const nk = m.name.toLowerCase();
        if (!byLookup.has(nk)) byLookup.set(nk, m);
      }
      for (const a of m.aliases || []) {
        const ak = String(a).toLowerCase();
        if (!byLookup.has(ak)) byLookup.set(ak, m);
      }
    }
    let changed = false;
    let usedTotal = Object.values(store.models).reduce((n, m) => n + (m.used ? 1 : 0), 0);
    for (const raw of rawUsed) {
      if (typeof raw !== 'string') continue;
      const label = raw.trim();
      if (!label || label.length > 200) continue;
      const low = label.toLowerCase();
      let target = byLookup.get(low);
      if (!target) {
        const colon = low.lastIndexOf(':');
        if (colon >= 0 && colon + 1 < low.length) target = byLookup.get(low.slice(colon + 1));
      }
      if (target) {
        if (!target.used || target.lastUsedAt < now - 86400000) {
          if (!target.used) changed = true;
          target.used = true;
          target.lastUsedAt = now;
        }
      } else {
        if (usedTotal >= MAX_TOTAL_MODELS) continue;
        const stub = {
          id: label, name: label, iconId: '', iconUrl: '', aliases: [], icon: null,
          used: true, lastSeenAt: now, lastUsedAt: now,
        };
        store.models[low] = stub;
        byLookup.set(low, stub);
        usedTotal++;
        changed = true;
      }
    }
    if (changed) {
      bumpVersion();
      scheduleSave();
    }
    return { ok: true, version: catalogVersion, changed };
  }

  // 启动即后台准备：本地配置快读（毫秒级），bundle 提取放到 setImmediate 异步完成。
  try { syncHostConfig(true); } catch (_) {}
  if (!options.deferInitialExtract) {
    setImmediate(() => { if (!closed) ensureBundleExtraction(false); });
  }

  return {
    getCatalog,
    mergeClientPayload,
    async refresh(opts = {}) {
      syncHostConfig(true);
      await ensureBundleExtraction(true);
      if (opts.waitRemote) {
        pumpRemoteQueue();
        await whenRemoteIdle();
      } else {
        pumpRemoteQueue();
      }
      if (opts.sinceVersion != null) return getCatalog({ sinceVersion: opts.sinceVersion });
      return buildPayload();
    },
    flushSync,
    storePath,
    close() {
      closed = true;
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
      if (dirty) writeStoreSync();
      remoteQueue.length = 0;
    },
  };
}

module.exports = {
  canStartRegex,
  scanJs,
  scanEnd,
  buildDepthFlags,
  findEnclosingModule,
  rebuildSvg,
  iconFromUrl,
  normalizeIconDescriptor,
  createSourceEvaluator,
  extractFamiliesFromSource,
  extractFamiliesFromAsar,
  extractFamiliesFromDir,
  discoverHostResources,
  collectHostModelsFromFiles,
  computeHostConfigFiles,
  parseLocalStorageRaw,
  resolveFamilyKey,
  fetchRemoteIconOnce,
  createModelIconService,
  STORE_FILE_NAME,
};
