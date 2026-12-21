const { performance } = require('node:perf_hooks');
const { setImmediate: yieldTurn } = require('node:timers/promises');
const queue = require('./correlationQueue.service');
const { evaluateOwnedCorrelation } = require('./correlationCandidates.service');

const configFromEnv = (env) => ({
  enabled: env.CORRELATION_WORKER_ENABLED, pollMs: env.CORRELATION_POLL_MS,
  concurrency: env.CORRELATION_CONCURRENCY, leaseMs: env.CORRELATION_LEASE_MS,
});

const evaluateJob = (db, { ownerId, endpointId, anchorEventId, ruleVersionId }) =>
  evaluateOwnedCorrelation(db, { ownerId, endpointId, anchorEventId, ruleVersionId });

const failureFor = (plan) => {
  switch (plan.code) {
    case 'CANDIDATE_READ_FAILED': return { reason: 'TRANSIENT' };
    case 'NO_ELIGIBLE_CANDIDATES': return { reason: 'CANDIDATE_UNAVAILABLE' };
    case 'CANDIDATE_LIMIT_EXCEEDED':
    case 'CONTEXT_LIMIT_EXCEEDED': return { reason: 'CANDIDATE_LIMIT', permanent: true };
    case 'INVALID_RULE': return { reason: 'INVALID_RULE', permanent: true };
    default:
      if (plan.outcome === 'EVALUATION_ERROR' || plan.code === 'ANCHOR_UNAVAILABLE' || plan.code === 'ANCHOR_OUTSIDE_RULE') {
        return { reason: 'INVALID_ANCHOR', permanent: true };
      }
      return null;
  }
};

const startCorrelationWorker = ({ db, logger, config }) => {
  let stopped = false;
  let timer;
  let active;
  let lastSample = -Infinity;
  const processJob = async (job) => {
    try {
      const plan = await evaluateJob(db, job);
      const failure = failureFor(plan);
      if (failure) return await queue.fail(db, job, failure.reason, failure.permanent);
      return { status: await queue.complete(db, job, plan) };
    } catch {
      try { return await queue.fail(db, job, 'TRANSIENT'); }
      catch { return { status: 'LEASE_LEFT' }; }
    }
  };
  const cycle = async () => {
    const expired = await queue.recoverExpired(db, 8);
    if (stopped) return;
    const jobs = await queue.claim(db, config.concurrency, config.leaseMs);
    const results = await Promise.all(jobs.map(async (job) => {
      await yieldTurn();
      return processJob(job);
    }));
    if (jobs.length || expired.length) {
      logger.info('Correlation work cycle', { claimed: jobs.length, expired: expired.length,
        completed: results.filter(({ status }) => status === 'COMPLETED').length,
        retry: [...results, ...expired].filter(({ status }) => status === 'RETRY').length,
        failed: [...results, ...expired].filter(({ status }) => status === 'FAILED').length,
        stale: results.filter(({ status }) => status === 'STALE').length,
        leftToExpire: results.filter(({ status }) => status === 'LEASE_LEFT').length,
        failureCounts: results.reduce((counts, { failure }) => {
          if (failure) counts[failure] = (counts[failure] ?? 0) + 1;
          return counts;
        }, {}),
      });
    }
    if (!stopped && performance.now() - lastSample >= 30000) {
      lastSample = performance.now();
      const sample = await queue.backlog(db);
      if (sample.pending || sample.failed) logger.info('Correlation backlog sample', sample);
    }
  };
  const tick = () => {
    if (stopped) return;
    active = cycle().catch(() => logger.warn('Correlation polling failed')).finally(() => {
      if (!stopped) timer = setTimeout(tick, config.pollMs).unref();
    });
  };
  if (config.enabled) tick();
  return { stop: () => {
    stopped = true;
    clearTimeout(timer);
    return active ?? Promise.resolve();
  } };
};

module.exports = { configFromEnv, evaluateJob, failureFor, startCorrelationWorker };
