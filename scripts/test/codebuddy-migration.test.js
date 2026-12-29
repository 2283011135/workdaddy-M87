'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const { writeSessionBusChanges, reconcileSessionMigrations } = require('../codebuddy-native');
const { createCodeBuddyFiles } = require('../codebuddy-files');
const { createMigration, withMigration } = require('../codebuddy-migration');
const { createCodeBuddySessionStore } = require('../codebuddy-session-store');
function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codedaddy-migration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = createCodeBuddyFiles({ root, sync: {}, journalPath: path.join(root, 'state', 'migration.json'), ...options });
  const hash = crypto.createHash('md5').update(path.normalize(path.join(root, 'workspace'))).digest('hex'), oldBase = path.join(root, 'old', 'CodeBuddyIDE', 'old'), workspace = path.join(oldBase, 'history', hash);
  for (const id of ['one', 'two']) {
    files.register({ id, user_id: 'old', cwd: path.join(root, 'workspace') });
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, 'index.json'), JSON.stringify({ conversations: [{ id, name: id }], current: id }));
    for (const dir of [path.join(workspace, id), path.join(oldBase, 'plan-task', id), path.join(oldBase, 'check-point', id), path.join(oldBase, 'file-tree', id)]) {
      fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'body.json'), JSON.stringify({ id, owner: 'old' }));
    }
  }
  const change = (id) => ({ id, before: { userId: 'old', cwd: path.join(root, 'workspace') }, after: { userId: 'new', cwd: path.join(root, 'workspace') } });
  const dirFor = (user, id) => path.join(root, user, 'CodeBuddyIDE', user, 'history', hash, id), indexFor = (user) => path.join(root, user, 'CodeBuddyIDE', user, 'history', hash, 'index.json');
  return { root, files, change, dirFor, indexFor };
}
function catalogFor(rows, options = {}) {
  const state = new Map(rows.map((row) => [row.id, { ...row }])); let calls = 0;
  const run = async (_sql, params) => {
    if (options.failAt === ++calls) throw new Error('disk failure');
    const row = state.get(params[2]);
    if (!row || row.deleted_at != null) return { changes: 0 };
    row.user_id = params[0]; return { changes: 1 };
  };
  const catalog = {
    db: { all: async () => [...state.values()].map((row) => ({ ...row })) }, getVersion: async () => 1,
    withImmediateTransaction: async (fn) => {
      const copy = new Map([...state].map(([id, row]) => [id, { ...row }]));
      try {
        const result = await fn({ run });
        if (options.partialCommit) for (const [id, row] of copy) if (state.get(id).user_id !== row.user_id) state.set(id, row);
        return result;
      } catch (error) { if (!options.partialCommit) { state.clear(); for (const [id, row] of copy) state.set(id, row); } throw error; }
    },
  };
  return { state, service: { catalog: async () => catalog, broadcastCatalogInvalidation() {}, _runtimeOverlay: null } };
}
test('catalog 写入结果按重新读取分类，部分提交不回滚已提交项', async () => {
  const change = (id) => ({ id, before: { userId: 'old' }, after: { userId: 'new' } }), row = (id) => ({ id, user_id: 'old', deleted_at: null });
  const failed = catalogFor([row('one')], { failAt: 1 }), failResult = await writeSessionBusChanges.call(failed.service, [change('one')]);
  assert.deepEqual([failResult.migrationError, failResult.outcomes], [true, [{ id: 'one', status: 'not_committed' }]]);
  const ok = catalogFor([row('one')]), okResult = await writeSessionBusChanges.call(ok.service, [change('one')]);
  assert.deepEqual(okResult.outcomes, [{ id: 'one', status: 'committed' }]);
  assert.equal(ok.state.get('one').user_id, 'new'); assert.deepEqual(await reconcileSessionMigrations.call(ok.service, [{ id: 'one', fromUserId: 'old', userId: 'new' }]), [{ id: 'one', status: 'committed' }]);
  const partial = catalogFor([row('one'), row('two')], { partialCommit: true, failAt: 2 }), partialResult = await writeSessionBusChanges.call(partial.service, [change('one'), change('two')]);
  assert.deepEqual(partialResult.outcomes, [{ id: 'one', status: 'committed' }, { id: 'two', status: 'not_committed' }]);
  assert.deepEqual([partial.state.get('one').user_id, partial.state.get('two').user_id], ['new', 'old']);
});
test('文件阶段批量失败在 catalog 写入前完整回滚', async (t) => {
  const { files, change, dirFor } = fixture(t); fs.mkdirSync(dirFor('new', 'two'), { recursive: true });
  await assert.rejects(files.commit([change('one'), change('two')], async () => { throw new Error('must not write'); }));
  for (const id of ['one', 'two']) assert.equal(fs.existsSync(dirFor('old', id)), true, id);
  assert.equal(fs.existsSync(files.journalPath), false);
});

