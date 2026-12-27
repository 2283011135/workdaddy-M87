'use strict';

// 灵感暂存的真实存储读写、双态迁移、发送后自动删除与新版 composer store 填入链路。
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const scriptsDir = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(scriptsDir, name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const daemonSource = read('daemon.js');
const injectSource = read('inject.js');
function slice(source, from, to, label) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  assert.ok(start > 0 && end > start, `${label} 边界不存在`);
  return source.slice(start, end);
}
function makeStore(temp) {
  const src = slice(daemonSource, 'function inspirationIndexPath() {', '/* ================= 主题系统', 'inspiration store');
  const sandbox = {
    DATA_DIR: temp, fs, path, MAX_INSPIRATIONS_PER_CONV: 5, log: () => {},
    safeKey: (s) => String(s || 'unknown').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80),
  };
  vm.createContext(sandbox);
  vm.runInContext(src + '\nthis.API = { readInspirations, writeInspirations, normalizeInspirationContent, inspirationSummary, validateInspirationKey, listInspirationRecords, deleteInspirationsForConversations, migrateInspirationRecords, readInspirationRecord, persistInspirationRecord, displayInspirationContent };', sandbox);
  return sandbox.API;
}
function withTemp(t, prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fn(dir);
}
function makeRecord(api, key, conv, text, createdAt) {
  const content = api.normalizeInspirationContent({ text, items: [] });
  return { key, conversationId: conv, createdAt, updatedAt: createdAt, original: content, enhanced: null, display: 'original', enhancedAt: null, summary: api.inspirationSummary(content) };
}

