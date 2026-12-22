const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, readFile, readdir, realpath, rm, stat } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { openFixtures, prismaMigrate } = require('./disposableDatabase');
const { closeHttp, configureFixture, issueAgentFixture, loopbackServer } = require('./httpFixture');
const fixtures = Object.values(require('./fixtures/telemetry-v1.json'));
const categories = fixtures.map(({ category }) => category);
const bin = path.resolve(__dirname, '../../agent.tests/bin/Release/net8.0-windows/Guardian.Agent.EnrollmentTests.dll');
const shortened = process.env.GUARDIAN_TELEMETRY_PROFILE === 'short';
const investigation = process.env.GUARDIAN_TELEMETRY_PROFILE === 'investigation';
const soak = investigation || process.env.GUARDIAN_TELEMETRY_PROFILE === 'soak';
const soakMinutes = Number(process.env.GUARDIAN_TELEMETRY_SOAK_MINUTES ?? 15);
assert.ok(Number.isInteger(soakMinutes) && soakMinutes >= 3 && soakMinutes <= 15, 'Use a bounded 3–15 minute soak');
const detection = process.env.GUARDIAN_DETECTION_WORKLOAD === '1';
const loadDetection = require('./detectionWorkload.fixture.cjs');
const reliability = process.env.GUARDIAN_TELEMETRY_WORKLOAD === 'reliability';
const report = (phase, values) => console.log(JSON.stringify({ phase, ...values }));
const total = (values) => values.reduce((sum, value) => sum + value, 0);
const exec = promisify(execFile);
const stats = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return { n: sorted.length, min: sorted[0], median: sorted[Math.floor(sorted.length / 2)],
    ...(sorted.length >= 100 && { p95: sorted[Math.ceil(sorted.length * 0.95) - 1] }), max: sorted.at(-1) };
};
const wait = async (label, condition, limit = 90000) => {
  const start = performance.now();
  while (performance.now() - start < limit) {
    if (await condition()) return performance.now() - start;
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${label}`);
};

const run = async () => {
  const [url] = await openFixtures(['GUARDIAN_PERFORMANCE_TEST_DATABASE_URL']);
  prismaMigrate('deploy', url);
  let analyst, correlationWorker, caseId;
  if (investigation) {
    const setup = new (require('@prisma/client').PrismaClient)({ datasourceUrl: url });
    try {
      const password = randomUUID();
      const email = randomUUID() + '@example.test';
      const user = await setup.user.create({ data: { email, passwordHash: await require('bcrypt').hash(password, 10) } });
      analyst = { user, email, password };
      const version = await require('../src/services/crossFamilyCorrelationRules').registerCrossFamilyRule(setup, 'process-security-start');
      Object.assign(process.env, { CORRELATION_SCHEDULING_ENABLED: 'true',
        CORRELATION_OWNER_VERSIONS: user.id + ':' + version.id, CORRELATION_SETTLE_MS: '250' });
    } finally { await setup.$disconnect(); }
  }
  configureFixture(url, { AGENT_ACCESS_SECONDS: '30', DETECTION_SCHEDULING_ENABLED: detection ? 'true' : 'false' });
  let app;
  const frontend = require('express')();
  const dist = path.resolve(__dirname, '../../frontend/dist');
  frontend.use(require('express').static(dist));
  frontend.get(['/login', '/events/security', '/detections', '/alerts'], (_, res) => res.sendFile(path.join(dist, 'index.html')));
  const root = await mkdtemp(path.join(os.tmpdir(), 'guardian-perf-'));
  const spool = path.join(root, 'telemetry');
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  let backendBlocked = false;
  let seenRenewals = 0;
  let batchFailures = 0;
  let batchSuccesses = 0;
  const batchTimes = [];
  let detectionWorkers;
  let workloadFailed = false;
  const { server, base } = await loopbackServer((req, res) => {
    if (req.url === '/api/agent/events/batch' && backendBlocked) { req.socket.destroy(); return; }
    if (req.url === '/api/agent/credentials/refresh') res.once('finish', () => { if (res.statusCode === 200) seenRenewals++; });
    const received = performance.now();
    if (req.url === '/api/agent/events/batch') res.once('finish', () => {
      if (res.statusCode >= 500) batchFailures++;
      if (res.statusCode === 200) { batchSuccesses++; batchTimes.push(performance.now() - received); }
    });
    (req.url.startsWith('/api/') ? app : frontend)(req, res);
  });
  process.env.WS_ALLOWED_ORIGINS = base;
  app = require('../src/app');
  const db = require('../src/config/prisma');
  const sockets = detection && !reliability ? require('../src/websocket').initializeWebSocketServer(server) : null;
  let agent;
  const stop = async (abrupt = false) => {
    if (!agent) return;
    const { child, exited } = agent;
    agent = undefined;
    if (abrupt) child.kill();
    else child.stdin.end();
    const outcome = await Promise.race([exited, delay(10000, null, { ref: false })]);
    if (!outcome) { child.kill(); await exited; throw new Error('Fixture agent cleanup exceeded its deadline'); }
    if (!abrupt) assert.equal(outcome[0], 0);
  };
  const next = async () => {
    let timer;
    try {
      const response = await Promise.race([agent.lines.next(), agent.exited.then(() => { throw new Error('Fixture worker exited'); }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Fixture workload deadline exceeded')), 150000); })]);
      assert.equal(response.done, false);
      return JSON.parse(response.value);
    } finally { clearTimeout(timer); }
  };
  const start = async (credentials) => {
    const child = spawn('dotnet', [bin, '--telemetry-workload'], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    child.stdin.on('error', () => {});
    agent = { child, exited: once(child, 'exit'), lines: createInterface({ input: child.stdout })[Symbol.asyncIterator]() };
    child.stdin.write(JSON.stringify({ backend: base, storage: root, credentials }) + '\n');
    const ready = await next();
    assert.equal(ready.ready, true);
    if (credentials) assert.deepEqual(ready.capacity, [8, 24]);
    return ready;
  };
  const command = async (op, count, rate) => {
    agent.child.stdin.write(JSON.stringify({ op, count, rate }) + '\n');
    return next();
  };
  const spoolEntries = async () => (await readdir(spool)).filter((name) => /^[0-9a-f]{32}\.evt$/i.test(name));
  const request = (route, token, payload) => fetch(base + route, {
    method: payload ? 'POST' : 'GET', signal: AbortSignal.timeout(15000),
    headers: { ...(token && { authorization: `Bearer ${token}` }), 'content-type': 'application/json' },
    ...(payload && { body: JSON.stringify(payload) }),
  });
  try {
    const account = async () => {
      const email = `${randomUUID()}@example.test`;
      const password = 'Synthetic workload password 2026';
      const response = await request('/api/auth/register', null,
        { email, password });
      assert.equal(response.status, 201);
      return { ...(await response.json()).data, email, password };
    };
    const signIn = async ({ email, password }) => {
      const response = await request('/api/auth/login', null, { email, password });
      assert.equal(response.status, 200);
      return (await response.json()).data.tokens.accessToken;
    };
    const [owner, foreign] = await Promise.all([analyst ?? account(), account()]);
    const endpoint = await db.endpoint.create({ data: { ownerId: owner.user.id, agentId: randomUUID(), deviceUuid: randomUUID(),
      hostname: 'workload-fixture', osName: 'Windows fixture', architecture: 'X64', username: 'fixture', agentVersion: '1' } });
    const credentials = { ...await issueAgentFixture(db, endpoint), registeredAtUtc: new Date().toISOString() };
    const where = { endpointId: endpoint.id };
    const rows = () => db.event.findMany({ where, select: { producerEventId: true, category: true, createdAt: true, occurredAt: true } });
    let secondary, activateOwner, secondaryEvents = 0;
    if (detection) {
      secondary = await loadDetection.secondaryEndpoint(db, foreign.user.id);
      activateOwner = await loadDetection.createPolicyFixture(owner.user.id, 11, true);
      const activateForeign = await loadDetection.createPolicyFixture(foreign.user.id, 1, false);
      await activateOwner();
      await activateForeign();
      detectionWorkers = loadDetection.workerFixture(db, 2);
      if (investigation) correlationWorker = require('../src/services/correlationWorker.service').startCorrelationWorker({
        db, logger: { info() {}, warn() {} }, config: { enabled: true, concurrency: 2, pollMs: 100, leaseMs: 30000 },
      });
    }
    await start(credentials);
    const beginIdle = await command('snapshot');
    const idleStart = performance.now();
    const idleCpu = process.cpuUsage();
    await delay(shortened ? 5000 : 10000);
    const endIdle = await command('snapshot');
    report('idle', { durationMs: performance.now() - idleStart, agentCpuMs: endIdle.cpuMs - beginIdle.cpuMs,
      backendCpuMs: total(Object.values(process.cpuUsage(idleCpu))) / 1000, agent: endIdle, backend: process.memoryUsage(),
      logicalCpu: os.cpus().length, cpuModel: os.cpus()[0].model, memoryBytes: os.totalmem(), node: process.version,
      os: os.release(), postgres: (await db.$queryRaw`SELECT current_setting('server_version') AS version`)[0].version });

    if (reliability) {
      assert.ok(!detection || process.env.GUARDIAN_PERF_RESTART_DIR,
        'Detection reliability requires an explicitly disposable restart cluster');
      backendBlocked = true;
      const submitted = await command('produce', 24, 0);
      assert.equal(total(submitted.accepted), 24);
      await wait('protected records', async () => (await spoolEntries()).length === 24);
      assert.equal(await db.event.count({ where }), 0);
      const pending = await spoolEntries();
      const protectedBytes = total(await Promise.all(pending.map(async (name) => (await stat(path.join(spool, name))).size)));
      await stop(true);
      await start();
      assert.deepEqual(new Set(await spoolEntries()), new Set(pending));
      backendBlocked = false;
      const drainMs = await wait('post-crash database reconciliation', async () => (await spoolEntries()).length === 0
        && await db.event.count({ where }) === 24);
      const saved = await rows();
      assert.deepEqual(new Set(saved.map(({ producerEventId }) => producerEventId.replaceAll('-', '') + '.evt')), new Set(pending));
      const byFamily = Object.fromEntries(categories.map((category) => [category, saved.filter((row) => row.category === category).length]));
      assert.ok(Object.values(byFamily).every((count) => count === 6));
      report('abrupt-worker-exit', { durable: 24, protectedBytes, acknowledged: 24, pending: 0, byFamily, drainMs });
      if (process.env.GUARDIAN_PERF_RESTART_DIR) {
        const cluster = await realpath(process.env.GUARDIAN_PERF_RESTART_DIR);
        assert.equal(path.dirname(cluster).toLowerCase(), (await realpath(os.tmpdir())).toLowerCase());
        assert.match(path.basename(cluster), /^guardian-[a-z0-9-]+-pg-[a-f0-9-]{36}$/);
        const port = Number(new URL(url).port);
        const [, directory, , listeningPort] = (await readFile(path.join(cluster, 'postmaster.pid'), 'utf8')).split(/\r?\n/);
        assert.equal((await realpath(directory)).toLowerCase(), cluster.toLowerCase());
        assert.equal(Number(listeningPort), port);
        const pgCtl = process.env.GUARDIAN_PERF_PG_CTL;
        assert.equal(path.basename(pgCtl ?? '').toLowerCase(), 'pg_ctl.exe');
        let frozen;
        const detectionQueue = detection && require('../src/services/detectionQueue.service');
        if (detection) {
          await loadDetection.drain(db);
          await detectionWorkers.stop();
          const response = await request('/api/agent/events/batch', secondary.credential.agentToken, { events: loadDetection.freshEvents(1) });
          assert.equal(response.status, 200);
          assert.equal((await response.json()).data.results[0].status, 'accepted');
          secondaryEvents++;
          const [job] = await detectionQueue.claim(db, 1, 3000);
          assert.ok(job);
          const plan = await require('../src/services/detectionWorker.service').evaluateJob(db, job);
          assert.equal(plan.failure, undefined);
          frozen = { job, plan };
        }
        const before = batchSuccesses;
        const previousFailures = batchFailures;
        const start = performance.now();
        await exec(pgCtl, ['-D', cluster, '-m', 'fast', '-w', 'stop'], { timeout: 30000, windowsHide: true });
        let pendingIds;
        try {
          if (frozen) {
            await assert.rejects(detectionQueue.claim(db, 1, 3000));
            await assert.rejects(detectionQueue.complete(db, frozen.job, frozen.plan));
          }
          const produced = await command('produce', 16, 0);
          assert.equal(total(produced.accepted), 16);
          await wait('database outage retained pending events', async () => batchFailures > previousFailures
            && (await spoolEntries()).length === 16);
          assert.equal(batchSuccesses, before);
          pendingIds = await spoolEntries();
        } finally {
          await exec(pgCtl, ['-D', cluster, '-l', path.join(cluster, 'server.log'), '-o', `-h 127.0.0.1 -p ${port}`, '-w', 'start'],
            { timeout: 30000, windowsHide: true });
        }
        const outageMs = performance.now() - start;
        if (frozen) {
          assert.equal(await db.detection.count({ where: { eventId: frozen.job.eventId } }), 0);
          assert.equal(await db.alert.count({ where: { sourceEventId: frozen.job.eventId } }), 0);
          detectionWorkers = loadDetection.workerFixture(db, 2);
        }
        const restoredMs = await wait('database restart drain', async () => (await spoolEntries()).length === 0
          && await db.event.count({ where }) === 40);
        const persistedIds = new Set((await rows()).map(({ producerEventId }) => producerEventId.replaceAll('-', '') + '.evt'));
        assert.ok(pendingIds.every((id) => persistedIds.has(id)));
        if (frozen) {
          const recovered = await loadDetection.drain(db);
          assert.equal(await detectionQueue.complete(db, frozen.job, frozen.plan), 'STALE');
          const job = await db.detectionJob.findUniqueOrThrow({ where: { id: frozen.job.id } });
          assert.equal(job.status, 'COMPLETED');
          assert.equal(job.attempts, 2);
          report('detection-database-recovery', { ...recovered, attempts: job.attempts, staleCompletion: 'STALE' });
        }
        report('database-restart', { outageMs, restoredMs, retained: 16, failedBatches: batchFailures - previousFailures,
          prematureSuccess: 0, persistedAfter: 40, pendingAfter: 0 });
      } else report('database-restart', { skipped: 'Explicit disposable cluster configuration was not provided' });
    } else {
      const settings = soak ? Array.from({ length: soakMinutes }, () => [5, 60])
        : shortened ? [[5, 10], [25, 12], [100, 12]] : [[5, 60], [25, 120], [100, 120]];
      let previous = new Set();
      let windowNumber = 0;
      for (const [rate, seconds] of soak ? settings : [...settings, [0, 0]]) {
        const count = rate === 0 ? 500 : rate * seconds;
        const before = await command('snapshot');
        const firstBatch = batchTimes.length;
        windowNumber++;
        const peakJobs = {};
        let activeSample;
        const cpu = process.cpuUsage();
        loop.reset();
        const startTime = performance.now();
        let peakSpoolRecords = 0;
        const sample = setInterval(() => spoolEntries().then((entries) => {
          peakSpoolRecords = Math.max(peakSpoolRecords, entries.length);
        }).catch(() => {}), 1000);
        const workerSample = detection && setInterval(() => {
          if (activeSample) return;
          activeSample = loadDetection.sampleBacklog(db).then((sample) => {
            for (const [key, value] of Object.entries(sample)) peakJobs[key] = Math.max(peakJobs[key] ?? 0, value);
          }).finally(() => { activeSample = undefined; });
          activeSample.catch(() => {});
        }, 1000);
        let produced, drainMs;
        try {
          const producing = command('produce', count, rate);
          producing.catch(() => {});
          if (detection) {
            const token = await signIn(owner);
            if (investigation) {
              if (!caseId) {
                const created = await request('/api/cases', token, { endpointId: endpoint.id, requestId: randomUUID(), title: 'Soak fixture' });
                assert.equal(created.status, 201);
                caseId = (await created.json()).data.case.id;
              }
              const route = '/api/cases/' + caseId;
              const alert = await db.alert.findFirst({ where, orderBy: { createdAt: 'desc' } });
              if (alert) {
                const current = await db.investigationCase.findUniqueOrThrow({ where: { id: caseId } });
                const linked = await request(route + '/findings', token, { requestId: randomUUID(),
                  expectedRevision: current.revision, kind: 'ALERT', findingId: alert.id });
                assert.ok([200, 201].includes(linked.status), 'Case link ' + linked.status);
              }
              for (const path of [route, route + '/timeline', '/api/endpoints/' + endpoint.id + '/timeline']) {
                const response = await request(path, token);
                assert.equal(response.status, 200);
                await response.json();
              }
              assert.equal((await request(route, await signIn(foreign))).status, 404);
            }
            const secondaryAccess = await request('/api/agent/credentials/refresh', null, {
              endpointId: secondary.endpoint.id, agentId: secondary.endpoint.agentId,
              renewableCredential: secondary.credential.renewableCredential,
            });
            assert.equal(secondaryAccess.status, 200, 'Secondary fixture credential renewal');
            secondary.credential = (await secondaryAccess.json()).data;
            const [dashboard, sent] = await Promise.all([
              request('/api/detections/overview?days=1', token),
              request('/api/agent/events/batch', secondary.credential.agentToken, { events: loadDetection.freshEvents(4) }),
            ]);
            assert.equal(dashboard.status, 200, 'Fixture Detection overview request');
            assert.equal(sent.status, 200, 'Secondary owner batch request');
            assert.ok((await sent.json()).data.results.every(({ status }) => status === 'accepted'));
            secondaryEvents += 4;
            if (windowNumber === 2) report('policy-activation', { activationMs: (await activateOwner()).activationMs });
          }
          produced = await producing;
          drainMs = await wait('profile drain', async () => {
            const state = await command('snapshot');
            return state.queue === 0 && state.durable - before.durable + state.dropped - before.dropped
              + state.storageFailures - before.storageFailures === count
              && state.accepted - before.accepted + state.duplicates - before.duplicates === state.durable - before.durable;
          });
        } finally { clearInterval(sample); clearInterval(workerSample); await activeSample; }
        if (detection) report('detection-window', { rate, windowNumber, peakJobs,
          httpBatchMs: loadDetection.stats(batchTimes.slice(firstBatch)), ...(await loadDetection.drain(db)) });
        const admitted = total(produced.accepted);
        assert.equal(admitted + total(produced.rejected), count);
        const state = await command('snapshot');
        const persisted = (await rows()).filter(({ producerEventId }) => !previous.has(producerEventId));
        assert.equal(persisted.length, state.durable - before.durable);
        assert.equal(state.storageFailures - before.storageFailures, 0);
        assert.equal((await spoolEntries()).length, 0);
        const byFamily = Object.fromEntries(categories.map((category, index) => {
          const durable = persisted.filter((row) => row.category === category).length;
          assert.ok(durable <= produced.accepted[index]);
          return [category, { submitted: produced.accepted[index], queueRejected: produced.rejected[index],
            spoolRejected: produced.accepted[index] - durable, durable, persisted: durable }];
        }));
        previous = new Set([...previous, ...persisted.map(({ producerEventId }) => producerEventId)]);
        report('agent-profile', { rate, count, durationMs: performance.now() - startTime, drainMs, generatedMs: produced.durationMs,
          peakQueue: produced.peakQueue, peakSpoolRecords, backendCpuMs: total(Object.values(process.cpuUsage(cpu))) / 1000,
          backend: process.memoryUsage(), loopMaxMs: loop.max / 1e6,
          agentCpuMs: state.cpuMs - before.cpuMs, agent: state, byFamily,
          e2eLatencyMs: stats(persisted.map(({ createdAt, occurredAt }) => createdAt - occurredAt)) });
      }
      assert.ok(seenRenewals > 0);
      await stop();
      if (!detection) {
        const apiEndpoint = await db.endpoint.create({ data: { ownerId: owner.user.id, agentId: randomUUID(), deviceUuid: randomUUID(),
          hostname: 'backend-load-fixture', osName: 'Windows fixture', architecture: 'X64', username: 'fixture', agentVersion: '1' } });
        const back = await issueAgentFixture(db, apiEndpoint);
        for (const size of [1, 10, 50, 100]) {
          const times = [];
          for (let iteration = 0; iteration < 10; iteration++) {
            const events = Array.from({ length: size }, (_, i) => ({
              ...fixtures[i % fixtures.length], eventId: randomUUID(), occurredAt: new Date().toISOString(),
            }));
            const start = performance.now();
            const response = await request(size === 1 ? '/api/agent/events' : '/api/agent/events/batch', back.agentToken,
              size === 1 ? events[0] : { events });
            assert.equal(response.status, size === 1 ? 201 : 200);
            const { data } = await response.json();
            if (size > 1) assert.ok(data.results.length === size && data.results.every(({ status }) => status === 'accepted'));
            times.push(performance.now() - start);
          }
          report('backend-ingest', { size, eventsPerSecond: size * times.length * 1000 / total(times), latencyMs: stats(times) });
        }
      }
    }
    if (detection) {
      await loadDetection.drain(db);
      const counts = await loadDetection.reconcile(db, [endpoint.id, secondary.endpoint.id], await db.event.count({ where }) + secondaryEvents);
      assert.equal(await db.event.count({ where: { endpointId: secondary.endpoint.id } }), secondaryEvents);
      assert.equal(await db.alert.count({ where: { endpointId: secondary.endpoint.id } }), 0);
      assert.ok(counts.detections > 0 && counts.alerts > 0);
      report('detection-workers', detectionWorkers.metrics);
      if (investigation) {
        await wait('correlation drain', async () => !(await db.correlationJob.count({ where: { status: { not: 'COMPLETED' } } })));
        const jobs = await db.correlationJob.count({ where });
        const anchors = await db.event.count({ where: { ...where, eventType: 'PROCESS_STARTED' } });
        assert.ok(anchors > 0);
        assert.equal(await db.correlationJob.count({ where: { ...where, generation: 0 } }), anchors);
        assert.equal(await db.correlationJob.count(), jobs);
        const findings = await db.correlationFinding.count({ where });
        const [duplicates] = await db.$queryRaw`SELECT count(*)::int AS n FROM (
          SELECT 1 FROM "CorrelationFinding" GROUP BY "ruleVersionId","endpointId","firstEventId","secondEventId" HAVING count(*)>1
        ) d`;
        assert.equal(duplicates.n, 0);
        report('correlation-drain', { jobs, anchors, findings, retries: await db.correlationJob.count({ where: { attempts: { gt: 1 } } }),
          links: await db.caseFinding.count(), secondaryEvents, counts });
      }
    }
    const [ownerToken, foreignToken] = await Promise.all([signIn(owner), signIn(foreign)]);
    const foreignQuery = await request(`/api/events?endpointId=${endpoint.id}`, foreignToken);
    assert.equal(foreignQuery.status, 200);
    assert.equal((await foreignQuery.json()).data.pagination.total, 0);
    if (detection) {
      const finding = await db.detection.findFirstOrThrow({ where, select: { id: true } });
      const alert = await db.alert.findFirstOrThrow({ where, select: { id: true } });
      for (const noun of ['detections', 'alerts']) {
        const result = await request('/api/' + noun + '?endpointId=' + endpoint.id, foreignToken);
        assert.equal(result.status, 200);
        assert.equal((await result.json()).data.pagination.total, 0);
      }
      for (const [route, label] of [
        ['/api/detections', 'detections'], ['/api/alerts', 'alerts'],
        ['/api/detections/' + finding.id, 'detection detail'], ['/api/alerts/' + alert.id, 'alert detail'],
        ['/api/detections/overview?days=1', 'overview'],
      ]) {
        const samples = [];
        for (let i = 0; i < 25; i++) {
          const started = performance.now();
          const response = await request(route, ownerToken);
          assert.equal(response.status, 200);
          await response.json();
          samples.push(performance.now() - started);
        }
        report('investigation-query', { route: label, latencyMs: loadDetection.stats(samples) });
      }
    }
    for (const route of ['/api/events', `/api/endpoints/${endpoint.id}/events`,
      '/api/events?category=WINDOWS_SECURITY&eventVersion=2&page=1&limit=25',
      '/api/events?category=NETWORK&protocol=UDP&page=2&limit=25']) {
      const times = [];
      for (let i = 0; i < 10; i++) {
        const start = performance.now();
        const response = await request(route, ownerToken);
        assert.equal(response.status, 200);
        await response.json();
        times.push(performance.now() - start);
      }
      report('event-query', { route: route.replace(endpoint.id, ':id'), latencyMs: stats(times) });
    }
    const [plan] = await db.$queryRaw`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT e.id FROM "Event" e JOIN "Endpoint" p ON p.id = e."endpointId"
      WHERE p."ownerId" = ${owner.user.id}::uuid AND e.category = 'NETWORK' AND e.payload ->> 'protocol' = 'UDP'
      ORDER BY e."occurredAt" DESC, e.id DESC LIMIT 25
    `;
    const summary = plan['QUERY PLAN'][0];
    const nodes = (node) => [node['Node Type'], ...(node.Plans ?? []).flatMap(nodes)];
    report('query-plan', { nodes: nodes(summary.Plan), executionMs: summary['Execution Time'],
      sharedHits: summary.Plan['Shared Hit Blocks'], sharedReads: summary.Plan['Shared Read Blocks'] });
    const [footprint] = await db.$queryRaw`
      SELECT (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database())::int AS connections,
        pg_database_size(current_database())::float8 AS bytes
    `;
    report('database-footprint', footprint);
    if (!reliability) {
      const { chromium } = require('../../frontend/node_modules/playwright');
      const browser = await chromium.launch(process.env.GUARDIAN_CHROMIUM_CHANNEL ? { channel: process.env.GUARDIAN_CHROMIUM_CHANNEL } : {});
      try {
        const page = await browser.newPage();
        page.setDefaultTimeout(15000);
        await page.goto(base + '/login');
        await page.getByLabel('Email address').fill(owner.email);
        await page.getByLabel('Password').fill(owner.password);
        await page.getByRole('button', { name: 'Sign in' }).click();
        await page.getByRole('link', { name: 'Security events' }).waitFor();
        let requests = 0;
        page.on('request', (item) => { if (new URL(item.url()).pathname === '/api/events') requests++; });
        const started = performance.now();
        await page.getByRole('link', { name: 'Security events' }).click();
        const table = page.getByRole('table');
        await table.getByText('Process creation audit', { exact: true }).first().waitFor();
        const rowsMs = performance.now() - started;
        assert.ok(await table.locator('tbody tr').count() <= 25);
        const detailStarted = performance.now();
        await table.locator('summary').first().click();
        await table.locator('details[open]').getByText('Windows record ID', { exact: true }).waitFor();
        const detailsMs = performance.now() - detailStarted;
        const nextStarted = performance.now();
        await page.getByRole('button', { name: 'Next' }).click();
        await page.getByText(/^Page 2 of /).waitFor();
        const nextMs = performance.now() - nextStarted;
        const beforeRefresh = requests;
        const refreshed = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/events');
        await page.getByRole('button', { name: 'Refresh' }).click();
        await refreshed;
        await table.waitFor();
        await delay(1000);
        assert.equal(requests - beforeRefresh, 1);
        report('chromium', { rowsMs, detailsMs, nextMs, requests, refreshRequests: requests - beforeRefresh });
        if (detection) {
          let listingRequests = 0;
          page.on('request', (item) => {
            if (new URL(item.url()).pathname === '/api/detections') listingRequests++;
          });
          const first = performance.now();
          await page.getByRole('link', { name: 'Detections', exact: true }).click();
          const detectionList = page.getByRole('region', { name: 'Detection list' });
          const detectionTable = detectionList.getByRole('table');
          await detectionTable.locator('tbody tr').first().waitFor();
          const renderingMs = performance.now() - first;
          assert.ok(await detectionTable.locator('tbody tr').count() <= 25);
          const detail = performance.now();
          await detectionTable.locator('tbody tr').first().getByRole('button').first().click();
          await page.getByRole('table', { name: 'Condition evidence' }).waitFor();
          const evidenceMs = performance.now() - detail;
          await page.getByLabel('Rows per page').fill('2');
          const filtered = page.waitForResponse((response) => {
            const target = new URL(response.url());
            return target.pathname === '/api/detections' && target.searchParams.get('limit') === '2';
          });
          const filter = performance.now();
          await page.getByRole('button', { name: 'Apply filters' }).click();
          assert.equal((await filtered).status(), 200);
          await page.waitForFunction(() => document.querySelectorAll('[aria-label="Detection list"] tbody tr').length === 2);
          report('investigation-chromium', { renderingMs, evidenceMs, filterMs: performance.now() - filter, listingRequests });
          await page.getByRole('link', { name: 'Alerts', exact: true }).click();
          await page.getByText('Realtime connected', { exact: true }).waitFor();
          const alertList = page.getByRole('region', { name: 'Alert list' }).getByRole('table');
          await alertList.locator('tbody tr').first().waitFor();
          const probe = await loadDetection.secondaryEndpoint(db, owner.user.id);
          let alertRequests = 0;
          page.on('request', (item) => { if (new URL(item.url()).pathname === '/api/alerts') alertRequests++; });
          const beforeProbe = performance.now();
          const sent = await request('/api/agent/events/batch', probe.credential.agentToken, { events: loadDetection.freshEvents(4) });
          assert.equal(sent.status, 200);
          assert.ok((await sent.json()).data.results.every(({ status }) => status === 'accepted'));
          const probeRows = alertList.locator('tbody tr').filter({ hasText: probe.endpoint.hostname });
          await probeRows.nth(2).waitFor();
          const visibleAt = Date.now();
          const latest = await db.alert.findFirstOrThrow({ where: { endpointId: probe.endpoint.id }, orderBy: { createdAt: 'desc' } });
          await loadDetection.drain(db);
          const probeCounts = await loadDetection.reconcile(db, [probe.endpoint.id], 4);
          assert.equal(probeCounts.alerts, 3);
          assert.ok(alertRequests >= 1 && alertRequests <= 4);
          report('live-alert-chromium', { visibleMs: performance.now() - beforeProbe,
            commitToVisibleMs: visibleAt - latest.createdAt, listRequests: alertRequests, probeCounts });
        }
      } finally { await browser.close(); }
    }
    report('complete', { persisted: await db.event.count({ where }), renewals: seenRenewals });
  } catch (error) {
    workloadFailed = true;
    throw error;
  } finally {
    loop.disable();
    await correlationWorker?.stop();
    await detectionWorkers?.stop();
    sockets?.close();
    try { await stop(workloadFailed); } finally {
      await closeHttp(server);
      await db.$disconnect();
      const resolved = path.resolve(root);
      assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
      assert.ok(path.basename(resolved).startsWith('guardian-perf-'));
      await rm(resolved, { recursive: true, force: true });
    }
  }
};

run().catch((error) => { console.error(error.message); process.exitCode = 1; });
