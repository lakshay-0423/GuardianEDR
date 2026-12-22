const assert = require('node:assert/strict');
const { before, after, test } = require('node:test');
const { fork, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { realpath, readFile } = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { PrismaClient } = require('@prisma/client');
const { openFixtures, prismaMigrate } = require('./disposableDatabase');
const { configureFixture, issueAgentFixture, loopbackServer, closeHttp } = require('./httpFixture');
const { prepareCorrelationRule, registerCorrelationRule } = require('../src/services/correlationRule.service');
const { buildCrossFamilyRule, registerCrossFamilyRule } = require('../src/services/crossFamilyCorrelationRules');
const { prepareBuiltInRule } = require('../src/validations/detectionRule.validation');
const { definition } = require('./correlationEvaluator.fixture');
const fixtures = require('./fixtures/telemetry-v1.json');
const detectionDefinition = require('./detectionRule.fixture');
const queue = require('../src/services/correlationQueue.service');
const { evaluateJob, startCorrelationWorker, failureFor } = require('../src/services/correlationWorker.service');
const exec = promisify(execFile);
const children = new Set();
const logger = { info() {}, warn() {} };
let db, appDb, url, http, primary, secondary, version, newer;
let offset = 0;

const machine = async (owner) => {
  const endpoint = await db.endpoint.create({ data: {
    ownerId: owner.id, hostname: randomUUID(), agentId: randomUUID(), deviceUuid: randomUUID(),
    osName: 'Fixture', architecture: 'X64', username: 'fixture', agentVersion: '1',
  } });
  return { endpoint, token: (await issueAgentFixture(db, endpoint)).agentToken };
};
const owner = () => db.user.create({ data: { email: randomUUID() + '@example.test', passwordHash: 'fixture' } });
const pair = () => {
  offset += 60000;
  const sample = (kind, drift) => ({
    ...fixtures[kind], eventId: randomUUID(), occurredAt: new Date(Date.UTC(2025, 0, 2) + offset + drift).toISOString(),
  });
  return { anchor: sample('process', 0), candidate: sample('security', 500) };
};
const post = async (input, client = primary, discard = false) => {
  const response = await fetch(http.base + '/api/agent/events' + (input.events ? '/batch' : ''), {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + client.token },
    body: JSON.stringify(input), signal: AbortSignal.timeout(12000),
  });
  if (discard) {
    await response.body.cancel();
    return { status: response.status };
  }
  return { status: response.status, ...(await response.json()) };
};
const readJob = (input, client = primary) => db.correlationJob.findFirst({
  where: { endpointId: client.endpoint.id, anchor: { producerEventId: input.eventId } },
});
const accepted = async () => {
  const sample = pair();
  assert.equal((await post({ events: [sample.candidate, sample.anchor] })).status, 200);
  return sample;
};
const countFindings = (job) => db.correlationFinding.count({ where: { jobId: job.id } });
const until = async (action, timeout = 20000) => {
  const end = performance.now() + timeout;
  do {
    const value = await action();
    if (value) return value;
    await delay(40);
  } while (performance.now() < end);
  throw new Error('Fixture wait timed out');
};
const recover = async () => {
  const [job] = await until(async () => {
    await queue.recoverExpired(db, 8);
    const claimed = await queue.claim(db, 1, 8000);
    return claimed.length && claimed;
  });
  return job;
};
const crash = async (stage) => {
  const child = fork(require.resolve('./correlationScheduling.child'), [stage], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  children.add(child);
  const exited = once(child, 'exit');
  child.once('exit', () => children.delete(child));
  const [checkpoint] = await Promise.race([
    once(child, 'message', { signal: AbortSignal.timeout(12000) }),
    exited.then(([code]) => { throw new Error('Correlation fixture child exited at ' + stage + ' (' + code + ')'); }),
  ]);
  child.kill('SIGKILL');
  const [code, signal] = await exited;
  assert.ok(signal || code !== 0);
  return checkpoint;
};

before(async () => {
  [url] = await openFixtures(['GUARDIAN_CORRELATION_SCHEDULING_TEST_DATABASE_URL']);
  prismaMigrate('deploy', url);
  db = new PrismaClient({ datasourceUrl: url });
  const owned = await owner();
  const other = await owner();
  version = await registerCrossFamilyRule(db, 'process-security-start');
  newer = await registerCorrelationRule(db, { ...buildCrossFamilyRule('process-security-start'), version: 2, windowMs: 25 });
  configureFixture(url, {
    CORRELATION_SCHEDULING_ENABLED: 'true', CORRELATION_OWNER_VERSIONS: owned.id + ':' + version.id,
    CORRELATION_OWNER_PENDING_LIMIT: '100', CORRELATION_SETTLE_MS: '0', DETECTION_SCHEDULING_ENABLED: 'true',
  });
  appDb = require('../src/config/prisma');
  [primary, secondary] = await Promise.all([machine(owned), machine(other)]);
  const { key: detectionKey, ...prepared } = prepareBuiltInRule({ ...detectionDefinition(), sources: [fixtures.process.source] });
  const detectionRule = await db.detectionRule.create({ data: { key: detectionKey } });
  const detectionVersion = await db.detectionRuleVersion.create({ data: { ...prepared, ruleId: detectionRule.id } });
  const draft = await db.detectionPolicyRevision.create({ data: { revision: 1 } });
  await db.detectionPolicyRule.create({ data: {
    policyRevisionId: draft.id, ruleId: detectionRule.id, ruleVersionId: detectionVersion.id,
  } });
  await db.detectionPolicyRevision.update({ where: { id: draft.id }, data: { sealedAt: new Date() } });
  await db.detectionPolicyActivation.create({ data: { key: 'global', policyRevisionId: draft.id } });
  http = await loopbackServer(require('../src/app'));
});

after(async () => {
  await Promise.all([...children].map((child) => {
    const exited = once(child, 'exit'); child.kill('SIGKILL'); return exited;
  }));
  await closeHttp(http?.server);
  await Promise.all([db?.$disconnect(), appDb?.$disconnect()]);
});

test('Event, Detection job, and correlation job enqueue commit together and replay keeps the pin', async () => {
  const sample = pair();
  await db.$executeRaw`CREATE FUNCTION fixture_correlation_reject() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Synthetic correlation enqueue failure'; END $$`;
  await db.$executeRaw`CREATE TRIGGER fixture_correlation_reject BEFORE INSERT ON "CorrelationJob"
    FOR EACH ROW EXECUTE FUNCTION fixture_correlation_reject()`;
  try {
    assert.equal((await post({ events: [sample.candidate, sample.anchor] })).status, 500);
    assert.equal(await db.event.count(), 0);
    assert.equal(await db.detectionJob.count(), 0);
    assert.equal(await db.correlationJob.count(), 0);
  } finally {
    await db.$executeRaw`DROP TRIGGER fixture_correlation_reject ON "CorrelationJob"`;
    await db.$executeRaw`DROP FUNCTION fixture_correlation_reject()`;
  }
  const racing = await Promise.all([post(sample.anchor), post(sample.anchor)]);
  assert.deepEqual(racing.map(({ status }) => status).sort(), [200, 201]);
  assert.equal((await post(sample.candidate)).status, 201);
  assert.equal((await post(sample.anchor, secondary)).status, 201);
  assert.equal(await readJob(sample.anchor, secondary), null);
  const job = await readJob(sample.anchor);
  assert.equal(job.ruleVersionId, version.id);
  assert.equal(await db.detectionJob.count({ where: { eventId: job.anchorEventId } }), 1);
  const configured = require('../src/services/correlationScheduling.service');
  const pins = await configured.selectVersions(db, primary.endpoint.ownerId, {
    CORRELATION_SCHEDULING_ENABLED: true, CORRELATION_OWNER_VERSIONS: [[primary.endpoint.ownerId, newer.id]],
  });
  assert.equal(pins[0].id, newer.id);
  const claims = await Promise.all([queue.claim(db, 1, 10000), queue.claim(db, 1, 10000)]);
  assert.equal(claims.flat().length, 1);
  const [leased] = claims.flat();
  const plan = await evaluateJob(db, leased);
  assert.equal(plan.rule.id, version.id);
  assert.equal(plan.matches, 1);
  assert.equal(await queue.complete(db, leased, plan), 'COMPLETED');
  const finding = await db.correlationFinding.findFirstOrThrow({ where: { jobId: job.id } });
  assert.equal(finding.evidence.outcome, 'MATCH');
  assert.equal((await readJob(sample.anchor)).result.outcome, 'MATCH');
  assert.equal((await post(sample.anchor)).status, 200);
  assert.equal(await queue.complete(db, leased, plan), 'STALE');
  assert.deepEqual(await db.correlationFinding.findMany({ where: { jobId: leased.id } }), [finding]);
});

test('trusted registration is idempotent and leaves the unassigned network rule inactive', async () => {
  const registrations = await Promise.all(Array.from({ length: 3 }, () => registerCrossFamilyRule(db, 'process-network-sample')));
  const [network] = registrations;
  assert.ok(registrations.every(({ id }) => id === network.id));
  await assert.rejects(registerCorrelationRule(db, {
    ...buildCrossFamilyRule('process-network-sample'), investigationGuidance: 'Different guidance for an existing version.',
  }), /different content/);
  await assert.rejects(db.correlationRuleVersion.update({
    where: { id: network.id }, data: { investigationGuidance: 'Attempted historical edit.' },
  }), /immutable/);
  const sample = pair().anchor;
  assert.equal((await post(sample, secondary)).status, 201);
  assert.equal(await readJob(sample, secondary), null);
  assert.equal(await db.correlationJob.count({ where: { ruleVersionId: network.id } }), 0);
});

test('controlled worker crashes after claim, evaluation and commit preserve recoverability and identity', async () => {
  for (const stage of ['claim', 'evaluation', 'commit']) {
    const sample = await accepted();
    const { job, plan, status } = await crash(stage);
    assert.equal(job.id, (await readJob(sample.anchor)).id);
    if (stage === 'commit') {
      assert.equal(status, 'COMPLETED');
      const surviving = await db.correlationFinding.findFirstOrThrow({ where: { jobId: job.id } });
      assert.equal((await post(sample.anchor)).status, 200);
      assert.equal(await queue.complete(db, job, plan), 'STALE');
      assert.deepEqual(await db.correlationFinding.findMany({ where: { jobId: job.id } }), [surviving]);
      continue;
    }
    assert.equal(await countFindings(job), 0);
    const reclaimed = await recover();
    assert.equal(reclaimed.id, job.id);
    assert.equal(reclaimed.attempts, 2);
    assert.notEqual(reclaimed.leaseToken, job.leaseToken);
    const output = await evaluateJob(db, reclaimed);
    assert.equal(await queue.complete(db, job, plan ?? output), 'STALE');
    assert.equal(await queue.complete(db, reclaimed, output), 'COMPLETED');
    assert.equal(await countFindings(job), 1);
  }
});

test('reverse anchor jobs converge on one persisted canonical finding and unchanged evidence', async () => {
  const { key, row } = prepareCorrelationRule({
    ...definition, key: 'builtin.reverse-anchor-fixture', candidate: definition.anchor, relationship: 'SHARED_EXECUTABLE_NAME',
  });
  const rule = await db.correlationRule.create({ data: { key } });
  const pinned = await db.correlationRuleVersion.create({ data: { ...row, ruleId: rule.id } });
  const { anchor } = pair();
  const second = { ...anchor, eventId: randomUUID(), payload: { ...anchor.payload, processId: 123 } };
  assert.equal((await post({ events: [second, anchor] }, secondary)).status, 200);
  const endpointId = secondary.endpoint.id;
  const events = await db.event.findMany({ where: { endpointId, producerEventId: { in: [anchor.eventId, second.eventId] } } });
  await db.correlationJob.createMany({ data: events.map(({ id }) => ({
    ownerId: secondary.endpoint.ownerId, endpointId, anchorEventId: id, ruleVersionId: pinned.id,
  })) });
  const jobs = await queue.claim(db, 2, 10000);
  assert.equal(jobs.length, 2);
  assert.ok(jobs.every((job) => job.ruleVersionId === pinned.id));
  const plans = await Promise.all(jobs.map((job) => evaluateJob(db, job)));
  assert.deepEqual(await Promise.all(jobs.map((job, index) => queue.complete(db, job, plans[index]))),
    ['COMPLETED', 'COMPLETED']);
  const original = await db.correlationFinding.findFirstOrThrow({ where: { endpointId, ruleVersionId: pinned.id } });
  assert.equal(await queue.complete(db, jobs[1], plans[1]), 'STALE');
  assert.deepEqual(await db.correlationFinding.findMany({ where: { endpointId, ruleVersionId: pinned.id } }), [original]);
});

const recent = (pid, age = 15000, delta = 0) => {
  const { anchor, candidate } = pair();
  const time = Date.now() - age;
  return {
    anchor: { ...anchor, occurredAt: new Date(time).toISOString(), payload: { ...anchor.payload, processId: pid } },
    candidate: { ...candidate, occurredAt: new Date(time + delta).toISOString(), payload: { ...candidate.payload, processId: pid } },
  };
};

test('the same PID and basename across owners cannot complete an association', async () => {
  const { evaluateOwnedCorrelation } = require('../src/services/correlationCandidates.service');
  const sample = recent(58585, 10000, 250);
  const anchor = { ...sample.anchor, occurredAt: '2024-05-01T12:00:00.000Z' };
  const candidate = { ...sample.candidate, occurredAt: '2024-05-01T12:00:00.250Z' };
  const insert = (endpointId, wire) => {
    const { eventId, occurredAt, ...event } = wire;
    return db.event.create({ data: { ...event, endpointId, occurredAt: new Date(occurredAt), producerEventId: eventId } });
  };
  const ownedAnchor = await insert(primary.endpoint.id, anchor);
  await insert(secondary.endpoint.id, candidate);
  const input = { ownerId: primary.endpoint.ownerId, endpointId: primary.endpoint.id,
    anchorEventId: ownedAnchor.id, ruleVersionId: version.id };
  const scoped = await evaluateOwnedCorrelation(db, input);
  assert.equal(scoped.code, 'NO_ELIGIBLE_CANDIDATES');
  assert.deepEqual(scoped.evidence, []);
  assert.equal((await evaluateOwnedCorrelation(db, { ...input, ownerId: secondary.endpoint.ownerId })).code, 'ANCHOR_UNAVAILABLE');
});

const generations = (anchor) => db.correlationJob.findMany({
  where: { endpointId: primary.endpoint.id, anchor: { producerEventId: anchor.eventId } },
  orderBy: { generation: 'asc' },
});
const openOriginal = async (sample) => {
  const unrelated = { ...sample.candidate, eventId: randomUUID(), payload: { ...sample.candidate.payload, processId: 9999 } };
  assert.equal((await post({ events: [sample.anchor, unrelated] })).status, 200);
  const [job] = await queue.claim(db, 1, 10000);
  assert.equal(job?.id, (await generations(sample.anchor))[0].id);
  const plan = await evaluateJob(db, job);
  assert.equal(plan.outcome, 'NO_MATCH');
  return { job, plan };
};

test('reconciliation recovers an equal-time late candidate after lost acknowledgment and a worker crash', async () => {
  const sample = recent(5454);
  const { job, plan } = await openOriginal(sample);
  assert.equal(await queue.complete(db, job, plan), 'COMPLETED');
  const [original] = await generations(sample.anchor);
  assert.equal(original.result.outcome, 'NO_MATCH');

  assert.equal((await post(sample.candidate, secondary)).status, 201);
  assert.equal((await generations(sample.anchor)).length, 1);
  assert.equal((await post(sample.candidate, primary, true)).status, 201);
  assert.equal((await post(sample.candidate)).status, 200);
  const [unchanged, follow] = await generations(sample.anchor);
  assert.deepEqual(unchanged, original);
  assert.equal(follow.generation, 1);
  assert.equal(follow.ruleVersionId, original.ruleVersionId);
  const trigger = await db.event.findUniqueOrThrow({
    where: { endpointId_producerEventId: { endpointId: primary.endpoint.id, producerEventId: sample.candidate.eventId } },
  });
  assert.equal(follow.triggerEventId, trigger.id);

  const interrupted = await crash('evaluation');
  assert.equal(interrupted.job.id, follow.id);
  assert.equal(await countFindings(follow), 0);
  const reclaimed = await recover();
  assert.equal(reclaimed.id, follow.id);
  assert.equal(await queue.complete(db, interrupted.job, interrupted.plan), 'STALE');
  assert.equal(await queue.complete(db, reclaimed, await evaluateJob(db, reclaimed)), 'COMPLETED');
  const finding = await db.correlationFinding.findFirstOrThrow({ where: { jobId: follow.id } });
  assert.equal(finding.evidence.eventId, trigger.id);
  assert.equal(finding.evidence.deltaMs, 0);
  assert.equal((await post({ ...sample.candidate, eventId: randomUUID() })).status, 201);
  assert.equal((await generations(sample.anchor)).length, 2);
  assert.deepEqual(await db.correlationFinding.findUniqueOrThrow({ where: { id: finding.id } }), finding);
});

test('reconciliation fences a processing snapshot and rejects duplicate or foreign triggers', async () => {
  const sample = recent(5455, 14000, 2000);
  const { job, plan } = await openOriginal(sample);
  const outcomes = await Promise.all([post(sample.candidate), post(sample.candidate)]);
  assert.deepEqual(outcomes.map(({ status }) => status).sort(), [200, 201]);
  const [primaryJob, follow] = await generations(sample.anchor);
  assert.equal(primaryJob.status, 'PROCESSING');
  assert.equal(follow.generation, 1);
  const { id, ownerId, endpointId, anchorEventId, ruleVersionId, triggerEventId } = follow;
  await assert.rejects(db.correlationJob.create({
    data: { ownerId, endpointId, anchorEventId, ruleVersionId, generation: 1, triggerEventId },
  }), { code: 'P2002' });
  await assert.rejects(db.correlationJob.update({
    where: { id }, data: { triggerEventId: anchorEventId },
  }), /immutable/);
  const foreignTrigger = await db.event.findFirstOrThrow({ where: { endpointId: secondary.endpoint.id, category: 'WINDOWS_SECURITY' } });
  await assert.rejects(db.correlationJob.create({
    data: { ownerId, endpointId, anchorEventId, ruleVersionId, generation: 1, triggerEventId: foreignTrigger.id },
  }), /outside rule scope/);
  const [worker] = await queue.claim(db, 1, 10000);
  assert.equal(worker.id, follow.id);
  const replayPlan = await evaluateJob(db, worker);
  assert.equal(replayPlan.matches, 1);
  assert.deepEqual(await Promise.all([queue.complete(db, job, plan), queue.complete(db, worker, replayPlan)]),
    ['COMPLETED', 'COMPLETED']);
  assert.equal(await countFindings(primaryJob), 0);
  assert.equal(await countFindings(worker), 1);
});

test('reconciliation preserves out-of-horizon Events and avoids crossing a deployment pin change', async () => {
  const old = recent(5456, 125000);
  const { job, plan } = await openOriginal(old);
  assert.equal(await queue.complete(db, job, plan), 'COMPLETED');
  assert.equal((await post(old.candidate)).status, 201);
  assert.equal((await generations(old.anchor)).length, 1);

  const sample = recent(5457, 13000);
  const original = await openOriginal(sample);
  const configuration = require('../src/services/correlationScheduling.service');
  const config = { CORRELATION_SCHEDULING_ENABLED: true, CORRELATION_OWNER_VERSIONS: [[primary.endpoint.ownerId, newer.id]],
    CORRELATION_OWNER_PENDING_LIMIT: 100, CORRELATION_SETTLE_MS: 0 };
  await db.$transaction(async (tx) => {
    const { eventId, occurredAt, ...event } = sample.candidate;
    const inserted = await tx.event.create({ data: {
      ...event, occurredAt: new Date(occurredAt), producerEventId: eventId, endpointId: primary.endpoint.id,
    } });
    const versions = await configuration.selectVersions(tx, primary.endpoint.ownerId, config);
    const outcome = await configuration.enqueue(tx, {
      ownerId: primary.endpoint.ownerId, endpointId: primary.endpoint.id, events: [inserted], versions, config,
    });
    assert.equal(outcome.count, 0);
  });
  assert.equal((await generations(sample.anchor)).length, 1);
  const pinned = await evaluateJob(db, original.job);
  assert.equal(pinned.rule.id, version.id);
  assert.equal(pinned.matches, 1);
  assert.equal(await queue.complete(db, original.job, pinned), 'COMPLETED');
});

test('reconciliation adds a distinct overlapping pair without replacing an existing finding', async () => {
  const network = await registerCrossFamilyRule(db, 'process-network-sample');
  const { anchor } = recent(5458, 10000);
  const sample = (port) => ({
    ...fixtures.network, eventId: randomUUID(), occurredAt: anchor.occurredAt,
    payload: { ...fixtures.network.payload, localPort: port, processId: anchor.payload.processId, processName: 'fixture' },
  });
  const { endpoint: { id: endpointId, ownerId } } = secondary;
  assert.equal((await post({ events: [anchor, sample(5011)] }, secondary)).status, 200);
  const stored = await db.event.findUniqueOrThrow({ where: { endpointId_producerEventId: { endpointId, producerEventId: anchor.eventId } } });
  const data = { ownerId, endpointId, anchorEventId: stored.id, ruleVersionId: network.id };
  const initial = await db.correlationJob.create({ data });
  const [claimed] = await queue.claim(db, 1, 10000);
  assert.equal(claimed.id, initial.id);
  assert.equal(await queue.complete(db, claimed, await evaluateJob(db, claimed)), 'COMPLETED');
  const prior = await db.correlationFinding.findFirstOrThrow({ where: { jobId: initial.id } });
  const { eventId, occurredAt, ...wire } = sample(5012);
  await db.$transaction(async (tx) => {
    const inserted = await tx.event.create({ data: { ...wire, endpointId, producerEventId: eventId, occurredAt: new Date(occurredAt) } });
    const { enqueue } = require('../src/services/correlationScheduling.service');
    assert.equal((await enqueue(tx, { ownerId, endpointId, events: [inserted], versions: [network],
      config: { CORRELATION_OWNER_PENDING_LIMIT: 100, CORRELATION_SETTLE_MS: 0 } })).reconciled, 1);
  });
  const [follow] = await queue.claim(db, 1, 10000);
  assert.equal(follow.generation, 1);
  const plan = await evaluateJob(db, follow);
  assert.equal(plan.matches, 2);
  assert.equal(await queue.complete(db, follow, plan), 'COMPLETED');
  assert.deepEqual(await db.correlationFinding.findUniqueOrThrow({ where: { id: prior.id } }), prior);
  assert.equal(await countFindings(follow), 1);
  assert.equal((await db.correlationJob.findUniqueOrThrow({ where: { id: follow.id } })).result.newFindings, 1);
  assert.equal(await db.correlationFinding.count({ where: { endpointId, ruleVersionId: network.id } }), 2);
});

test('reconciliation reports saturation and commits only the bounded number of follow-ups', async () => {
  const { endpoint: { id: endpointId, ownerId } } = secondary;
  const { anchor, candidate } = recent(5459, 5000);
  const stored = await db.event.createManyAndReturn({
    data: Array.from({ length: 34 }, () => ({
      endpointId, producerEventId: randomUUID(), category: anchor.category, eventType: anchor.eventType,
      schemaVersion: anchor.schemaVersion, source: anchor.source, occurredAt: new Date(anchor.occurredAt), payload: anchor.payload,
    })),
    select: { id: true },
  });
  const ids = stored.map(({ id }) => id);
  await db.correlationJob.createMany({ data: ids.map((anchorEventId) => ({
    endpointId, ownerId, anchorEventId, ruleVersionId: version.id, status: 'COMPLETED', attempts: 1, finishedAt: new Date(),
  })) });
  const { eventId, occurredAt, ...wire } = candidate;
  const admission = await db.$transaction(async (tx) => {
    const inserted = await tx.event.create({ data: { ...wire, endpointId, producerEventId: eventId, occurredAt: new Date(occurredAt) } });
    const { enqueue } = require('../src/services/correlationScheduling.service');
    return enqueue(tx, { ownerId, endpointId, events: [inserted], versions: [version],
      config: { CORRELATION_OWNER_PENDING_LIMIT: 100, CORRELATION_SETTLE_MS: 0 } });
  });
  assert.deepEqual(admission, { count: 32, reconciled: 32, capped: true });
  assert.equal(await db.correlationJob.count({ where: { anchorEventId: { in: ids }, generation: 1 } }), 32);
  for (let index = 0; index < 2; index++) {
    for (const job of await queue.claim(db, 16, 10000)) await queue.fail(db, job, 'CANDIDATE_LIMIT', true);
  }
});

test('failed completion atomically rolls back evidence, and evaluation failures stay classified', async () => {
  const before = (await queue.backlog(db)).failed;
  const { anchor } = await accepted();
  const [job] = await queue.claim(db, 1, 10000);
  const plan = await evaluateJob(db, job);
  await db.$executeRaw`CREATE FUNCTION fixture_correlation_complete_reject() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.status = 'COMPLETED' THEN RAISE EXCEPTION 'Synthetic finalization failure'; END IF; RETURN NEW; END $$`;
  await db.$executeRaw`CREATE TRIGGER fixture_correlation_complete_reject BEFORE UPDATE ON "CorrelationJob"
    FOR EACH ROW EXECUTE FUNCTION fixture_correlation_complete_reject()`;
  try {
    await assert.rejects(queue.complete(db, job, plan), /Synthetic finalization failure/);
    assert.equal(await countFindings(job), 0);
    assert.equal((await readJob(anchor)).status, 'PROCESSING');
  } finally {
    await db.$executeRaw`DROP TRIGGER fixture_correlation_complete_reject ON "CorrelationJob"`;
    await db.$executeRaw`DROP FUNCTION fixture_correlation_complete_reject()`;
  }
  assert.equal(await queue.complete(db, job, plan), 'COMPLETED');

  const missing = pair().anchor;
  assert.equal((await post(missing)).status, 201);
  for (let attempt = 1; attempt <= 5; attempt++) {
    const [leased] = await until(async () => {
      const rows = await queue.claim(db, 1, 3000); return rows.length && rows;
    });
    assert.equal(leased.attempts, attempt);
    const failure = failureFor(await evaluateJob(db, leased));
    assert.equal(failure.reason, 'CANDIDATE_UNAVAILABLE');
    const state = await queue.fail(db, leased, failure.reason);
    assert.equal(state.failure, attempt < 5 ? 'CANDIDATE_UNAVAILABLE' : 'RETRIES_EXHAUSTED');
  }
  assert.equal((await readJob(missing)).status, 'FAILED');
  assert.equal((await queue.backlog(db)).failed, before + 1);
  for (const [code, reason] of [['INVALID_RULE', 'INVALID_RULE'], ['INVALID_CANDIDATE_OBSERVATION', 'INVALID_ANCHOR'],
    ['CONTEXT_LIMIT_EXCEEDED', 'CANDIDATE_LIMIT'], ['CANDIDATE_READ_FAILED', 'TRANSIENT']]) {
    assert.equal(failureFor({ code, outcome: 'EVALUATION_ERROR' }).reason, reason);
  }
});

test('owner-wide admission protects backlog without acknowledging dropped work', async () => {
  const otherEndpoint = await machine({ id: primary.endpoint.ownerId });
  const batch = () => ({ events: Array.from({ length: 60 }, () => pair().anchor) });
  const left = batch();
  const right = batch();
  const results = await Promise.all([post(left), post(right, otherEndpoint)]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 503]);
  const dropped = results[0].status === 503 ? left : right;
  assert.equal(await db.event.count({ where: { producerEventId: { in: dropped.events.map(({ eventId }) => eventId) } } }), 0);
  assert.equal(await db.correlationJob.count({ where: { status: 'PENDING' } }), 60);
  for (let index = 0; index < 4; index++) {
    for (const job of await queue.claim(db, 16, 10000)) await queue.fail(db, job, 'INVALID_ANCHOR', true);
  }
});