test('灵感存储：按会话隔离、增强与撤回双态、跨进程持久化、拒绝非法 key', (t) => {
  withTemp(t, 'wbs-inspiration-', (dir) => {
    const api = makeStore(dir);
    api.writeInspirations([
      makeRecord(api, 'i__A__1', 'S1', 'a1', '2026-12-16T00:00:00.000Z'),
      makeRecord(api, 'i__A__2', 'S1', 'a2', '2026-12-17T00:00:00.000Z'),
      makeRecord(api, 'i__B__1', 'S2', 'b1', '2026-12-17T00:00:00.000Z'),
    ]);
    assert.equal(api.listInspirationRecords('S1').map((r) => String(r.key)).join(','), 'i__A__2,i__A__1');
    assert.equal(api.listInspirationRecords('S2').map((r) => String(r.key)).join(','), 'i__B__1');
    const rec = api.readInspirationRecord('i__A__1');
    rec.enhanced = api.normalizeInspirationContent({ text: 'a1-enhanced', items: [] }); rec.display = 'enhanced';
    api.persistInspirationRecord(rec);
    const enhanced = api.readInspirationRecord('i__A__1');
    assert.equal(enhanced.original.text, 'a1'); assert.equal(api.displayInspirationContent(enhanced).text, 'a1-enhanced');
    enhanced.display = 'original'; api.persistInspirationRecord(enhanced);
    assert.equal(api.displayInspirationContent(api.readInspirationRecord('i__A__1')).text, 'a1'); assert.ok(enhanced.enhanced);
    assert.equal(makeStore(dir).readInspirationRecord('i__A__1').enhanced.text, 'a1-enhanced');
    assert.throws(() => api.validateInspirationKey('../evil'), /非法灵感 key/);
  });
});
test('灵感迁移与清理：重签 key 保留双态，目标满额余下留桶，按会话幂等清理', (t) => {
  withTemp(t, 'wbs-inspiration-move-', (dir) => {
    const api = makeStore(dir);
    const draft = 'wbs-new-session';
    api.writeInspirations([
      makeRecord(api, 'i__wbs-new-session__1_a', draft, '草稿一', '2026-12-20T00:00:00.000Z'),
      makeRecord(api, 'i__wbs-new-session__2_b', draft, '草稿二', '2026-12-20T00:01:00.000Z'),
      makeRecord(api, 'i__other__1_c', 'other', '别的会话', '2026-12-20T00:02:00.000Z'),
    ]);
    const enhanced = api.readInspirationRecord('i__wbs-new-session__2_b');
    enhanced.enhanced = api.normalizeInspirationContent({ text: '草稿二-增强', items: [] });
    enhanced.display = 'enhanced'; enhanced.enhancedAt = '2026-12-20T00:03:00.000Z';
    api.persistInspirationRecord(enhanced);
    assert.deepEqual(JSON.parse(JSON.stringify(api.migrateInspirationRecords(draft, 'sess-new'))), { moved: 2, remaining: 0 });
    const target = api.listInspirationRecords('sess-new');
    assert.ok(target.every((r) => /^i__sess-new__/.test(r.key)));
    assert.equal(api.listInspirationRecords(draft).length, 0); assert.equal(api.listInspirationRecords('other').length, 1);
    const kept = target.find((r) => r.original.text === '草稿二');
    assert.equal(kept.display, 'enhanced'); assert.equal(kept.enhanced.text, '草稿二-增强');
    assert.equal(kept.enhancedAt, '2026-12-20T00:03:00.000Z');
    api.writeInspirations([
      makeRecord(api, 'i__wbs-new-session__3_a', draft, '待迁一', '2026-12-20T00:04:00.000Z'),
      makeRecord(api, 'i__wbs-new-session__4_b', draft, '待迁二', '2026-12-20T00:05:00.000Z'),
      ...Array.from({ length: 4 }, (_, i) => makeRecord(api, 'i__sess-new__e' + i, 'sess-new', '已有' + i, '2026-12-20T00:06:00.000Z')),
    ]);
    assert.deepEqual(JSON.parse(JSON.stringify(api.migrateInspirationRecords(draft, 'sess-new'))), { moved: 1, remaining: 1 });
    assert.equal(api.listInspirationRecords('sess-new').length, 5); assert.equal(api.listInspirationRecords(draft).length, 1);
    api.writeInspirations([
      makeRecord(api, 'i__X__1', 'conv-A', 'x1', '2026-12-20T00:00:00.000Z'),
      makeRecord(api, 'i__X__2', 'conv-A', 'x2', '2026-12-20T00:00:00.000Z'),
      makeRecord(api, 'i__Y__1', 'conv-B', 'y1', '2026-12-20T00:00:00.000Z'),
    ]);
    assert.equal(api.deleteInspirationsForConversations(['conv-A']), 2);
    assert.equal(api.readInspirations().map((r) => r.key).join(','), 'i__Y__1');
    assert.equal(api.deleteInspirationsForConversations(['conv-A']), 0); assert.equal(api.deleteInspirationsForConversations([]), 0);
    assert.equal(api.deleteInspirationsForConversations(['conv-B', 'conv-A']), 1);
  });
});
test('daemon 灵感路由：容量与空内容校验、双态保存、仅填入发送、迁移复用存储层', () => {
  const add = slice(daemonSource, "p === '/api/inspiration-add'", '// 编辑：POST /api/inspiration-update', 'inspiration-add');
  assert.match(add, /existing\.length >= MAX_INSPIRATIONS_PER_CONV/); assert.match(add, /json\(res, 409/);
  assert.match(add, /if \(!content\.text\.trim\(\) && !content\.items\.length\) return json\(res, 400/);
  assert.doesNotMatch(add, /safeKey\(uid\)|body\.uid|current\(\)\.uid/);
  const update = slice(daemonSource, "p === '/api/inspiration-update'", '// 删除：POST /api/inspiration-delete', 'update');
  assert.match(update, /if \(rec\.display === 'enhanced' && rec\.enhanced\) rec\.enhanced = content;\s*else rec\.original = content;/);
  assert.doesNotMatch(update, /rec\.conversationId\s*=|rec\.createdAt\s*=|rec\.uid\s*=/);
  const revert = slice(daemonSource, "p === '/api/inspiration-revert'", "if (req.method === 'GET' && p === '/api/open-dir')", 'revert');
  assert.match(revert, /rec\.display = 'original'/); assert.doesNotMatch(revert, /rec\.enhanced = null/);
  const migrate = slice(daemonSource, "p === '/api/inspiration-migrate'", '// 编辑：POST /api/inspiration-update', 'migrate');
  assert.match(migrate, /migrateInspirationRecords\(from, to\)/); assert.match(migrate, /缺少会话 id/);
});
test('前端灵感接线：新会话草稿桶迁移、发送后自动删除、浮层仅列表与图标态', () => {
  assert.match(injectSource, /var INSP_NEW_SESSION_CONV = 'wbs-new-session';/);
  const inspId = slice(injectSource, 'function inspCurrentSessionId() {', 'function inspRecordByKey(key) {', 'inspCurrentSessionId');
  assert.match(inspId, /if \(inspIsNewSessionSurface\(\)\)[\s\S]*?return INSP_NEW_SESSION_CONV;[\s\S]*?return currentStashSessionId\(\);/);
  const migrator = slice(injectSource, 'function maybeMigrateInspDraft() {', 'function inspCurrentSessionId() {', 'maybeMigrateInspDraft');
  assert.match(migrator, /api\('\/api\/inspiration-migrate'/); assert.match(migrator, /known\.indexOf\(real\) >= 0/);
  assert.match(injectSource, /document\.addEventListener\('click', onInspSendClickCapture, true\)/);
  assert.match(injectSource, /document\.addEventListener\('keydown', onInspSendKeydownCapture, true\)/);
  assert.match(injectSource, /function deleteInspirationAfterSend\(key, conv\)/);
  const pen = slice(injectSource, 'function noteInspSendAttempt() {', 'function onInspSendClickCapture(event) {', 'noteInspSendAttempt');
  assert.match(pen, /if \(!now\.text && !now\.items\) \{[\s\S]*?deleteInspirationAfterSend\(key, conv\)/);
  assert.match(injectSource, /id="wbs-insp-pop-list"/);
  const rows = slice(injectSource, 'function inspRowsHtml(records) {', 'function renderInspRecords(data) {', 'inspRowsHtml');
  assert.doesNotMatch(rows, /data-insp-(toggle|edit|enhance|revert|send|done)="/); assert.match(rows, /data-insp-direct-send=/);
  const click = slice(injectSource, 'function onInspCardClick(event) {', 'function buildSessionsPane() {', 'onInspCardClick');
  assert.match(click, /var delBtn = target\.closest\('\[data-insp-del\]'\);/); assert.match(click, /if \(inspUi\.delArmedKey !== key\)/);
  assert.match(injectSource, /stashBtn\.setAttribute\('aria-label', '灵感暂存'\)/); assert.doesNotMatch(injectSource, /stashBtn\.title\s*=/);
});
