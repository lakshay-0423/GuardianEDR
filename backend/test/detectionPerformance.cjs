const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const os = require('node:os');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { openFixtures, prismaMigrate } = require('./disposableDatabase');
const { closeHttp, configureFixture, loopbackServer } = require('./httpFixture');
const { patterns } = require('./detectionQuality.fixture');
const { createPolicyFixture, secondaryEndpoint, freshEvents, stats, report, reconcile, sampleBacklog } = require('./detectionWorkload.fixture.cjs');

const profiles = [
  { name: 'disabled', rules: 0, workers: 0, alerts: false },
  { name: 'schedule-only', rules: 1, workers: 0, alerts: false },
  { name: 'one-worker', rules: 1, workers: 1, alerts: false },
  { name: 'all-rules-one-worker', rules: 11, workers: 1, alerts: false },
  { name: 'all-rules-two-workers', rules: 11, workers: 2, alerts: false },
  { name: 'all-rules-four-workers', rules: 11, workers: 4, alerts: false },
  { name: 'all-rules-four-workers-alerts', rules: 11, workers: 4, alerts: true },
];

const run = async () => {
  const [url] = await openFixtures(['GUARDIAN_DETECTION_SCHEDULING_TEST_DATABASE_URL']);
  prismaMigrate('deploy', url);
  configureFixture(url, { DETECTION_SCHEDULING_ENABLED: 'true' });
  const app = require('../src/app');
  const db = require('../src/config/prisma');
  const queue = require('../src/services/detectionQueue.service');
  const { evaluateJob } = require('../src/services/detectionWorker.service');
  const { server, base } = await loopbackServer(app);
  const post = async (route, body, token) => {
    const started = performance.now();
    const response = await fetch(base + route, { method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
      body: JSON.stringify(body) });
    return { status: response.status, body: await response.json(), elapsed: performance.now() - started };
  };
  const account = async () => {
    const result = await post('/api/auth/register', { email: randomUUID() + '@example.test', password: 'Synthetic workload password 2026' });
    assert.equal(result.status, 201);
    return result.body.data.user.id;
  };
  try {
    const [database] = await db.$queryRaw`SELECT current_setting('server_version') AS version, current_setting('max_connections') AS "maxConnections"`;
    report('matrix-host', { platform: os.platform(), build: os.release(), cpu: os.cpus()[0].model,
      logicalCpu: os.cpus().length, memory: os.totalmem(), node: process.version, database });
    for (const profile of profiles) {
      const owner = await account();
      const { endpoint, credential } = await secondaryEndpoint(db, owner);
      const activate = await createPolicyFixture(owner, profile.rules, profile.alerts);
      const { activationMs } = await activate(Boolean(profile.rules));
      const samples = { acknowledgmentMs: [], claimMs: [], claimToEvaluationMs: [], resultCommitMs: [], jobAgeAtClaimMs: [] };
      const peak = {};
      const cpu = process.cpuUsage();
      let completed = 0;
      const warm = freshEvents(20);
      const warmup = await post('/api/agent/events/batch', { events: warm }, credential.agentToken);
      assert.equal(warmup.status, 200);
      assert.ok(warmup.body.data.results.every(({ status }) => status === 'accepted'));
      if (profile.rules) {
        const { workerFixture, drain } = require('./detectionWorkload.fixture.cjs');
        const warmWorker = workerFixture(db, 1);
        try { await drain(db); } finally { await warmWorker.stop(); }
      }
      let runtimeError;
      let sending = true;
      const started = performance.now();
      const worker = async () => {
        try {
          while (sending || completed < 500) {
            if (runtimeError || performance.now() - started > 60000) throw new Error('Matrix worker reached fixture deadline');
            const claimStarted = performance.now();
            const [job] = await queue.claim(db, 1, 30000);
            if (!job) { await delay(15); continue; }
            samples.claimMs.push(performance.now() - claimStarted);
            samples.jobAgeAtClaimMs.push(job.updatedAt - job.createdAt);
            const evaluation = performance.now();
            const plan = await evaluateJob(db, job);
            assert.equal(plan.failure, undefined);
            samples.claimToEvaluationMs.push(performance.now() - evaluation);
            const commit = performance.now();
            assert.equal(await queue.complete(db, job, plan), 'COMPLETED');
            samples.resultCommitMs.push(performance.now() - commit);
            completed++;
          }
        } catch (error) { runtimeError ??= error; }
      };
      const active = Array.from({ length: profile.workers }, worker);
      let replay;
      try {
        for (let iteration = 0; iteration < 25; iteration++) {
          const events = freshEvents(20);
          if (profile.alerts) for (let index = 0; index < events.length; index++) {
            const [, , template, overrides] = patterns[(iteration * 20 + index) % patterns.length];
            events[index] = { ...template, eventId: events[index].eventId, occurredAt: events[index].occurredAt,
              payload: { ...template.payload, ...overrides } };
          }
          const result = await post('/api/agent/events/batch', { events }, credential.agentToken);
          assert.equal(result.status, 200);
          assert.equal(result.body.data.results.length, events.length);
          assert.ok(result.body.data.results.every(({ status }) => status === 'accepted'));
          if (iteration === 0) replay = events;
          samples.acknowledgmentMs.push(result.elapsed);
          const sample = await sampleBacklog(db);
          for (const [key, value] of Object.entries(sample)) peak[key] = Math.max(peak[key] ?? 0, value);
        }
      } catch (error) { runtimeError ??= error; }
      finally { sending = false; await Promise.all(active); }
      if (runtimeError) throw runtimeError;
      const pipelineMs = performance.now() - started;
      const where = { endpointId: endpoint.id };
      assert.equal(await db.event.count({ where }), 520);
      assert.equal(await db.detectionJob.count({ where }), profile.rules ? 520 : 0);
      if (profile.name === 'schedule-only') {
        // Clear the deliberate backlog before the next profile can claim work.
        const { workerFixture, drain } = require('./detectionWorkload.fixture.cjs');
        const cleanup = workerFixture(db, 2);
        try { report('schedule-only-drain', await drain(db)); } finally { await cleanup.stop(); }
      }
      if (profile.workers) assert.equal(completed, 500);
      const counts = profile.rules ? await reconcile(db, [endpoint.id], 520) : null;
      if (profile.alerts) {
        const alert = await db.alert.findFirstOrThrow({ where });
        await db.alert.update({ where: { id: alert.id }, data: { status: 'ACKNOWLEDGED' } });
        for (let iteration = 0; iteration < 5; iteration++) {
          const duplicate = await post('/api/agent/events/batch', { events: replay }, credential.agentToken);
          assert.equal(duplicate.status, 200);
          assert.ok(duplicate.body.data.results.every(({ status }) => status === 'duplicate'));
        }
        const changed = { ...replay[0], occurredAt: new Date(Date.now() - 10000).toISOString() };
        const conflict = await post('/api/agent/events/batch', { events: [changed] }, credential.agentToken);
        assert.equal(conflict.status, 200);
        assert.equal(conflict.body.data.results[0].status, 'rejected');
        assert.equal(conflict.body.data.results[0].reason, 'IDENTITY_CONFLICT');
        assert.equal((await db.alert.findUniqueOrThrow({ where: { id: alert.id } })).status, 'ACKNOWLEDGED');
        assert.equal(await db.alert.count({ where }), counts.alerts);
        assert.equal(await db.detection.count({ where }), counts.detections);
        assert.equal(await db.detectionJob.count({ where }), 520);
        assert.equal(await db.event.count({ where }), 520);
        report('matrix-replay', { duplicates: 100, conflicts: 1, alertStatus: 'ACKNOWLEDGED' });
      }
      const used = process.cpuUsage(cpu);
      report('matrix-profile', { ...profile, warmup: 20, offered: 500, accepted: 500, completed, counts, activationMs, pipelineMs,
        achievedEventsPerSecond: 500000 / pipelineMs, cpuMs: (used.user + used.system) / 1000, rss: process.memoryUsage().rss,
        peak, ...Object.fromEntries(Object.entries(samples).map(([key, values]) => [key, stats(values)])) });
    }
  } finally { await closeHttp(server); await db.$disconnect(); }
};

run().catch((error) => { console.error(error.message); process.exitCode = 1; });