function conflictFixture(t) {
  const fx = fixture(t);
  const {dirFor, indexFor} = fx;
  const target = dirFor('new', 'one');
  const oldIndex = JSON.parse(fs.readFileSync(indexFor('old'),'utf8'));
  oldIndex.conversations.unshift({id:'one', name:'updated source', type:'craft', pinned:true});
  oldIndex.current = 'one';
  fs.writeFileSync(indexFor('old'), JSON.stringify(oldIndex));
  fs.mkdirSync(target, {recursive:true});
  fs.writeFileSync(path.join(target, 'body.json'), 'target history');
  const index = JSON.stringify({conversations:[{id:'one', name:'original target', localFlag:true}], current:'one'});
  fs.writeFileSync(indexFor('new'), index);
  const checkpoint = user => dirFor(user,'one').replace(path.sep+'history'+path.sep, path.sep+'check-point'+path.sep);
  for (const user of ['old','new']) {
    fs.mkdirSync(checkpoint(user), {recursive:true});
    fs.writeFileSync(path.join(checkpoint(user),'checkpoint'), user);
  }
  const read = file => fs.readFileSync(file,'utf8');
  const verifyOriginals = (committedIds = []) => {
    const source = JSON.parse(read(indexFor('old')));
    assert.equal(source.current, 'one');
    assert.deepEqual(source.conversations, oldIndex.conversations.filter(item => !committedIds.includes(item.id)));
    const restored = JSON.parse(read(indexFor('new')));
    assert.deepEqual(restored.conversations.map(c=>c.id), ['one', ...committedIds]);
    assert.deepEqual(restored.conversations[0], JSON.parse(index).conversations[0]);
    assert.equal(restored.current, 'one');
    assert.equal(read(path.join(target,'body.json')), 'target history');
    assert.equal(JSON.parse(read(path.join(dirFor('old','one'),'body.json'))).owner, 'old');
    for (const user of ['old','new']) assert.equal(read(path.join(checkpoint(user),'checkpoint')), user);
  };
  return {...fx, target, checkpoint, read, verifyOriginals};
}

test('共享池同名历史和检查点分别保留，迁回后原始归档不变', async t => {
  const {files, root, change, target, checkpoint, read, dirFor} = conflictFixture(t);
  let archive;
  const options = {preserveConflicts:true, onArchive:dir => { archive=path.join(root,dir); }};
  const changes = [change('one'),change('two')];
  await files.commit(changes, async()=>({moved:2}), options);
  assert.equal(path.dirname(archive),path.join(root,'.codedaddy-pool-conflicts'));
  const {entries} = JSON.parse(read(path.join(archive,'manifest.json')));
  const saved = file => {
    const relative = path.relative(root,path.dirname(file)).split(path.sep).join('/');
    const entry = entries.find(item=>item.target===relative);
    assert.ok(entry && entry.slot.length<relative.length);
    return path.join(archive,entry.slot,path.basename(file));
  };
  assert.equal(JSON.parse(read(path.join(target,'body.json'))).owner,'old');
  assert.equal(read(path.join(checkpoint('new'),'checkpoint')),'old');
  assert.equal(read(saved(path.join(checkpoint('new'),'checkpoint'))),'new');
  assert.equal(read(saved(path.join(target,'body.json'))),'target history');
  const entry = JSON.parse(read(path.join(path.dirname(target),'index.json'))).conversations.find(c=>c.id==='one');
  assert.deepEqual([entry.name,entry.pinned,entry.localFlag],['updated source',true,true]);
  await files.commit(changes.map(({id,before,after})=>({id,before:after,after:before})),async()=>({moved:2}), options);
  assert.equal(read(saved(path.join(target,'body.json'))),'target history');
  assert.ok(fs.existsSync(dirFor('old','one')));
  assert.ok(!fs.existsSync(files.journalPath));
});

