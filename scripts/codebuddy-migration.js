'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { performance } = require('node:perf_hooks');
const { WINDOWS_TRANSIENT_CODES } = require('./atomic-file-write.js');

// 一次切号跨多批 store.run。只有这条异步调用链内的等待共用预算，
// 面板并行读取和下一次切号不会扣减它。
const context = new AsyncLocalStorage();
const WAIT_LIMIT_MS = 30000;

function createMigration({
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = () => performance.now(),
  platform = process.platform,
} = {}) {
  let spent = 0;
  let waitingSince = 0;
  let waitingFor = '';
  let completed = 0;
  let total = 0;

  function snapshot() {
    const elapsed = waitingFor ? Math.max(0, now() - waitingSince) : 0;
    return {completed, total, waitingFor, waitedMs: Math.min(WAIT_LIMIT_MS, Math.floor(spent + elapsed))};
  }

  async function wait(reason, delay, cause) {
    const remaining = WAIT_LIMIT_MS - spent;
    if (remaining <= 0) {
      throw Object.assign(new Error('会话迁移累计等待已达 30 秒 请稍后在其他设置中选择切回当前账号重试', {cause}),
        {code:'CODEBUDDY_MIGRATION_TIMEOUT'});
    }
    const duration = Math.min(remaining, delay);
    waitingSince = now();
    waitingFor = reason;
    try {
      await sleep(duration);
    } finally {
      spent = Math.min(WAIT_LIMIT_MS, spent + Math.max(duration, now() - waitingSince));
      waitingFor = '';
    }
  }

  async function retryFile(operation) {
    let delay = 25;
    for (;;) {
      try { return operation(); }
      catch (error) {
        if (platform !== 'win32' || !WINDOWS_TRANSIENT_CODES.has(error.code)) throw error;
        await wait('file', delay, error);
        delay = Math.min(1000, delay * 2);
      }
    }
  }

  return {
    snapshot, wait, retryFile,
    setProgress(done, count) { completed = done; total = count; },
  };
}

function currentMigration() { return context.getStore(); }

function withMigration(task, migration = currentMigration() || createMigration()) {
  return context.run(migration, task, migration);
}

module.exports = {createMigration, currentMigration, withMigration};
