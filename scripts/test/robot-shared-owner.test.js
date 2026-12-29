'use strict';

// 多个产品同时运行时只有一个悬浮机器人：归哪个产品显示由启动器按宿主前台与上次使用判定，
// 机器人外观由启动器在四个产品间共用 面板不再按产品各存一份。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SCRIPTS = path.join(__dirname, '..');
const injectSource = fs.readFileSync(path.join(SCRIPTS, 'inject.js'), 'utf8').replace(/\r\n/g, '\n');
const goWindow = fs.readFileSync(path.join(SCRIPTS, 'windows-native', 'window.go'), 'utf8').replace(/\r\n/g, '\n');

function block(source, start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `找不到源码片段 ${start}`);
  return source.slice(from, to);
}

function loadFabAppearance(sharedResult) {
  const source = block(injectSource, 'function createFabAppearance(options) {', '\nfunction ', );
  const pushed = [];
  const attrs = {};
  const option = {
    fab: { setAttribute: (k, v) => { attrs[k] = v; } },
    storage: {
      getItem: () => 'white',
      setItem: () => {},
    },
    key: 'wbs-fab-style-test',
    defaultStyle: 'white',
    allowedStyles: ['white', 'black'],
    sharedStyle: () => Promise.resolve(sharedResult),
  };
  const factory = new Function('WDD_STANDALONE', 'window', 'document', source + '\nreturn createFabAppearance;');
  const create = factory(true, { wddSetRobotStyle: (value) => { pushed.push(value); } }, { documentElement: null });
  return { appearance: create(option), pushed, attrs };
}

test('独立应用的面板以启动器的共用外观为准 读回之前不把默认值回写给启动器', async () => {
  const { appearance, pushed } = loadFabAppearance('black');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(appearance.get(), 'black', '面板外观跟随启动器的共用外观');
  assert.deepEqual(pushed, ['black'], '只在读回共用外观后同步一次 不先用默认白色覆盖');
});

test('启动器读不回共用外观时面板保持默认外观并恢复回写', async () => {
  const { appearance, pushed } = loadFabAppearance(undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(appearance.get(), 'white');
  assert.deepEqual(pushed, ['white'], '读不到共用外观时默认外观可以回写');
});

test('注入宿主的形态不读共用外观 仍按本地存档', () => {
  const source = block(injectSource, 'var fabAppearance = createFabAppearance({', 'var panel = root.querySelector');
  assert.ok(source.includes("sharedStyle: WDD_STANDALONE ? function () {") && source.includes("window.wddWindowAction('state')"), '只有独立应用向启动器读取共用外观');
});

test('机器人不归当前产品显示时始终隐藏 归属按宿主前台与上次使用判定', () => {
  const shouldShow = block(goWindow, 'func standaloneRobotShouldShow() bool {', '\n}\n');
  assert.ok(shouldShow.includes('standaloneRobotOwned && ('), '显示前提是机器人归当前产品');
  const owner = block(goWindow, 'func robotOwnerProfile(', '// loadRobotSharedState');
  assert.ok(owner.includes('robotOwnerHostForeground(candidate, foregroundPID, foregroundPath)') && owner.includes('robotOwnerBefore(candidate, best, lastActive)'), '宿主在前台的产品优先 其次上次使用 再次最早启动');
  const refresh = block(goWindow, 'func standaloneRefreshRobotOwner() {', '// standaloneRobotShouldShow');
  assert.ok(refresh.includes('standaloneRobotOwned = robotOwnerProfile(') && refresh.includes('shared.Active = standaloneWindowProfile'), '每次刷新重新判定归属并把前台宿主记为上次使用的产品');
  const run = block(goWindow, 'func runStandaloneAppWindow(', 'done := make(chan struct{})');
  assert.ok(run.includes('registerRobotOwner(robotOwnerCandidate{') && run.includes('defer unregisterRobotOwner('), '启动时登记 退出时删除登记');
  const style = block(goWindow, 'func standaloneSetRobotStyle(', '// standaloneRobotState');
  assert.ok(style.includes('shared.Style = style') && style.includes('robotSharedStyle(style)'), '外观写入四个产品共用的状态');
});