test('Windows 日志和索引短暂占用：只重试文件操作，每个会话合并记录目录计划', {skip:process.platform!=='win32'}, async t => {
  const {files,change,dirFor,indexFor} = conflictFixture(t);
  const originalRename = fs.renameSync, originalUnlink = fs.unlinkSync;
  let journals = 0, writes = 0, locks = 0, removes = 0, indexes = 0;
  const before = [], temps = new Set();
  t.mock.method(fs,'renameSync',(from,to)=>{
    if (to === files.journalPath) {
      if (journals === 1 && locks < 3) {
        temps.add(from);
        before.push(fs.readFileSync(to,'utf8'));
        throw Object.assign(Error('locked'),{code:['EPERM','EACCES','EBUSY'][locks++]});
      }
      journals++;
    }
    if (to === indexFor('old') && indexes++ === 0) throw Object.assign(Error('locked'),{code:'EPERM'});
    return originalRename(from,to);
  });
  t.mock.method(fs,'unlinkSync',file=>{
    if (file===files.journalPath && removes++ === 0) throw Object.assign(Error('locked'),{code:'EPERM'});
    return originalUnlink(file);
  });
  await files.commit([change('one')],async()=>{
    writes++;
    const record=JSON.parse(fs.readFileSync(files.journalPath,'utf8')).records[0];
    assert.equal(record.moves.length,2);
    return {changed:1};
  },{preserveConflicts:true});
  assert.deepEqual([writes,journals,locks,removes,indexes,temps.size,new Set(before).size],[1,3,3,2,2,1,1]);
  assert.ok(fs.existsSync(dirFor('new','one')));
  assert.ok(!fs.existsSync(files.journalPath));
});

test('Windows 持续占用日志：有界退出，回滚本批文件和索引，不提交本批数据库', {skip:process.platform!=='win32'}, async t => {
  const {files,change,verifyOriginals} = conflictFixture(t);
  const rename = fs.renameSync;
  let attempts=0, writes=0, waited=0;
  const migration = createMigration({now:()=>0,sleep:async ms=>{waited+=ms;}});
  t.mock.method(fs,'renameSync',(from,to)=>{
    if (to===files.journalPath && JSON.parse(fs.readFileSync(from,'utf8')).records[1].targetPublished) {
      attempts++;
      throw Object.assign(Error('locked'),{code:'EPERM'});
    }
    return rename(from,to);
  });
  await assert.rejects(withMigration(()=>files.commit([change('one'),change('two')],async()=>{writes++;return {changed:2};},
    {preserveConflicts:true}),migration), error=>error.code==='CODEBUDDY_MIGRATION_TIMEOUT' &&
    error.cause.cause.code==='EPERM' && /迁移记录/.test(error.message));
  assert.ok(attempts>1);
  assert.equal(waited,30000);
  assert.equal(writes,0);
  verifyOriginals();
  assert.deepEqual(fs.readdirSync(path.dirname(files.journalPath)),[]);
});

test('同名目录迁移写入失败或中断后，回滚保留双方文件及目标原有索引', async t => {
  for (const immediate of [true,false]) {
    const {files, change, verifyOriginals} = conflictFixture(t);
    const reconcile = async () => [{id:'one',status:'not_committed'}];
    await assert.rejects(files.commit([change('one')], async()=>{throw Error('offline');},
      {preserveConflicts:true, reconcile:immediate ? reconcile : undefined}), immediate ? /offline/ : /迁移状态已保存/);
    if (!immediate) await files.recoverMigrations(reconcile);
    verifyOriginals();
    assert.ok(!fs.existsSync(files.journalPath));
  }
});

test('同名目录刚移到保留区即中断，重启核对后能恢复原目录', async t => {
  const {root, files, change, verifyOriginals} = conflictFixture(t);
  await assert.rejects(files.commit([change('one')], async()=>{throw Error('timeout');},
    {preserveConflicts:true}), /迁移状态已保存/);
  const journal = JSON.parse(fs.readFileSync(files.journalPath,'utf8'));
  const move = journal.records[0].moves.at(-1);
  fs.renameSync(path.join(root,move.target),path.join(root,move.source));
  await files.recoverMigrations(async()=>[{id:'one',status:'not_committed'}]);
  verifyOriginals();
});