test('a lease that expires after finding insertion rolls back the entire finalization', async () => {
  await accepted();
  const [job] = await queue.claim(db, 1, 2000);
  const plan = await evaluateJob(db, job);
  await db.$executeRaw`CREATE FUNCTION fixture_correlation_slow_complete() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.status = 'COMPLETED' THEN PERFORM pg_sleep(2.2); END IF; RETURN NEW; END $$`;
  await db.$executeRaw`CREATE TRIGGER fixture_correlation_slow_complete BEFORE UPDATE ON "CorrelationJob"
    FOR EACH ROW EXECUTE FUNCTION fixture_correlation_slow_complete()`;
  try {
    assert.equal(await queue.complete(db, job, plan), 'STALE');
    assert.equal(await countFindings(job), 0);
  } finally {
    await db.$executeRaw`DROP TRIGGER fixture_correlation_slow_complete ON "CorrelationJob"`;
    await db.$executeRaw`DROP FUNCTION fixture_correlation_slow_complete()`;
  }
  const live = await recover();
  assert.equal(live.id, job.id);
  assert.equal(await queue.complete(db, live, await evaluateJob(db, live)), 'COMPLETED');
});

test('physical disposable PostgreSQL restart recovers a claimed correlation job', {
  skip: !process.env.GUARDIAN_PERF_RESTART_DIR && 'Explicit disposable restart cluster not configured',
}, async (t) => {
  const cluster = await realpath(process.env.GUARDIAN_PERF_RESTART_DIR);
  assert.equal(path.dirname(cluster).toLowerCase(), (await realpath(tmpdir())).toLowerCase());
  assert.match(path.basename(cluster), /^guardian-[a-z0-9-]+-pg-[a-f0-9-]{36}$/);
  const port = Number(new URL(url).port);
  const [, directory, , portInPidFile] = (await readFile(path.join(cluster, 'postmaster.pid'), 'utf8')).split(/\r?\n/);
  assert.equal((await realpath(directory)).toLowerCase(), cluster.toLowerCase());
  assert.equal(Number(portInPidFile), port);
  const pgCtl = process.env.GUARDIAN_PERF_PG_CTL;
  assert.equal(path.basename(pgCtl ?? '').toLowerCase(), 'pg_ctl.exe');
  const late = recent(59001);
  const original = await openOriginal(late);
  assert.equal(await queue.complete(db, original.job, original.plan), 'COMPLETED');
  await accepted();
  const [job] = await queue.claim(db, 1, 2000);
  const plan = await evaluateJob(db, job);
  const start = performance.now();
  await exec(pgCtl, ['-D', cluster, '-m', 'fast', '-w', 'stop'], { timeout: 30000, windowsHide: true });
  try {
    await assert.rejects(queue.complete(db, job, plan));
  } finally {
    await exec(pgCtl, ['-D', cluster, '-l', path.join(cluster, 'server.log'), '-o', `-h 127.0.0.1 -p ${port}`, '-w', 'start'],
      { timeout: 30000, windowsHide: true });
  }
  assert.equal(await countFindings(job), 0);
  const live = await recover();
  assert.equal(live.id, job.id);
  assert.equal(await queue.complete(db, job, plan), 'STALE');
  assert.equal(await queue.complete(db, live, await evaluateJob(db, live)), 'COMPLETED');
  assert.equal(await countFindings(job), 1);
  t.diagnostic('Physical restart and correlation recovery: ' + Math.round(performance.now() - start) + ' ms');
  assert.equal((await post(late.candidate, primary, true)).status, 201);
  assert.equal((await post(late.candidate)).status, 200);
  const [follow] = await until(async () => {
    const jobs = await queue.claim(db, 1, 10000);
    return jobs.length && jobs;
  });
  assert.equal(follow.anchorEventId, original.job.anchorEventId);
  assert.equal(follow.generation, 1);
  assert.equal(await queue.complete(db, follow, await evaluateJob(db, follow)), 'COMPLETED');
  assert.equal(await countFindings(follow), 1);
  assert.equal(await countFindings(original.job), 0);
});

