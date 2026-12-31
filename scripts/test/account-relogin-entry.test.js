'use strict';
// 失效账号单账号重新登录入口：沿用宿主登录页签发带设备绑定的新链，文案与卡片能力一致。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, '..', 'inject.js'), 'utf8');
const cardSource = injectSource.slice(
  injectSource.indexOf('var reloginButton ='),
  injectSource.indexOf('var ops = (isCur')
);
assert.ok(cardSource.includes('wbs-acc-relogin') && cardSource.includes('wbs-acc-copy'), '失效账号卡片应同时提供重新登录与复制入口');
assert.match(cardSource, /data-uid="' \+ escAttr\(a\.uid\)/, '重新登录入口绑定目标账号 uid');
assert.match(injectSource, /isCur\s*\?\s*\(deadAccount \? reloginButton/, '当前账号失效时也保留重新登录入口');
assert.match(injectSource, /list\.querySelectorAll\('\.wbs-acc-relogin'\)\.forEach/, '重新登录按钮必须绑定点击事件');
assert.match(injectSource, /openLoginChoice\(\{ uid: btn\.getAttribute\('data-uid'\)/, '点击时传入目标账号');
assert.equal(injectSource.includes('可随时在账号卡片上点切换切回'), false, '登录弹窗不得引导失效账号点卡片切换');
assert.match(injectSource, /startSeamlessLogin\(mask, standaloneLoginBody, reloginOptions\)/, '重新登录入口必须透传目标账号');
assert.match(injectSource, /expectedUid && uid !== expectedUid/, '登录他号时必须提示目标账号未恢复');
for (const key of [
  '重新登录该账号',
  '原账号仍保留在列表中 失效账号需重新登录恢复',
  '请在客户端登录 {name} 恢复该账号 原账号仍保留在列表中',
  '{name} 未恢复 请重新登录该账号',
  '身份已失效 可重新登录该账号恢复',
  '客户端已重启到登录页 请在客户端完成登录 新账号会自动加入账号列表并成为当前账号 原账号仍保留 失效账号需重新登录恢复',
]) {
  const entry = new RegExp("'" + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + "':\\s*'([^']+)'").exec(injectSource);
  assert.ok(entry && !/[\u4e00-\u9fff]/.test(entry[1]), `缺少英文译文：${key}`);
}

test('从失效账号卡片进入登录弹窗时显示针对该账号的恢复提示', () => {
  const start = injectSource.indexOf('function openLoginChoice(options) {');
  const end = injectSource.indexOf('function startSeamlessLogin(', start);
  assert.ok(start > 0 && end > start, '找不到登录弹窗函数');
  const created = [];
  const makeElement = (tag) => ({
    tagName: tag, className: '', id: '', innerHTML: '', children: [],
    appendChild(node) { this.children.push(node); return node; },
    addEventListener() {},
    querySelector() { return makeElement('button'); },
  });
  const panel = makeElement('div');
  const sandbox = {
    WDD_STANDALONE: true,
    CAPS: { clientName: 'WorkBuddy' },
    esc: (value) => String(value || ''),
    document: { createElement: (tag) => { const el = makeElement(tag); created.push(el); return el; } },
    panel,
    root: panel,
    closeLoginModal: () => {},
    startSeamlessLogin: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end) + '\nthis.openLoginChoice = openLoginChoice;', sandbox);
  sandbox.openLoginChoice({ uid: 'u1', name: '小明' });
  const modal = created.find((el) => el.id === 'wbs-login-modal');
  assert.ok(modal, '应创建登录弹窗');
  assert.match(modal.innerHTML, /重新登录该账号/);
  assert.match(modal.innerHTML, /请在客户端登录 小明 恢复该账号/);
  assert.equal(modal.innerHTML.includes('可随时在账号卡片上点切换切回'), false);
  sandbox.openLoginChoice({});
  const defaultModal = created.filter((el) => el.id === 'wbs-login-modal').pop();
  assert.match(defaultModal.innerHTML, /原账号仍保留在列表中 失效账号需重新登录恢复/);
});
