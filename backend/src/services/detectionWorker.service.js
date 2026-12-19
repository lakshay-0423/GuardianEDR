const { setImmediate: yieldTurn } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');
const queue = require('./detectionQueue.service');
const { compileRule } = require('./detectionRuleEvaluator');
const { buildDetectionEvidence } = require('./detectionExplanation');
const { supportsTelemetry, parsePersistedPayload } = require('../validations/telemetry.validation');

const MAX_CATEGORY_RULES = 32;
const configFromEnv = (env) => ({
  enabled: env.DETECTION_WORKER_ENABLED,
  pollMs: env.DETECTION_POLL_MS,
  batch: env.DETECTION_CLAIM_BATCH,
  concurrency: env.DETECTION_CONCURRENCY,
  leaseMs: env.DETECTION_LEASE_MS,
  backoffBaseMs: env.DETECTION_BACKOFF_BASE_MS,
  backoffMaxMs: env.DETECTION_BACKOFF_MAX_MS,
});

const evaluateJob = async (db, job) => {
  const event = await db.event.findUnique({
    where: { endpointId_id: { endpointId: job.endpointId, id: job.eventId } },
    select: { id: true, endpointId: true, producerEventId: true, category: true, eventType: true, schemaVersion: true, source: true, payload: true,
      endpoint: { select: { ownerId: true } } },
  });
  if (!event?.endpoint.ownerId || !supportsTelemetry(event.schemaVersion, event.category, event.eventType, event.source)
      || !parsePersistedPayload(event.schemaVersion, event.category, event.eventType, event.payload)?.success) {
    return { failure: 'INVALID_EVENT' };
  }
  const policy = await db.detectionPolicyRevision.findUnique({ where: { id: job.policyRevisionId },
    select: { ownerId: true, enabled: true } });
  if (!policy?.enabled || (policy.ownerId && policy.ownerId !== event.endpoint.ownerId)) return { failure: 'INVALID_POLICY' };
  const memberships = await db.detectionPolicyRule.findMany({
    where: { policyRevisionId: job.policyRevisionId, enabled: true, ruleVersion: { category: event.category } },
    orderBy: { ruleVersionId: 'asc' }, take: MAX_CATEGORY_RULES + 1,
    select: { ruleVersion: { select: { id: true, version: true, category: true, definition: true,
      rule: { select: { key: true } } } } },
  });
  if (memberships.length > MAX_CATEGORY_RULES) return { failure: 'INVALID_POLICY' };

  const plan = { matches: [], nonmatches: 0, indeterminate: 0 };
  for (const { ruleVersion } of memberships) {
    const { definition, version, category, rule: { key } } = ruleVersion;
    if (!Array.isArray(definition?.eventTypes) || !Array.isArray(definition.schemaVersions)
      || !Array.isArray(definition.sources)) return { failure: 'INVALID_POLICY' };
    if (!definition.eventTypes.includes(event.eventType) || !definition.schemaVersions.includes(event.schemaVersion)
      || !definition.sources.includes(event.source)) {
      continue;
    }
    const compiled = compileRule({ ...definition, version, key, category });
    if (!compiled.ok) return { failure: 'INVALID_POLICY' };
    const output = compiled.evaluate(event, { revisionId: job.policyRevisionId, ruleKey: key, ruleVersion: version, enabled: true });
    if (output.outcome === 'EVALUATION_ERROR') {
      return { failure: output.explanationCode === 'INVALID_EVENT' ? 'INVALID_EVENT' : 'INVALID_POLICY' };
    }
    if (output.outcome === 'MATCH') {
      const evidence = buildDetectionEvidence(event, job, ruleVersion, output);
      plan.matches.push({ ruleVersionId: ruleVersion.id, severity: definition.severity, confidence: definition.confidence,
        evidence, explanationCode: output.explanationCode });
    } else if (output.outcome === 'NO_MATCH') plan.nonmatches++;
    else if (output.outcome === 'INDETERMINATE') plan.indeterminate++;
    await yieldTurn();
  }
  return plan;
};

const retryDelay = (job, config) => {
  const cap = Math.min(config.backoffMaxMs, config.backoffBaseMs * 2 ** Math.max(0, job.attempts - 1));
  return Math.floor(cap * (0.5 + Math.random() / 2));
};

const startDetectionWorker = ({ db, logger, config }) => {
  let stopped = false;
  let timer;
  let active;
  let lastSample = -Infinity;
  const processJob = async (job) => {
    const started = performance.now();
    try {
      const plan = await evaluateJob(db, job);
      if (plan.failure) {
        const state = await queue.fail(db, job, plan.failure, true, 0);
        return { state, durationMs: performance.now() - started, failure: plan.failure };
      }
      const state = await queue.complete(db, job, plan);
      return { state, durationMs: performance.now() - started,
        matches: state === 'COMPLETED' ? plan.matches.length : 0,
        nonmatches: state === 'COMPLETED' ? plan.nonmatches : 0,
        indeterminate: state === 'COMPLETED' ? plan.indeterminate : 0 };
    } catch {
      // Failure recording may also be unavailable. The persisted lease remains reclaimable.
      try {
        const state = await queue.fail(db, job, 'TRANSIENT', false, retryDelay(job, config));
        return { state, durationMs: performance.now() - started, failure: 'TRANSIENT' };
      } catch {
        return { state: 'LEASE_LEFT', durationMs: performance.now() - started, failure: 'TRANSIENT' };
      }
    }
  };
  const cycle = async () => {
    const expired = await queue.recoverExpired(db, config.batch, config.backoffBaseMs);
    if (stopped) return;
    // Claim only immediately runnable work so queued tasks cannot consume a lease.
    const jobs = await queue.claim(db, Math.min(config.batch, config.concurrency), config.leaseMs);
    const results = await Promise.all(jobs.map(processJob));
    if (jobs.length || expired.length) {
      logger.info('Detection work cycle', { claimed: jobs.length, expired: expired.length,
        completed: results.filter(({ state }) => state === 'COMPLETED').length,
        retries: results.filter(({ state }) => state === 'RETRY').length + expired.filter(({ status }) => status === 'RETRY').length,
        terminal: results.filter(({ state }) => state === 'FAILED').length + expired.filter(({ status }) => status === 'FAILED').length,
        stale: results.filter(({ state }) => state === 'STALE').length,
        leftToExpire: results.filter(({ state }) => state === 'LEASE_LEFT').length,
        transientFailures: results.filter(({ failure }) => failure === 'TRANSIENT').length,
        invalidEvents: results.filter(({ failure }) => failure === 'INVALID_EVENT').length,
        invalidPolicies: results.filter(({ failure }) => failure === 'INVALID_POLICY').length,
        matches: results.reduce((sum, item) => sum + (item.matches ?? 0), 0),
        nonmatches: results.reduce((sum, item) => sum + (item.nonmatches ?? 0), 0),
        indeterminate: results.reduce((sum, item) => sum + (item.indeterminate ?? 0), 0),
        maxEvaluationMs: Math.max(0, ...results.map(({ durationMs }) => Math.round(durationMs))) });
    }
    if (!stopped && performance.now() - lastSample >= 30000) {
      lastSample = performance.now();
      const sample = await queue.backlog(db);
      if (sample.pending) logger.info('Detection backlog sample', sample);
    }
  };
  const tick = () => {
    if (stopped) return;
    active = cycle().catch(() => logger.warn('Detection polling failed')).finally(() => {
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

module.exports = { startDetectionWorker, configFromEnv, evaluateJob };
