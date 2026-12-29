'use strict';
// token 用量按当时归属拆分，未归属单独计数，跨账号副本不重复计入总量。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { scanTokenStatsCached } = require('../token-stats.js');

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 12, 12, 0, 0);

function usageLine(sessionId, timestamp, input, output, requestId) {
  return JSON.stringify({
    type: 'message', id: 'msg-' + sessionId + '-' + timestamp, sessionId, timestamp,
    message: { role: 'assistant', usage: { input_tokens: input, output_tokens: output } },
    ...(requestId ? { providerData: { conversationRequestId: requestId } } : {}),
  });
}

function scan(t, files, options) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-token-owner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, lines] of files) {
    const file = path.join(root, 'projects', 'demo', name + '.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines.join('\n') + '\n');
  }
  return scanTokenStatsCached(root, { days: 7, now: NOW, accountOptions: [{ uid: 'account-a' }, { uid: 'account-b' }], ...options });
}

const totalOf = (row) => Number(row.total) || 0;
const byAccount = (stats) => Object.fromEntries(stats.accounts.map((row) => [row.account, totalOf(row)]));
const single = { accountOptions: [{ uid: 'account-a' }] };

test('切号前后的用量分别归原账号与新账号', (t) => {
  const switchAt = NOW - 2 * HOUR;
  const stats = scan(t, [['session-shared', [
    usageLine('session-shared', switchAt - HOUR, 100, 10),
    usageLine('session-shared', switchAt + HOUR, 200, 20),
  ]]], {
    sessionAccounts: { 'session-shared': 'account-b' },
    ownerPeriods: new Map([['session-shared', [
      { uid: 'account-a', fromAt: 0, toAt: switchAt },
      { uid: 'account-b', fromAt: switchAt, toAt: null },
    ]]]),
  });
  assert.deepEqual(byAccount(stats), { 'account-a': 110, 'account-b': 220 });
  assert.equal(stats.unattributed.total, 0);
  assert.equal(stats.totals.total, 330);
});
test('有归属记录但时间不在覆盖范围内记未归属，不退回当前账号', (t) => {
  const switchAt = NOW - 2 * HOUR;
  const stats = scan(t, [['session-migrated', [
    usageLine('session-migrated', switchAt - HOUR, 400, 40),
    usageLine('session-migrated', switchAt + HOUR, 40, 4),
  ]]], {
    sessionAccounts: { 'session-migrated': 'account-b' },
    ownerPeriods: new Map([['session-migrated', [{ uid: 'account-b', fromAt: switchAt, toAt: null }]]]),
  });
  assert.equal(byAccount(stats)['account-b'], 44);
  assert.equal(byAccount(stats)['account-a'], 0);
  assert.equal(stats.unattributed.total, 440);
});
test('归属时间段缺失时退回当前归属，不把历史漏成 0', (t) => {
  const stats = scan(t, [['session-native', [usageLine('session-native', NOW - HOUR, 50, 5)]]], {
    ...single, sessionAccounts: { 'session-native': 'account-a' },
  });
  assert.equal(byAccount(stats)['account-a'], 55);
  assert.equal(stats.unattributed.total, 0);
});
test('跨账号副本无法确认归属时计入未归属，总量只算一次', (t) => {
  const line = usageLine('', NOW - HOUR, 500, 50);
  const stats = scan(t, [[path.join('account-a', 'shared'), [line]], [path.join('account-b', 'shared'), [line]]], {
    sessionAccounts: {}, lineageOwners: new Map([['shared', ['account-a', 'account-b']]]),
  });
  assert.equal(stats.unattributed.total, 550);
  assert.equal(stats.unattributed.calls, 1);
  assert.equal(stats.totals.total, 550);
  assert.equal(stats.accounts.filter((row) => totalOf(row) > 0).length, 0);
});
test('已删除会话只靠 lineage 唯一账号归属', (t) => {
  const stats = scan(t, [['deleted-session', [usageLine('deleted-session', NOW - HOUR, 300, 30)]]], {
    sessionAccounts: {}, lineageOwners: new Map([['deleted-session', ['account-b']]]),
  });
  assert.equal(byAccount(stats)['account-b'], 330);
  assert.equal(stats.unattributed.total, 0);
});
test('完全没有归属证据的用量记为未归属', (t) => {
  const stats = scan(t, [['orphan', [usageLine('', NOW - HOUR, 70, 7)]]], {
    ...single, sessionAccounts: { 'account-a': 'account-a' },
  });
  assert.equal(stats.unattributed.total, 77);
  assert.equal(stats.totals.total, 77);
  assert.equal(byAccount(stats)['account-a'], 0);
});
test('请求级归属：账单账号优先于被改写的会话归属', (t) => {
  const stats = scan(t, [['session-billed', [
    usageLine('session-billed', NOW - 3 * HOUR, 100, 10, 'req-a'),
    usageLine('session-billed', NOW - 2 * HOUR, 200, 20, 'req-b'),
  ]]], {
    sessionAccounts: { 'session-billed': 'account-b' },
    ownerPeriods: new Map([['session-billed', [{ uid: 'account-b', fromAt: NOW - 2 * HOUR, toAt: null }]]]),
    requestOwners: new Map([['req-a', 'account-a'], ['req-b', 'account-b']]),
  });
  assert.equal(byAccount(stats)['account-a'], 110);
  assert.equal(byAccount(stats)['account-b'], 220);
  assert.equal(stats.unattributed.total, 0);
});
test('请求级归属：同一请求副本只算一次且归账单账号', (t) => {
  const line = usageLine('', NOW - HOUR, 500, 50, 'req-shared');
  const stats = scan(t, [[path.join('account-a', 'shared'), [line]], [path.join('account-b', 'shared'), [line]]], {
    sessionAccounts: {}, lineageOwners: new Map([['shared', ['account-a', 'account-b']]]),
    requestOwners: new Map([['req-shared', 'account-a']]),
  });
  assert.equal(stats.totals.total, 550);
  assert.equal(byAccount(stats)['account-a'], 550);
  assert.equal(stats.unattributed.total, 0);
});
test('请求级归属：账单查不到时退回原有归属链', (t) => {
  const stats = scan(t, [['session-fallback', [usageLine('session-fallback', NOW - HOUR, 80, 8, 'req-unknown')]]], {
    ...single, sessionAccounts: { 'session-fallback': 'account-a' }, requestOwners: new Map([['req-other', 'account-b']]),
  });
  assert.equal(byAccount(stats)['account-a'], 88);
  assert.equal(stats.unattributed.total, 0);
});
test('会话与小时维度：跨文件去重后总额守恒、携带工作目录与请求映射、支持账号模型过滤', (t) => {
  const tsA = NOW - 3 * HOUR, tsB = NOW - 2 * HOUR;
  const lineAt = (sid, ts, input, output, rid) => {
    const obj = JSON.parse(usageLine(sid, ts, input, output, rid));
    obj.cwd = 'D:/demo/' + sid;
    return JSON.stringify(obj);
  };
  const files = [
    ['sess-1', [lineAt('sess-1', tsA, 1000, 100, 'req-1'), lineAt('sess-1', tsB, 2000, 200, 'req-2')]],
    ['sess-2', [lineAt('sess-2', tsA, 500, 50, 'req-3')]],
  ];
  const all = scan(t, files, { includeDimensions: true, sessionAccounts: { 'sess-1': 'account-a', 'sess-2': 'account-b' } });
  const sumDim = (rows) => rows.reduce((s, r) => s + r.total, 0);
  assert.equal(sumDim(all.sessionBreakdown), all.totals.total, '会话维度相加严格等于 tokenTotal');
  assert.equal(sumDim(all.hourlyBreakdown), all.totals.total, '小时维度相加严格等于 tokenTotal');
  assert.equal(all.requestSessions['req-1'], 'sess-1');
  assert.equal(all.requestSessions['req-3'], 'sess-2');
  assert.equal(all.sessionCwds['sess-1'], 'D:/demo/sess-1', '从 jsonl 记录采集 cwd 供工作区回退');
  const onlyA = scan(t, files, { includeDimensions: true, account: 'account-a', sessionAccounts: { 'sess-1': 'account-a', 'sess-2': 'account-b' } });
  assert.equal(sumDim(onlyA.sessionBreakdown), onlyA.totals.total, '账号过滤下会话维度与过滤后总量一致');
  assert.equal(onlyA.sessionBreakdown.every((r) => r.sessionId === 'sess-1'), true);
});
