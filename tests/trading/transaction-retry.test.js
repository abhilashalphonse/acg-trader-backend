'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runMongoTransaction } = require('../../src/modules/trading/market-order.service');

function transactionFixture(commit = async () => {}) {
  const calls = [];
  let active = false;
  const session = {
    inTransaction: () => active,
    startTransaction(options) {
      assert.equal(options.readConcern.level, 'snapshot');
      assert.equal(options.writeConcern.w, 'majority');
      calls.push('start');
      active = true;
    },
    async commitTransaction() {
      calls.push('commit');
      active = false;
      await commit();
    },
    async abortTransaction() {
      calls.push('abort');
      active = false;
    },
    async endSession() { calls.push('end'); },
  };
  return { calls, options: { startSession: async () => session, delay: async () => calls.push('backoff') } };
}

test('transaction backs off and reruns the whole body after a write conflict', async () => {
  const { calls, options } = transactionFixture();
  let attempts = 0;
  const result = await runMongoTransaction(async () => {
    if (++attempts === 1) throw Object.assign(new Error('conflict'), { code: 112 });
    return { revision: attempts };
  }, null, options);
  assert.deepEqual(result, { revision: 2 });
  assert.deepEqual(calls, ['start', 'abort', 'backoff', 'start', 'commit', 'end']);
});

test('ambiguous commit backs off and retries only the commit', async () => {
  let commits = 0;
  const { calls, options } = transactionFixture(async () => {
    if (++commits === 1) throw Object.assign(new Error('commit reply lost'), {
      hasErrorLabel: label => label === 'UnknownTransactionCommitResult',
    });
  });
  assert.equal(await runMongoTransaction(async () => 'receipt', null, options), 'receipt');
  assert.deepEqual(calls, ['start', 'commit', 'backoff', 'commit', 'end']);
});

test('transaction and commit retries each stop at the attempt limit', async () => {
  const conflict = Object.assign(new Error('conflict'), { code: 112 });
  const body = transactionFixture();
  await assert.rejects(runMongoTransaction(async () => { throw conflict; }, null, body.options), error => error === conflict);
  assert.equal(body.calls.filter(call => call === 'start').length, 5);

  const unknown = Object.assign(new Error('reply lost'), { name: 'MongoOperationTimeoutError' });
  const commit = transactionFixture(async () => { throw unknown; });
  await assert.rejects(runMongoTransaction(async () => {}, null, commit.options), error => error === unknown);
  assert.equal(commit.calls.filter(call => call === 'start').length, 1);
  assert.equal(commit.calls.filter(call => call === 'commit').length, 4);
  assert.equal(unknown.transactionCommitUnknown, true);
});

test('independent process-local queues are not treated as the cross-process correctness boundary', async () => {
  const { AccountCommandQueue } = require('../../src/modules/trading/account-command-queue');
  const left = new AccountCommandQueue();
  const right = new AccountCommandQueue();

  let active = 0;
  let overlapped = false;
  const task = async () => {
    active += 1;
    if (active > 1) overlapped = true;
    await new Promise(resolve => setImmediate(resolve));
    active -= 1;
  };

  await Promise.all([
    left.run('account-a', task),
    right.run('account-a', task),
  ]);

  assert.equal(overlapped, true);
});