test('丢失写响应后必须逐 ID 确认提交，不能重复写或误认其他会话', async t => {
  for (const id of ['one','other']) {
    const {files, change, dirFor} = fixture(t);
    let writes = 0;
    const result = files.commit([change('one')], async()=>{writes++;throw Error('lost');},
      {reconcile:async()=>[{id,status:'committed'}]});
    if (id === 'one') assert.equal((await result).moved,1);
    else await assert.rejects(result,/迁移状态已保存/);
    assert.equal(writes,1);
    assert.equal(fs.existsSync(files.journalPath),id === 'other');
    assert.ok(fs.existsSync(dirFor('new','one')));
  }
});

test('纯迁移写入抛错或返回空响应时按实际归属结算，部分提交只恢复失败项', async t => {
  for (const lost of ['throw', 'empty']) {
    for (const partial of [false, true]) {
      const {files, change, dirFor} = fixture(t);
      let writes = 0;
      const job = files.commit([change('one'), change('two')], async () => {
        writes++;
        if (lost === 'throw') throw Error('lost response');
      }, {
        reconcile: async records => records.map(({id}) => ({
          id, status:partial && id === 'two' ? 'not_committed' : 'committed',
        })),
      });
      if (partial) {
        await assert.rejects(job, error => error.code === 'CODEBUDDY_MIGRATION_FAILED' &&
          error.outcomes[0].status === 'committed' && error.outcomes[1].status === 'not_committed');
      } else assert.equal((await job).moved, 2);
      assert.equal(writes, 1);
      assert.ok(fs.existsSync(dirFor('new','one')));
      assert.ok(fs.existsSync(dirFor(partial ? 'old' : 'new','two')));
      assert.ok(!fs.existsSync(files.journalPath));
    }
  }
});

test('旧日志目录回滚覆盖已恢复、原地未动、目标冲突和两端缺失', async t => {
  for (const scenario of ['restored','untouched','conflict','missing','missing-archive','missing-source','moved']) {
    const {files,root,dirFor,change} = fixture(t);
    const before = dirFor('old','one'), after = dirFor('new','one');
    const relative = dir => path.relative(root,dir).split(path.sep).join('/');
    const move = {source:relative(before), target:relative(after), moved:true};
    const displaced = '.codedaddy-pool-conflicts/old-version/' + relative(after);
    if (['restored','missing-archive','missing-source'].includes(scenario)) move.displaced = displaced;
    fs.mkdirSync(path.dirname(after), {recursive:true});
    if (['conflict','restored','missing-source'].includes(scenario)) fs.mkdirSync(after);
    if (['missing','missing-source'].includes(scenario)) fs.renameSync(before, path.join(root,'elsewhere'));
    if (scenario === 'moved') fs.renameSync(before,after);
    fs.mkdirSync(path.dirname(files.journalPath),{recursive:true});
    const record = {...change('one'), moves:[move], outcome:'not_committed'};
    fs.writeFileSync(files.journalPath,JSON.stringify({version:1, records:[record]}));
    if (['restored','untouched','moved'].includes(scenario)) {
      await files.recoverMigrations();
      assert.equal(fs.existsSync(files.journalPath),false);
      assert.ok(fs.existsSync(path.join(before,'body.json')));
      assert.equal(fs.existsSync(after),scenario==='restored');
    } else {
      await assert.rejects(files.recoverMigrations(),{code:'CODEBUDDY_MIGRATION_RECOVERY_REQUIRED'});
      assert.ok(fs.existsSync(files.journalPath),scenario);
    }
  }
});

test('创建临时日志时短暂占用可重试，永久错误保留原始原因并停止写入', async t => {
  const {files,change} = fixture(t);
  const original = fs.openSync;
  const denied = Object.assign(new Error('disk full'), {code:'ENOSPC'});
  let failures = 0, writes = 0;
  const delays = [];
  const migration = createMigration({platform:'win32', now:()=>0, sleep:async ms=>delays.push(ms)});
  t.mock.method(fs,'openSync',(file,...args)=>{
    if (String(file).startsWith(files.journalPath + '.')) {
      if (++failures <= 2) throw Object.assign(Error('busy'),{code:'EPERM'});
      throw denied;
    }
    return original(file,...args);
  });
  await assert.rejects(withMigration(()=>files.commit([change('one')],async()=>{writes++;}),migration),
    error=>error.cause === denied && error.code==='ENOSPC' && error.message.includes('disk full'));
  assert.equal(denied.message,'disk full');
  assert.deepEqual(delays,[25,50]);
  assert.equal(writes,0);
  assert.deepEqual(fs.readdirSync(path.dirname(files.journalPath)),[]);
});

