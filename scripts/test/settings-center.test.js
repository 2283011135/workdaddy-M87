'use strict';
// 设置中心守卫：结构、文案、平台显隐、与关于页的边界以及首次统计确认框指向。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const settingsSource = injectSource.slice(
  injectSource.indexOf('function settingsCenterMarkup()'),
  injectSource.indexOf('function setupCreditSummary()', injectSource.indexOf('function settingsCenterMarkup()'))
);
const { PROFILES } = require('../profiles.js');

function renderSettings(caps, platform) {
  const sandbox = {
    CAPS: caps,
    WBS_PLATFORM: platform,
    WBS_BRAND: caps.appName || 'WorkDaddy',
    esc: String,
    wbsSubBackButton: () => '<button data-order-close></button>',
  };
  vm.createContext(sandbox);
  vm.runInContext(settingsSource + '\nsettingsCenterMarkup();', sandbox);
  return sandbox.settingsCenterMarkup();
}
function capsOf(productId) {
  const profile = PROFILES[productId];
  return { ...profile.capabilities, appName: profile.appName };
}

test('设置中心左分类右内容、三组分类齐全，旧同步个性化与保存取消按钮均已移除', () => {
  assert.ok(settingsSource.length > 2000, '找不到设置中心标记函数');
  const html = renderSettings(capsOf('workbuddy-cn'), 'win32');
  for (const name of ['overlay', 'account', 'system']) {
    assert.ok(html.includes('data-settings-nav="' + name + '"'), '缺少分类 ' + name);
    assert.ok(html.includes('data-settings-panel="' + name + '"'), '缺少内容区 ' + name);
  }
  for (const title of ['悬浮信息', '续期与窗口', '系统与性能']) {
    assert.ok(html.includes('class="wbs-settings-pane-title">' + title + '</h2>'), '缺少标题 ' + title);
  }
  assert.ok(!html.includes('wbs-settings-pane-sub'), '设置分类标题下不再显示副标题小字');
  assert.ok(!html.includes('鼠标悬浮在账号卡片上时额外显示的内容'), '悬浮信息说明行已去除');
  assert.ok(!settingsSource.includes('登录态续期节奏与关闭窗口后的行为'));
  assert.ok(!html.includes('同步个性化'));
  assert.ok(!html.includes('data-persona'));
  assert.ok(!html.includes('data-order-save') && !html.includes('data-order-cancel'));
  assert.ok(html.includes('data-token-refresh-settings'));
  for (const days of [3, 7, 14]) assert.ok(html.includes('name="wbs-token-refresh-days" value="' + days + '"'));
  assert.ok(html.includes('>自动续期提前量<span class="wbs-settings-sub">登录凭据到期前提前续期</span>'));
  assert.ok(html.includes('>关闭窗口时<span class="wbs-settings-sub">点击关闭按钮时的行为</span>'));
  assert.ok(!html.includes('仅独立应用生效'));
  assert.ok(html.includes('data-close-action-settings hidden'), '关闭窗口行为默认隐藏，仅独立应用显示');
});

test('设置中心排版：图标分类、短标题加说明、统一分段控件、空状态不占位且英文完整翻译', () => {
  const html = renderSettings(capsOf('workbuddy-cn'), 'win32');
  assert.equal((html.match(/class="wbs-settings-nav-icon"/g) || []).length, 3, '三个分类均使用矢量图标');
  assert.ok(!html.includes('wbs-settings-nav-dot'), '不再使用圆点占位符');
  for (const pair of [
    ['账号备注', '账号名称处展开备注详情', '鼠标悬浮显示账号备注'],
    ['成长计划', '成长圆环处展开任务进度', '鼠标悬浮显示成长计划'],
    ['积分明细', '积分条分段处展开到期信息', '鼠标悬浮显示积分明细'],
    ['自动续期', '有效期处展开续期状态', '鼠标悬浮显示自动续期'],
    ['模型限制', '限流徽标处展开限流详情', '鼠标悬浮显示模型限流'],
  ]) {
    assert.ok(html.includes('<span class="wbs-settings-label">' + pair[0] + '<span class="wbs-settings-sub">' + pair[1] + '</span></span>'), '短标题与说明排版: ' + pair[0]);
    assert.ok(html.includes('aria-label="' + pair[2] + '"'), '保留完整无障碍名称: ' + pair[2]);
  }
  assert.ok(html.includes('class="wbs-theme-seg wbs-lang-seg"'), '语言分段与设置分段共用主题分段容器');
  assert.ok(!html.includes('仅用于后续功能优化优先级与开发优先级</span><span class="wbs-settings-status"'), '匿名统计不再叠加重复用途行');
  assert.ok(injectSource.includes('.wbs-settings-status:empty{display:none}'), '空状态行隐藏不占垂直空间');
  assert.ok(injectSource.includes('.wbs-settings-item .wbs-lang-seg .wbs-sess-seg-btn'), '语言分段按钮与设置分段按钮统一外观');

  const i18nStart = injectSource.indexOf('var WBS_I18N_EN = {');
  const i18nEnd = injectSource.indexOf('function wbsIsBuiltinAutomation(', i18nStart);
  const box = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array };
  vm.createContext(box);
  vm.runInContext(injectSource.slice(i18nStart, i18nEnd), box);
  for (const text of [
    '悬浮信息', '续期与窗口', '系统与性能', '设置分类',
    '账号备注', '账号名称处展开备注详情', '成长计划', '成长圆环处展开任务进度',
    '积分明细', '积分条分段处展开到期信息', '自动续期', '有效期处展开续期状态',
    '模型限制', '限流徽标处展开限流详情', '点击关闭按钮时的行为',
    '关闭硬件加速并使用软件渲染 重启客户端后生效', '窗口隐藏或屏幕熄灭时仍保持页面活跃 可能增加耗电',
  ]) {
    const en = box.wbsTranslateString(text, 'en');
    assert.ok(en && !/[一-龥]/.test(en) && en !== text, '缺少英文译文: ' + text);
  }
});