test('bounded correlation profiles run alongside active Detection workers', async (t) => {
  const { startDetectionWorker } = require('../src/services/detectionWorker.service');
  const profiles = [];
  const detection = startDetectionWorker({ db, logger, config: {
    enabled: true, concurrency: 2, batch: 4, pollMs: 50, leaseMs: 30000, backoffBaseMs: 50, backoffMaxMs: 1000,
  } });
  try {
    await until(async () => await db.detectionJob.count({ where: { status: { in: ['PENDING', 'RETRY', 'PROCESSING'] } } }) === 0);
    for (const count of [0, 1, 2]) {
      const reads = [], context = [];
      const measured = db.$extends({ query: { event: {
        async findMany({ args, query }) {
          const start = performance.now();
          const rows = await query(args);
          (args.where.OR ? context : reads).push(performance.now() - start);
          return rows;
        },
      } } });
      const workers = Array.from({ length: count }, () => startCorrelationWorker({ db: measured, logger, config: {
        enabled: true, concurrency: 1, pollMs: 100, leaseMs: 10000,
      } }));
      const client = count ? primary : secondary;
      const samples = Array.from({ length: process.env.GUARDIAN_INVESTIGATION_PROFILE === '1' ? 48 : 12 }, () => pair());
      const ids = samples.map(({ anchor }) => anchor.eventId);
      const wireIds = samples.flatMap(({ anchor, candidate }) => [anchor.eventId, candidate.eventId]);
      const where = { endpointId: client.endpoint.id, anchor: { producerEventId: { in: ids } } };
      const metrics = { peakPending: 0, peakConnections: 0, peakRss: 0 };
      const sample = async () => {
        const [connections] = await db.$queryRaw`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database()`;
        metrics.peakPending = Math.max(metrics.peakPending,
          await db.correlationJob.count({ where: { ...where, status: { in: ['PENDING', 'RETRY'] } } }));
        metrics.peakConnections = Math.max(metrics.peakConnections, connections.count);
        metrics.peakRss = Math.max(metrics.peakRss, process.memoryUsage().rss);
      };
      const cpu = process.cpuUsage();
      const start = performance.now();
      const latencies = [];
      try {
        for (let index = 0; index < samples.length; index += 3) {
          const now = performance.now();
          const response = await post({ events: samples.slice(index, index + 3).flatMap(({ candidate, anchor }) => [candidate, anchor]) }, client);
          assert.equal(response.status, 200);
          latencies.push(performance.now() - now);
          await sample();
        }
        const ingested = performance.now();
        await until(async () => {
          await sample();
          const finished = await db.correlationJob.count({ where: { ...where, status: 'COMPLETED' } });
          return finished === (count ? samples.length : 0);
        });
        const elapsed = performance.now() - start;
        assert.equal(await db.correlationFinding.count({ where: { job: { is: where } } }), count ? samples.length : 0);
        await until(async () => await db.detectionJob.count({
          where: { event: { producerEventId: { in: wireIds } }, status: 'COMPLETED' },
        }) === wireIds.length);
        assert.equal(await db.detection.count({ where: { job: { event: { producerEventId: { in: ids } } } } }), samples.length);
        const usage = process.cpuUsage(cpu);
        const { stats } = require('./detectionWorkload.fixture.cjs');
        const events = await db.event.findMany({ where: { endpointId: client.endpoint.id, producerEventId: { in: ids } },
          select: { id: true, createdAt: true } });
        const times = new Map(events.map((row) => [row.id, row.createdAt]));
        const detected = await db.detection.findMany({ where: { eventId: { in: [...times.keys()] } } });
        const jobs = await db.correlationJob.findMany({ where, include: { findings: { select: { evaluatedAt: true } } } });
        assert.equal(reads.length, jobs.length);
        const lag = (job) => job.finishedAt - times.get(job.anchorEventId);
        profiles.push({ workers: count, observations: samples.length * 2, completedJobs: count ? samples.length : 0,
          detectionMs: stats(detected.map((row) => row.evaluatedAt - times.get(row.eventId))),
          candidateMs: stats(reads), contextMs: stats(context), completionMs: stats(jobs.map(lag)),
          findingMs: stats(jobs.flatMap((j) => j.findings.map((f) => f.evaluatedAt - times.get(j.anchorEventId)))),
          retries: jobs.filter((j) => j.attempts > 1).length, failed: jobs.filter((j) => j.status === 'FAILED').length,
          batchMs: stats(latencies), batchLatenciesMs: latencies.map(Math.round), ingestMs: Math.round(ingested - start),
          jobsPerSecond: Number(((count ? samples.length : 0) * 1000 / elapsed).toFixed(1)),
          drainMs: Math.round(elapsed - (ingested - start)), cpuMs: Math.round((usage.user + usage.system) / 1000), ...metrics });
      } finally { await Promise.all(workers.map((worker) => worker.stop())); }
    }
  } finally { await detection.stop(); }
  t.diagnostic(JSON.stringify({ benchmark: 'correlation-with-detection', host: process.platform + '/' + process.arch, profiles }));
});
