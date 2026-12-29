#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:\.\d+)?$/;
const TITLE_PREFIX = '# v';
const ADAPTED_SECTION = '适配版本';
const REQUIRED_SECTIONS = ['更新', '修复'];
const OPTIONAL_SECTIONS = ['安全警告'];
// 从 v5.2.0.24 起，发布说明必须在「更新」之前用「适配版本」二级板块写明适配的对应版本
// （官方客户端版本）。更早的已发布说明保持原格式，不要求补写；若写了同样放在最前。
const ADAPTED_SECTION_MIN_VERSION = '5.2.0.24';

function compareVersions(a, b) {
  const left = String(a).split('.').map((part) => Number(part) || 0);
  const right = String(b).split('.').map((part) => Number(part) || 0);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const x = left[i] || 0;
    const y = right[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function requiresAdaptedSection(version) {
  return compareVersions(version, ADAPTED_SECTION_MIN_VERSION) >= 0;
}

// 发布说明只接受一种格式：一级标题为版本号，其下依次为「适配版本」（v5.2.0.24 起必填）
// 「更新」「修复」二级板块，可在最后附加「安全警告」二级板块。返回 { ok, errors }，
// 供流水线与单测共用。
function validateReleaseNotes(text, version) {
  const errors = [];
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);

  const expectedTitle = `${TITLE_PREFIX}${version}`;
  const firstContent = lines.find((line) => line.trim() !== '');
  if (firstContent !== expectedTitle) {
    errors.push(`标题必须为「${expectedTitle}」`);
  }

  const headings = [];
  for (let index = 0; index < lines.length; index++) {
    const match = /^(#{1,6})\s+(.*)$/.exec(lines[index]);
    if (match) headings.push({ level: match[1].length, text: match[2].trim(), line: index });
  }
  if (headings.length) {
    const topLevel = headings.filter((h) => h.level === 1);
    if (topLevel.length !== 1 || topLevel[0].text !== `v${version}`) {
      errors.push(`只允许一个一级标题「v${version}」`);
    }
    const secondLevel = headings.filter((h) => h.level === 2);
    const names = secondLevel.map((h) => h.text);
    const adaptedRequired = requiresAdaptedSection(version);
    const hasAdapted = names[0] === ADAPTED_SECTION;
    const base = adaptedRequired || hasAdapted ? [ADAPTED_SECTION, ...REQUIRED_SECTIONS] : [...REQUIRED_SECTIONS];
    const expected = [...base, ...OPTIONAL_SECTIONS];
    const requiredOk = names.length >= base.length && base.every((name, index) => names[index] === name);
    const rest = names.slice(base.length);
    const optionalOk = rest.every((name, index) => name === OPTIONAL_SECTIONS[index]);
    if (!requiredOk || !optionalOk || names.length > expected.length) {
      const prefix = adaptedRequired || hasAdapted ? `「${ADAPTED_SECTION}」` : '';
      errors.push(`板块必须依次为${prefix}「${REQUIRED_SECTIONS.join('」「')}」，可在最后附加「${OPTIONAL_SECTIONS.join('」「')}」，且不能有其他二级板块`);
    }
    if (headings.some((h) => h.level > 2)) {
      errors.push('不允许出现三级及更深的标题');
    }
    if (hasAdapted) {
      const adaptedHeading = secondLevel[0];
      const nextHeading = headings.find((h) => h.line > adaptedHeading.line);
      const body = lines
        .slice(adaptedHeading.line + 1, nextHeading ? nextHeading.line : lines.length)
        .map((line) => line.trim())
        .filter(Boolean)
        .join('\n');
      if (!body) {
        errors.push(`「${ADAPTED_SECTION}」板块不能为空，需写明适配的对应版本`);
      } else if (!/\d+\.\d+/.test(body)) {
        errors.push(`「${ADAPTED_SECTION}」板块需写明具体的对应版本号`);
      }
    }
  } else {
    errors.push('缺少板块标题');
  }

  return { ok: errors.length === 0, errors };
}

// 版本说明文件约定为 docs/releases/v<版本>.md；存在且非空时优先作为 Release 正文，
// 缺失或空白时返回空字符串，由流水线回退到 GitHub 自动生成的说明。
function resolveReleaseNotes(options = {}) {
  const root = path.resolve(options.root || path.join(__dirname, '..'));
  const version = String(options.version == null ? '' : options.version).trim();
  if (!VERSION_PATTERN.test(version)) throw new Error(`版本号无效: ${version || '(缺失)'}`);
  const relative = `docs/releases/v${version}.md`;
  const file = path.join(root, 'docs', 'releases', `v${version}.md`);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (_) {
    return '';
  }
  if (!stat.isFile() || stat.size === 0) return '';
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  if (!text.trim()) return '';
  const validation = validateReleaseNotes(text, version);
  if (!validation.ok) {
    throw new Error(`${relative} 格式不合规：${validation.errors.join('；')}`);
  }
  return relative;
}

function main(argv = process.argv.slice(2)) {
  let version = '';
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--version' && value !== undefined) {
      version = value;
      i++;
    } else {
      console.error(`未知或缺失参数: ${flag}`);
      return 2;
    }
  }
  if (!version) {
    console.error('缺少 --version');
    return 2;
  }
  try {
    const notes = resolveReleaseNotes({ version });
    if (notes) console.log(notes);
    return 0;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  resolveReleaseNotes,
  validateReleaseNotes,
  main,
  VERSION_PATTERN,
  TITLE_PREFIX,
  ADAPTED_SECTION,
  ADAPTED_SECTION_MIN_VERSION,
  REQUIRED_SECTIONS,
  OPTIONAL_SECTIONS,
};