test('多批迁移共用累计 30 秒预算，等待异步退避，后续新迁移独立计时', async t => {
  const {files,change,dirFor} = fixture(t);
  const delays = [];
  const migration = createMigration({platform:'win32', now:()=>0, sleep:async ms=>{
    delays.push(ms);
    assert.equal(migration.snapshot().waitingFor,'file');
    await new Promise(resolve=>setImmediate(resolve));
  }});
  const original = fs.renameSync;
  let attempts=0, writes=0, yielded=false;
  setImmediate(()=>{yielded=true;});
  t.mock.method(fs,'renameSync',(from,to)=>{
    if ((to===dirFor('new','one') && attempts++<7) || to===dirFor('new','two')) {
      throw Object.assign(Error('locked'),{code:'EPERM'});
    }
    return original(from,to);
  });
  await withMigration(async()=>{
    const save = async()=>{writes++; return {changed:1};};
    await files.commit([change('one')], save);
    assert.ok(yielded);
    assert.deepEqual(delays,[25,50,100,200,400,800,1000]);
    await assert.rejects(files.commit([change('two')],save),{code:'CODEBUDDY_MIGRATION_TIMEOUT'});
  },migration);
  assert.equal(writes,1);
  assert.equal(Math.max(...delays),1000);
  assert.equal(delays.reduce((a,b)=>a+b,0),30000);
  assert.equal(migration.snapshot().waitedMs,30000);
  assert.equal(createMigration().snapshot().waitedMs,0);
  assert.ok(fs.existsSync(dirFor('new','one')));
  assert.ok(fs.existsSync(dirFor('old','two')));
});

