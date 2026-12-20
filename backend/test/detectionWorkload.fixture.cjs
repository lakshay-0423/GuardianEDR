const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { issueAgentFixture } = require('./httpFixture');
const { patterns } = require('./detectionQuality.fixture');
const templates = Object.values(require('./fixtures/telemetry-v1.json'));

const stats = (samples) => {
  const values = [...samples].sort((a, b) => a - b);
  const percentile = (p) => values[Math.ceil(p * values.length) - 1];
  return { n: values.length, p50: percentile(0.5), ...(values.length >= 20 && { p95: percentile(0.95) }),
    ...(values.length >= 100 && { p99: percentile(0.99) }), max: values.at(-1) };
};
const report = (phase, data) => console.log(JSON.stringify({ phase, ...data }));

const createPolicyFixture = async (ownerId, count, alerts) => {
  const service = require('../src/services/ownerDetection.service');
  const membership = [];
  for (const [, config, { category }] of patterns.slice(0, count)) {
    const { pattern, ...indicators } = config;
    const row = await service.createRule(ownerId, {
      label: 'Workload ' + category + ' ' + pattern, template: category + ':' + pattern, indicators,
    });
    membership.push({ ruleVersionId: row.versions[0].id, enabled: true, createAlert: alerts });
  }
  let previous = null;
  return async (enabled = true) => {
    const start = performance.now();
    const result = await service.activate(ownerId, {
      expectedRevisionId: previous, requestId: randomUUID(), enabled, rules: membership,
    });
    previous = result.id;
    return { ...result, activationMs: performance.now() - start };
  };
};

const sampleBacklog = async (db) => {
  const [sample] = await db.$queryRaw`
    SELECT count(*) FILTER (WHERE status = 'PENDING')::int AS pending,
      count(*) FILTER (WHERE status = 'PROCESSING')::int AS processing,
      count(*) FILTER (WHERE status = 'RETRY')::int AS retry,
      count(*) FILTER (WHERE status = 'FAILED')::int AS failed,
      coalesce(extract(epoch FROM now() - min("createdAt") FILTER (WHERE status = 'PENDING')), 0)::float8 AS "oldestPendingSeconds",
      (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()) AS connections
    FROM "DetectionJob"
  `;
  return sample;
};

const workerFixture = (db, count, leaseMs = 30000) => {
  const { startDetectionWorker } = require('../src/services/detectionWorker.service');
  const metrics = { cycles: 0, completed: 0, retries: 0, terminal: 0, stale: 0, expired: 0, pollingErrors: 0 };
  const logger = {
    warn: () => { metrics.pollingErrors++; },
    info: (message, result) => {
      if (message !== 'Detection work cycle') return;
      metrics.cycles++;
      for (const key of ['completed', 'retries', 'terminal', 'stale', 'expired']) metrics[key] += result[key];
    },
  };
  const workers = Array.from({ length: count }, () => startDetectionWorker({ db, logger,
    config: { enabled: true, batch: 8, concurrency: 4, pollMs: 25, leaseMs, backoffBaseMs: 100, backoffMaxMs: 1000 } }));
  return { metrics, stop: () => Promise.all(workers.map((worker) => worker.stop())) };
};

const drain = async (db) => {
  const start = performance.now();
  const peak = {};
  let sample;
  do {
    sample = await sampleBacklog(db);
    for (const [key, value] of Object.entries(sample)) peak[key] = Math.max(peak[key] ?? 0, value);
    assert.equal(sample.failed, 0);
    if (!(sample.pending + sample.processing + sample.retry)) return { drainMs: performance.now() - start, peak, final: sample };
    await delay(100);
  } while (performance.now() - start < 90000);
  throw new Error('Detection backlog did not drain');
};

const reconcile = async (db, endpointIds, expectedEvents) => {
  const { evaluateRule } = require('../src/services/detectionRuleEvaluator');
  const events = await db.event.findMany({ where: { endpointId: { in: endpointIds } },
    include: { endpoint: { select: { ownerId: true } }, detectionJobs: { include: { detections: { include: { alerts: true } } } } } });
  assert.equal(events.length, expectedEvents);
  const policies = await db.detectionPolicyRevision.findMany({ include: { rules: { include: { ruleVersion: { include: { rule: true } } } } } });
  const revisions = new Map(policies.map((policy) => [policy.id, policy]));
  const counts = { events: events.length, jobs: 0, completed: 0, detections: 0, alerts: 0 };
  const detectionAge = [], alertAge = [];
  for (const event of events) {
    assert.equal(event.detectionJobs.length, 1, 'Exactly one automatic job per fixture event');
    const [job] = event.detectionJobs;
    assert.equal(job.status, 'COMPLETED');
    assert.equal(job.endpointId, event.endpointId);
    counts.jobs++;
    counts.completed++;
    const policy = revisions.get(job.policyRevisionId);
    assert.ok(policy?.sealedAt && policy.enabled);
    assert.equal(policy.ownerId, event.endpoint.ownerId);
    const matches = policy.rules.filter((item) => {
      if (!item.enabled) return false;
      const { version, definition, category, rule } = item.ruleVersion;
      return evaluateRule(event, { ...definition, version, category, key: rule.key }).outcome === 'MATCH';
    });
    assert.deepEqual(job.detections.map(({ ruleVersionId }) => ruleVersionId).sort(), matches.map(({ ruleVersionId }) => ruleVersionId).sort());
    for (const detection of job.detections) {
      const membership = matches.find((item) => item.ruleVersionId === detection.ruleVersionId);
      assert.equal(detection.alerts.length, Number(membership.createAlert));
      assert.equal(detection.endpointId, event.endpointId);
      counts.detections++;
      detectionAge.push(detection.evaluatedAt - event.createdAt);
      for (const alert of detection.alerts) {
        assert.equal(alert.endpointId, event.endpointId);
        assert.equal(alert.sourceEventId, event.id);
        counts.alerts++;
        alertAge.push(alert.createdAt - event.createdAt);
      }
    }
  }
  const growth = await db.$queryRaw`
    SELECT relname, pg_relation_size(oid)::float8 AS "heapBytes",
      pg_indexes_size(oid)::float8 AS "indexBytes", pg_total_relation_size(oid)::float8 AS "totalBytes"
    FROM pg_class WHERE oid IN ('"Event"'::regclass,'"DetectionJob"'::regclass,'"Detection"'::regclass,'"Alert"'::regclass)
    ORDER BY relname
  `;
  report('detection-reconciliation', { ...counts, detectionAgeMs: stats(detectionAge), alertAgeMs: stats(alertAge), growth });
  return counts;
};

const secondaryEndpoint = async (db, ownerId) => {
  const endpoint = await db.endpoint.create({ data: {
    ownerId, agentId: randomUUID(), deviceUuid: randomUUID(), hostname: 'secondary-workload-fixture',
    osName: 'Windows fixture', architecture: 'X64', username: 'fixture', agentVersion: '1',
  } });
  return { endpoint, credential: await issueAgentFixture(db, endpoint) };
};

const freshEvents = (count) => Array.from({ length: count }, (_, index) => {
  const template = templates[index % templates.length];
  return { ...template, eventId: randomUUID(), occurredAt: new Date().toISOString() };
});

module.exports = { stats, report, createPolicyFixture, workerFixture, sampleBacklog, drain, reconcile, secondaryEndpoint, freshEvents };
