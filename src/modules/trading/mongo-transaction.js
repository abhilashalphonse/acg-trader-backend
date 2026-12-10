'use strict';

const mongoose = require('mongoose');
const { setTimeout: sleep } = require('node:timers/promises');
const { timeAsync, setDuration, setExecutionContext, nowMs } = require('../../shared/observability/execution-timing');

const MAX_TRANSACTION_ATTEMPTS = 5;
const MAX_COMMIT_ATTEMPTS = 4;
const OPTIONS = {
  readConcern: { level: 'snapshot' },
  writeConcern: { w: 'majority', wtimeoutMS: 2000 },
  maxCommitTimeMS: 2000,
};

function isTransientTransactionError(error) {
  return error?.hasErrorLabel?.('TransientTransactionError') === true || error?.code === 112;
}

function isUnknownCommitResult(error) {
  return error?.hasErrorLabel?.('UnknownTransactionCommitResult') === true
    || error?.transactionCommitUnknown === true;
}

function waitBeforeRetry(attempt, delay) {
  const minimum = 10 * (2 ** (attempt - 1));
  return delay(minimum + Math.floor(Math.random() * minimum));
}

async function commitWithRetry(session, delay) {
  for (let attempt = 1; ; attempt++) {
    try {
      await session.commitTransaction();
      return;
    } catch (error) {
      if (error instanceof mongoose.mongo.MongoNetworkError
        || error instanceof mongoose.mongo.MongoWriteConcernError
        || error?.name === 'MongoServerSelectionError'
        || error?.name === 'MongoOperationTimeoutError'
        || error?.code === 50) {
        error.transactionCommitUnknown = true;
      }
      if (!isUnknownCommitResult(error) || attempt >= MAX_COMMIT_ATTEMPTS) throw error;
      await waitBeforeRetry(attempt, delay);
    }
  }
}

async function runMongoTransaction(work, timing = null, {
  startSession = () => mongoose.startSession(),
  delay = sleep,
} = {}) {
  const session = await timeAsync(timing, 'mongo_session_start', startSession);
  const startedAt = nowMs();
  let workMs = 0;
  let attempt = 0;

  try {
    for (attempt = 1; ; attempt++) {
      session.startTransaction(OPTIONS);
      try {
        const workStartedAt = nowMs();
        let result;
        try {
          result = await work(session);
        } finally {
          workMs += nowMs() - workStartedAt;
        }
        await commitWithRetry(session, delay);
        return result;
      } catch (error) {
        if (session.inTransaction()) await session.abortTransaction();
        if (isUnknownCommitResult(error) || !isTransientTransactionError(error) || attempt >= MAX_TRANSACTION_ATTEMPTS) {
          throw error;
        }
        await waitBeforeRetry(attempt, delay);
      }
    }
  } finally {
    const totalMs = nowMs() - startedAt;
    setDuration(timing, 'transaction_work', workMs);
    setDuration(timing, 'transaction_total', totalMs);
    setDuration(timing, 'transaction_commit_overhead', Math.max(0, totalMs - workMs));
    setExecutionContext(timing, { transactionAttempts: attempt });
    await timeAsync(timing, 'mongo_session_end', () => session.endSession());
  }
}

module.exports = { runMongoTransaction, isTransientTransactionError, isUnknownCommitResult };