test('同名文件遇到空写响应先保留日志，核对后只回滚未提交项', async t => {
  const {files, change, dirFor, verifyOriginals} = conflictFixture(t);
  await assert.rejects(files.commit([change('one'),change('two')], async()=>undefined,
    {preserveConflicts:true}), /迁移状态已保存/);
  assert.ok(files.inspectMigration().recoveryRequired);
  await files.recoverMigrations(async()=>[{id:'one',status:'not_committed'},{id:'two',status:'committed'}]);
  verifyOriginals(['two']);
  assert.ok(fs.existsSync(dirFor('new','two')));
  assert.ok(!fs.existsSync(files.journalPath));
});
test('CDP 超时不盲目回滚，恢复已提交数据且不重复搬移', async (t) => {
  const { files, change, dirFor } = fixture(t), timeout = async () => { throw new Error('CodeBuddy 主进程请求超时'); }, recoveryRequired = (error) => error.code === 'CODEBUDDY_MIGRATION_RECOVERY_REQUIRED';
  await assert.rejects(files.commit([change('one')], timeout), recoveryRequired);
  assert.deepEqual([fs.existsSync(files.journalPath), files.inspectMigration().outcomes, files.inspectMigration().recoveryRequired, fs.existsSync(dirFor('new', 'one'))],
    [true, [{ id: 'one', status: 'unknown' }], true, true]);
  await assert.rejects(files.commit([change('one')], async () => ({ changed: 1 })), recoveryRequired);
  const recovered = await files.recoverMigrations(async (records) => {
    assert.deepEqual(records, [{ id: 'one', userId: 'new', fromUserId: 'old' }]);
    return records.map((record) => ({ id: record.id, status: 'committed' }));
  });
  assert.deepEqual([recovered.recovered, fs.existsSync(files.journalPath), files.inspectMigration().recoveryRequired], [1, false, false]);
  await files.recoverMigrations(async () => { throw new Error('should not run'); });
});
test('未提交会话恢复原目录，已提交会话保留', async (t) => {
  const first = fixture(t);
  await assert.rejects(first.files.commit([first.change('one')], async () => ({
    changed: 0, migrationError: true, outcomes: [{ id: 'one', status: 'not_committed' }],
  })), (error) => error.code === 'CODEBUDDY_MIGRATION_FAILED');
  assert.deepEqual([fs.existsSync(first.dirFor('old', 'one')), fs.existsSync(first.files.journalPath)], [true, false]);
  const mixed = fixture(t); await assert.rejects(mixed.files.commit([mixed.change('one'), mixed.change('two')], async () => ({
    changed: 0, migrationError: true, outcomes: [{ id: 'one', status: 'committed' }, { id: 'two', status: 'not_committed' }],
  })), (error) => error.code === 'CODEBUDDY_MIGRATION_FAILED');
  assert.deepEqual([fs.existsSync(mixed.dirFor('new', 'one')), fs.existsSync(mixed.dirFor('old', 'two')), fs.existsSync(mixed.files.journalPath)], [true, true, false]);
});
test('会话存储拒绝未知或部分迁移结果，不确认写入', async () => {
  for (const saved of [{ changed: 0, migrationError: true, outcomes: [{ id: 'one', status: 'unknown' }] }, { changed: 1, outcomes: [{ id: 'one', status: 'not_committed' }] }]) {
    const store = createCodeBuddySessionStore({
      readItems: async () => [{ key: 'session:one', value: JSON.stringify({ conversationId: 'one', userId: 'old' }) }], writeChanges: async () => saved,
    });
    await assert.rejects(store.run("UPDATE sessions SET user_id = 'new' WHERE id = 'one'"), /未确认|未完全确认/);
  }
});
test('老版会话服务按内存归属核对迁移结果，无文件搬移的未知迁移按未提交结算', async (t) => {
  const service = { _sessions: new Map([['one', { conversationId: 'one', userId: 'new' }], ['two', { conversationId: 'two', userId: 'old' }]]) };
  const outcomes = await reconcileSessionMigrations.call(service, [
    { id: 'one', userId: 'new', fromUserId: 'old' }, { id: 'two', userId: 'new', fromUserId: 'old' }, { id: 'gone', userId: 'new', fromUserId: 'old' },
  ]);
  assert.deepEqual(outcomes.map((item) => [item.id, item.status]), [['one', 'committed'], ['two', 'not_committed'], ['gone', 'not_committed']]);
  const { files, root, change } = fixture(t); fs.rmSync(path.join(root, 'old'), { recursive: true, force: true });
  await assert.rejects(files.commit([change('one')], async () => { throw new Error('CodeBuddy 主进程请求超时'); }),
    (error) => error.code === 'CODEBUDDY_MIGRATION_RECOVERY_REQUIRED');
  assert.equal(fs.existsSync(files.journalPath), true);
  const recovered = await files.recoverMigrations(async (records) => records.map((record) => ({ id: record.id, status: 'unknown' })));
  assert.deepEqual([recovered.recovered, fs.existsSync(files.journalPath), files.inspectMigration().recoveryRequired], [1, false, false]);
});
test('索引锁：过期锁被回收，占用时等待或超时返回可重试错误', async (t) => {
  const staleFx = fixture(t), staleLock = staleFx.indexFor('old') + '.lock';
  fs.mkdirSync(staleLock);
  const old = new Date(Date.now() - 60 * 60 * 1000); fs.utimesSync(staleLock, old, old);
  assert.equal((await staleFx.files.commit([staleFx.change('one')], async () => ({ changed: 1 }))).changed, 1);
  const index = JSON.parse(fs.readFileSync(staleFx.indexFor('new'), 'utf8'));
  assert.deepEqual([fs.existsSync(staleFx.dirFor('new', 'one')), fs.existsSync(staleLock), index.conversations.some((item) => item.id === 'one')], [true, false, true], '过期锁被回收且索引发布会话');
  const waiting = fixture(t), waitLock = waiting.indexFor('old') + '.lock';
  fs.mkdirSync(waitLock);
  const timer = setTimeout(() => { try { fs.rmdirSync(waitLock); } catch (_) {} }, 400);
  t.after(() => { clearTimeout(timer); try { fs.rmdirSync(waitLock); } catch (_) {} });
  assert.deepEqual([(await waiting.files.commit([waiting.change('one')], async () => ({ changed: 1 }))).changed, fs.existsSync(waitLock)], [1, false]);
  const blocked = fixture(t, { indexLockTimeoutMs: 250, indexLockStaleMs: 60000 }), blockLock = blocked.indexFor('old') + '.lock';
  fs.mkdirSync(blockLock);
  t.after(() => fs.rmSync(blockLock, { recursive: true, force: true }));
  await assert.rejects(blocked.files.commit([blocked.change('one')], async () => ({ changed: 1 })),
    (error) => error.code === 'CODEBUDDY_INDEX_LOCKED' && /稍后重试/.test(error.message));
  assert.deepEqual([fs.existsSync(blocked.dirFor('old', 'one')), fs.existsSync(blocked.files.journalPath)], [true, false]);
});