test('后台保持活跃仅 Windows 渲染，软件渲染仅 Windows 的 WorkDaddy AI 渲染', () => {
  const products = ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl'];
  for (const productId of products) {
    const caps = capsOf(productId);
    const win = renderSettings(caps, 'win32');
    assert.ok(win.includes('id="wbs-background-throttling"'), productId + ' Windows 应显示后台保持活跃');
    assert.ok(win.includes('id="wbs-usage-analytics"'), productId + ' 应显示匿名使用统计');
    assert.ok(win.includes('class="wbs-theme-seg wbs-lang-seg"'), productId + ' 应显示语言');
    for (const platform of ['darwin', 'linux']) {
      assert.ok(!renderSettings(caps, platform).includes('id="wbs-background-throttling"'), productId + ' 非 Windows 不显示后台保持活跃');
    }
    const hasRendering = win.includes('id="wbs-software-rendering"');
    assert.equal(hasRendering, productId === 'workbuddy-ai', productId + ' 软件渲染仅 WorkDaddy AI 显示');
    assert.ok(!renderSettings(caps, 'darwin').includes('id="wbs-software-rendering"'));
  }
});

test('语言、匿名统计、软件渲染与后台保持活跃已从关于页迁出，仅在设置中心绑定', () => {
  const aboutStart = injectSource.indexOf('function buildAboutPane()');
  const aboutEnd = injectSource.indexOf('function wireStorageUsage()', aboutStart);
  const about = injectSource.slice(aboutStart, aboutEnd);
  assert.ok(about.includes('id="wbs-update-check-card"'), '关于页保留版本更新');
  for (const moved of ['wbs-usage-analytics', 'wbs-software-rendering', 'wbs-background-throttling', 'wbs-lang-seg']) {
    assert.ok(!about.includes(moved), '关于页不应再渲染 ' + moved);
  }
  assert.ok(!about.includes('wireClientLaunchSettings()') && !about.includes('wireUsageAnalyticsSetting()'), '关于页不再初始化迁走的设置');
  const modalStart = injectSource.indexOf('function openAccountOrderModal()');
  const modalEnd = injectSource.indexOf('function settingsCenterMarkup()', modalStart);
  const modal = injectSource.slice(modalStart, modalEnd);
  assert.ok(modal.includes('setupSettingsLanguage(mask);'));
  assert.ok(modal.includes('wireUsageAnalyticsSetting(mask);'));
  assert.ok(modal.includes('wireClientLaunchSettings(mask);'));
  assert.ok(injectSource.includes('function wireUsageAnalyticsSetting(scope) {'));
  assert.ok(injectSource.includes('function wireClientLaunchSettings(scope) {'));
  assert.ok(injectSource.includes("getElementById('wbs-account-order-mask')"), '切换语言时同步设置中心内语言分段');
});

test('首次统计确认框文案指向设置，不再指向关于页', () => {
  const start = injectSource.indexOf('function showTelemetryNoticeOnce()');
  const end = injectSource.indexOf('function wireUsageAnalyticsSetting(', start);
  const body = injectSource.slice(start, end);
  assert.ok(body.includes('可在设置中随时关闭'));
  assert.ok(body.includes('可在设置中随时开启'));
  assert.ok(!body.includes('关于页'));
});

test('注入 UI 默认禁止选中复制，会话列表、账号列表与输入控件放开且不污染宿主', () => {
  assert.ok(injectSource.includes('user-select:none;-webkit-user-select:none}'));
  assert.ok(injectSource.includes('.wbs-sess-list,.wbs-sess-list *,.wbs-acct-list,.wbs-acct-list *{user-select:text;-webkit-user-select:text}'));
  assert.ok(injectSource.includes(':is(input,textarea,[contenteditable="true"],[contenteditable=""]){user-select:text;-webkit-user-select:text}'));
  const scopeLine = injectSource.split('\n').find((line) => line.includes('user-select:none;-webkit-user-select:none}') && line.includes('.wbs-root'));
  assert.ok(scopeLine, '缺少注入 UI 禁止复制规则');
  for (const cls of ['.wbs-modal-mask', '.wbs-panel-modal-mask', '.wbs-status-popover', '.wbs-account-note-popover']) {
    assert.ok(scopeLine.includes(cls), '禁止复制作用域缺少 ' + cls);
  }
  assert.ok(!/body\s*\{[^}]*user-select\s*:\s*none/.test(injectSource), '不得对宿主 body 全局禁用文本选择');
});
