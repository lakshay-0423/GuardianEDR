const assert = require('node:assert/strict');
const { before, after, test } = require('node:test');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');
const { PrismaClient } = require('@prisma/client');
const { openFixtures, prismaMigrate } = require('./disposableDatabase');
const { configureFixture, issueAgentFixture } = require('./httpFixture');
const { prepareBuiltInRule } = require('../src/validations/detectionRule.validation');
const { registerProcessRule } = require('../src/services/processDetectionRules');
const { registerFileRule } = require('../src/services/fileDetectionRules');
const { registerNetworkRule } = require('../src/services/networkDetectionRules');
const fixtureRule = require('./detectionRule.fixture');
const fixtures = require('./fixtures/telemetry-v1.json');

const children = new Set();
let db, queue, evaluateJob, http, owner, endpoint, credential, policy;

const until = async (label, action, timeout = 20000) => {
  const deadline = performance.now() + timeout;
  do {
    const value = await action();
    if (value) return value;
    await delay(30);
  } while (performance.now() < deadline);
  throw new Error('Timed out: ' + label);
};

const child = async (mode, settings = {}) => {
  const processChild = fork(require.resolve('./detectionScheduling.child'), [mode], {
    env: { ...process.env, DETECTION_WORKER_ENABLED: 'true', DETECTION_POLL_MS: '50',
      DETECTION_LEASE_MS: '3000', DETECTION_BACKOFF_BASE_MS: '50', ...settings },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  children.add(processChild);
  const exited = once(processChild, 'exit');
  processChild.once('exit', () => children.delete(processChild));
  const [ready] = await Promise.race([
    once(processChild, 'message', { signal: AbortSignal.timeout(30000) }).catch((error) => {
      throw new Error(`Fixture subprocess did not report readiness (${mode})`, { cause: error });
    }),
    exited.then(([code]) => { throw new Error('Fixture subprocess exited before readiness, code ' + code); }),
  ]);
  return { processChild, exited, ...ready };
};

const terminate = async ({ processChild, exited }, abrupt = false) => {
  let usage;
  processChild.on('message', (message) => { if (message.usage) usage = message.usage; });
  if (abrupt) processChild.kill('SIGKILL');
  else processChild.send('stop');
  const [code, signal] = await exited;
  if (abrupt) assert.ok(signal || code !== 0);
  else assert.equal(code, 0);
  return usage;
};

const makeEndpoint = (ownerId = owner.id) => db.endpoint.create({ data: {
  ownerId, agentId: randomUUID(), deviceUuid: randomUUID(), hostname: randomUUID(),
  osName: 'Fixture', architecture: 'X64', username: 'fixture', agentVersion: '1',
} });
const event = (fixture = fixtures.process, payload = {}) =>
  ({ ...fixture, eventId: randomUUID(), payload: { ...fixture.payload, ...payload } });

const post = async (body, options = {}) => {
  const { base = http.base, token = credential.agentToken, discard = false } = options;
  const response = await fetch(base + '/api/agent/events' + (body.events ? '/batch' : ''), {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify(body), signal: AbortSignal.timeout(12000),
  });
  if (discard) {
    await response.body.cancel();
    return response.status;
  }
  return { status: response.status, ...(await response.json()) };
};

const readJob = (eventId, endpointId = endpoint.id) => db.detectionJob.findFirst({
  where: { endpointId, event: { producerEventId: eventId } },
});
const completed = (eventId, endpointId) => until('job completion', async () => {
  const job = await readJob(eventId, endpointId);
  return job?.status === 'COMPLETED' && job;
});

const addPolicy = async (revision, expected = 'fixture.exe') => {
  const draft = await db.detectionPolicyRevision.create({ data: { revision } });
  const { key, ...versionData } = prepareBuiltInRule({ ...fixtureRule(), version: revision,
    sources: [fixtures.process.source], condition: { field: 'processName', operator: 'equals', value: expected } });
  const rule = await db.detectionRule.upsert({ where: { key }, update: {}, create: { key } });
  const version = await db.detectionRuleVersion.create({ data: { ...versionData, ruleId: rule.id } });
  await db.detectionPolicyRule.create({ data: { policyRevisionId: draft.id, ruleId: rule.id, ruleVersionId: version.id } });
  await db.detectionPolicyRevision.update({ where: { id: draft.id }, data: { sealedAt: new Date() } });
  await db.detectionPolicyActivation.upsert({
    where: { key: 'global' }, update: { policyRevisionId: draft.id }, create: { key: 'global', policyRevisionId: draft.id },
  });
  return { id: draft.id, version: version.id };
};

before(async () => {
  const [url] = await openFixtures(['GUARDIAN_DETECTION_SCHEDULING_TEST_DATABASE_URL']);
  prismaMigrate('deploy', url);
  configureFixture(url, { DETECTION_SCHEDULING_ENABLED: 'true', DETECTION_MAX_ATTEMPTS: '3' });
  db = new PrismaClient({ datasourceUrl: url });
  queue = require('../src/services/detectionQueue.service');
  ({ evaluateJob } = require('../src/services/detectionWorker.service'));
  owner = await db.user.create({ data: { email: 'fixture@example.test', passwordHash: 'fixture' } });
  endpoint = await makeEndpoint();
  credential = await issueAgentFixture(db, endpoint);
  http = await child('http');
  const historical = event();
  assert.equal((await post(historical)).status, 201);
  policy = await addPolicy(1);
  assert.equal((await post(historical)).status, 200);
  assert.equal(await readJob(historical.eventId), null);
});

after(async () => {
  await Promise.all([...children].map(async (subprocess) => {
    const exited = once(subprocess, 'exit');
    subprocess.kill('SIGKILL');
    await exited;
  }));
  await db?.$disconnect();
  await require('../src/config/prisma').$disconnect();
});

test('endpoint-scoped ingest schedules once across mixed batches, replay, credential errors and conflicts', async () => {
  const input = event();
  const outcomes = await Promise.all(Array.from({ length: 4 }, () => post(input)));
  assert.deepEqual(outcomes.map(({ status }) => status).sort(), [200, 200, 200, 201]);
  const first = await readJob(input.eventId);
  assert.equal(first.policyRevisionId, policy.id);
  assert.equal((await post({ ...input, payload: { ...input.payload, processId: 101 } })).status, 409);
  assert.equal((await readJob(input.eventId)).id, first.id);

  const mixed = Object.values(fixtures).map((fixture) => event(fixture));
  const invalid = event(fixtures.process, { processId: 'invalid' });
  const committed = await post({ events: [...mixed, invalid, mixed[0]] });
  assert.equal(committed.status, 200);
  assert.deepEqual(committed.data.results.map(({ status }) => status), [
    ...mixed.map(() => 'accepted'), 'rejected', 'rejected',
  ]);
  assert.equal(await readJob(invalid.eventId), null);
  assert.equal((await post({ events: mixed })).data.results.every(({ status }) => status === 'duplicate'), true);
  const foreignOwner = await db.user.create({ data: { email: 'foreign@example.test', passwordHash: 'fixture' } });
  const foreign = await makeEndpoint(foreignOwner.id);
  const other = await issueAgentFixture(db, foreign);
  assert.equal((await post(input, { token: other.agentToken })).status, 201);
  assert.notEqual((await readJob(input.eventId, foreign.id)).id, first.id);

  const { signAgentToken } = require('../src/utils/agentTokens');
  const expired = signAgentToken({ endpointId: foreign.id, agentId: foreign.agentId, deviceUuid: foreign.deviceUuid,
    sessionId: other.credentialSessionId, expiresIn: -1 });
  const denied = event();
  assert.equal((await post(denied, { token: expired })).status, 401);
  await db.agentSession.update({ where: { id: other.credentialSessionId }, data: { revokedAt: new Date() } });
  assert.equal((await post(denied, { token: other.agentToken })).status, 401);
  assert.equal(await readJob(denied.eventId, foreign.id), null);

  // Drain this test's committed rows before deterministic single-job crash fixtures.
  const runner = await child('worker');
  await until('mixed jobs drained', async () => await db.detectionJob.count({ where: { status: 'COMPLETED' } }) === 6);
  await terminate(runner);
  assert.equal(await db.detection.count(), 3);
  assert.equal(await db.alert.count(), 0);
});


test('enqueue failure rolls back all batch events and a later retry accepts them', async () => {
  const first = event();
  const second = event(fixtures.process, { processName: 'fixture-fail-enqueue' });
  await db.$executeRaw`CREATE FUNCTION fixture_reject_detection_job() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM "Event" WHERE id = NEW."eventId" AND payload->>'processName' = 'fixture-fail-enqueue')
        THEN RAISE EXCEPTION 'Synthetic enqueue failure'; END IF;
      RETURN NEW;
    END $$`;
  await db.$executeRaw`CREATE TRIGGER fixture_reject_detection_job BEFORE INSERT ON "DetectionJob"
    FOR EACH ROW EXECUTE FUNCTION fixture_reject_detection_job()`;
  try {
    assert.equal((await post({ events: [first, second] })).status, 500);
    assert.equal(await db.event.count({ where: { producerEventId: { in: [first.eventId, second.eventId] } } }), 0);
  } finally {
    await db.$executeRaw`DROP TRIGGER fixture_reject_detection_job ON "DetectionJob"`;
    await db.$executeRaw`DROP FUNCTION fixture_reject_detection_job()`;
  }
  assert.equal((await post({ events: [first, second] })).data.results.every(({ status }) => status === 'accepted'), true);
  const worker = await child('worker');
  await Promise.all([completed(first.eventId), completed(second.eventId)]);
  await terminate(worker);
  assert.equal((await readJob(second.eventId)).nonmatchCount, 1);
});

test('abrupt backend exit after committed ingest and discarded ACK preserves pinned work', async () => {
  const input = event();
  assert.equal(await post({ events: [input] }, { discard: true }), 200);
  const beforeExit = await readJob(input.eventId);
  assert.equal(beforeExit.status, 'PENDING');
  await terminate(http, true);
  const next = await addPolicy(2, 'new-policy-value');
  http = await child('http');
  assert.equal((await post({ events: [input] })).data.results[0].status, 'duplicate');
  const worker = await child('worker');
  const settled = await completed(input.eventId);
  await terminate(worker);
  assert.equal(settled.id, beforeExit.id);
  assert.equal(settled.policyRevisionId, policy.id);
  assert.equal((await db.detection.findFirstOrThrow({ where: { eventId: settled.eventId } })).ruleVersionId, policy.version);
  assert.notEqual(settled.policyRevisionId, next.id);
  policy = await addPolicy(3);
});

test('OS-terminated workers recover after claim, after evaluation, and after result commit', async () => {
  for (const mode of ['claimed', 'evaluated', 'committed']) {
    const input = event();
    assert.equal((await post(input)).status, 201);
    const crashed = await child(mode, { DETECTION_LEASE_MS: '1800' });
    assert.equal(crashed.job.id, (await readJob(input.eventId)).id);
    if (mode === 'evaluated') assert.equal(crashed.matches, 1);
    if (mode === 'committed') assert.equal(crashed.state, 'COMPLETED');
    await terminate(crashed, true);
    const restarted = await child('worker');
    const finished = await completed(input.eventId);
    await terminate(restarted);
    assert.equal(finished.attempts, mode === 'committed' ? 1 : 2);
    assert.equal(await db.detection.count({ where: { eventId: finished.eventId } }), 1);
    assert.equal(await queue.complete(db, crashed.job, { matches: [], nonmatches: 1, indeterminate: 0 }), 'STALE');
  }
});

test('concurrent claims, retry delay, terminal state and atomic result rollback', async () => {
  const a = event();
  const b = event(fixtures.process, { processName: null });
  assert.equal((await post({ events: [a, b] })).status, 200);
  const claims = (await Promise.all(Array.from({ length: 5 }, () => queue.claim(db, 1, 10000)))).flat();
  assert.equal(claims.length, 2);
  assert.equal(new Set(claims.map(({ id }) => id)).size, 2);
  const rowA = await readJob(a.eventId);
  const jobA = claims.find(({ id }) => id === rowA.id);
  const jobB = claims.find(({ id }) => id !== rowA.id);
  const original = await evaluateJob(db, jobA);
  assert.equal(original.matches.length, 1);
  // A check violation at completion must roll back the already attempted result insert.
  await assert.rejects(queue.complete(db, jobA, { ...original, nonmatches: -1 }), /check constraint/i);
  assert.equal(await db.detection.count({ where: { eventId: jobA.eventId } }), 0);
  assert.equal((await readJob(a.eventId)).status, 'PROCESSING');
  assert.equal(await queue.fail(db, jobA, 'TRANSIENT', false, 500), 'RETRY');
  assert.deepEqual(await queue.claim(db, 1, 10000), []);
  const [reclaimed] = await until('retry eligible', async () => {
    const list = await queue.claim(db, 1, 10000);
    return list.length && list;
  });
  assert.equal(reclaimed.attempts, 2);
  assert.notEqual(reclaimed.leaseToken, jobA.leaseToken);
  assert.equal(await queue.complete(db, jobA, original), 'STALE');
  assert.equal(await queue.fail(db, reclaimed, 'INVALID_EVENT', true, 0), 'FAILED');
  assert.equal((await readJob(a.eventId)).failure, 'INVALID_EVENT');
  assert.ok((await readJob(a.eventId)).completedAt);

  const unresolved = await evaluateJob(db, jobB);
  assert.equal(unresolved.indeterminate, 1);
  assert.equal(await queue.complete(db, jobB, unresolved), 'COMPLETED');
  assert.equal((await readJob(b.eventId)).indeterminateCount, 1);
  assert.equal(await db.detection.count({ where: { eventId: jobB.eventId } }), 0);

  const expired = event();
  assert.equal((await post(expired)).status, 201);
  const expiredJob = await readJob(expired.eventId);
  await db.detectionJob.update({ where: { id: expiredJob.id }, data: { maxAttempts: 1 } });
  const [shortLease] = await queue.claim(db, 1, 100);
  await until('exhausted lease terminal state', async () => (await queue.recoverExpired(db, 1, 50))[0]?.status === 'FAILED');
  assert.equal((await readJob(expired.eventId)).failure, 'LEASE_EXPIRED');
  assert.equal(await queue.complete(db, shortLease, original), 'STALE');
});

test('two workers drain a bounded synthetic backlog with one detection per event', async (t) => {
  const size = 40;
  const disabled = await child('http', { DETECTION_SCHEDULING_ENABLED: 'false' });
  const warm = event();
  assert.equal((await post(warm, { base: disabled.base })).status, 201);
  for (let sample = 0; sample < 3; sample++) {
    assert.equal((await post(warm, { base: disabled.base })).status, 200);
    assert.equal((await post(warm)).status, 200);
  }
  const jobsBefore = await db.detectionJob.count();
  const startOff = performance.now();
  for (let batch = 0; batch < 4; batch++) {
    assert.equal((await post({ events: Array.from({ length: size / 4 }, () => event()) },
      { base: disabled.base })).status, 200);
  }
  const disabledMs = performance.now() - startOff;
  await terminate(disabled);
  assert.equal(await db.detectionJob.count(), jobsBefore);
  const startOn = performance.now();
  const inputs = Array.from({ length: size }, () => event());
  for (let offset = 0; offset < size; offset += size / 4) {
    assert.equal((await post({ events: inputs.slice(offset, offset + size / 4) })).status, 200);
  }
  const enabledMs = performance.now() - startOn;
  const filter = { endpointId: endpoint.id, event: { producerEventId: { in: inputs.map(({ eventId }) => eventId) } } };
  assert.equal(await db.detectionJob.count({ where: { ...filter, status: 'PENDING' } }), size);
  const [connections] = await db.$queryRaw`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database()`;
  const drain = performance.now();
  const workers = await Promise.all([child('worker'), child('worker')]);
  let peakConnections = connections.count;
  await until('parallel worker drain', async () => {
    const [sample] = await db.$queryRaw`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database()`;
    peakConnections = Math.max(peakConnections, sample.count);
    return await db.detectionJob.count({ where: { ...filter, status: 'COMPLETED', attempts: 1, matchCount: 1 } }) === size;
  });
  const drainMs = performance.now() - drain;
  const workerResources = await Promise.all(workers.map((runner) => terminate(runner)));
  assert.equal(await db.detection.count({ where: { job: filter } }), size);
  assert.equal(await db.alert.count(), 0);
  t.diagnostic(JSON.stringify({ eventsPerProfile: size, disabledMs, enabledMs, peakPending: size, drainMs,
    connectionsBeforeWorkers: connections.count, peakSampledConnections: peakConnections, workerResources }));
});

test('process rule registration is immutable, inactive by default, and evaluation preserves endpoint identities', async () => {
  const path = 'C:\\Fixture\\pid.exe';
  const controls = { name: 'fixture-pg', version: 1 };
  const basename = { ...controls, pattern: 'basename', basenames: ['pid.exe'] };
  const activeBefore = await db.detectionPolicyActivation.findUniqueOrThrow({ where: { key: 'global' } });
  const registered = await Promise.all([registerProcessRule(db, basename), registerProcessRule(db, basename)]);
  assert.equal(registered[0].id, registered[1].id);
  await assert.rejects(registerProcessRule(db, { ...basename, basenames: ['different.exe'] }), /different content/);
  const secondVersion = await registerProcessRule(db, { ...basename, version: 2, basenames: ['different.exe'] });
  assert.notEqual(secondVersion.id, registered[0].id);
  assert.deepEqual((await db.detectionRuleVersion.findUniqueOrThrow({ where: { id: registered[0].id } })).definition,
    registered[0].definition);
  const imagePath = await registerProcessRule(db, { ...controls, pattern: 'image-path', imagePath: path });
  const parentChild = await registerProcessRule(db, { ...controls, pattern: 'parent-child', parent: 'launcher.exe', child: 'pid.exe' });
  assert.deepEqual(await db.detectionPolicyActivation.findUniqueOrThrow({ where: { key: 'global' } }), activeBefore);
  const revision = await db.detectionPolicyRevision.create({ data: { revision: 4 } });
  const versions = [registered[0], imagePath, parentChild];
  await db.detectionPolicyRule.createMany({ data: versions.map((version) => ({
    policyRevisionId: revision.id, ruleId: version.ruleId, ruleVersionId: version.id,
  })) });
  await db.detectionPolicyRevision.update({ where: { id: revision.id }, data: { sealedAt: new Date() } });
  await db.detectionPolicyActivation.update({ where: { key: 'global' }, data: { policyRevisionId: revision.id } });

  const anotherOwner = await db.user.create({ data: { email: 'process-rule-foreign@example.test', passwordHash: 'fixture' } });
  const otherEndpoint = await makeEndpoint(anotherOwner.id);
  const other = await issueAgentFixture(db, otherEndpoint);
  const payload = { processName: 'pid.exe', executablePath: path, parentProcessName: 'launcher.exe' };
  const first = event(fixtures.process, payload);
  const distinct = event(fixtures.process, payload);
  const benign = event(fixtures.process, { processName: 'explorer.exe', executablePath: 'C:\\Windows\\explorer.exe' });
  for (const input of [first, distinct, benign]) assert.equal((await post(input)).status, 201);
  assert.equal((await post(first)).status, 200);
  assert.equal((await post(first, { token: other.agentToken })).status, 201);
  assert.equal((await post(first, { token: other.agentToken })).status, 200);
  const worker = await child('worker');
  const jobs = await Promise.all([completed(first.eventId), completed(distinct.eventId),
    completed(first.eventId, otherEndpoint.id), completed(benign.eventId)]);
  await terminate(worker);
  assert.equal(new Set(jobs.map(({ eventId }) => eventId)).size, 4);
  assert.deepEqual(jobs.map(({ matchCount }) => matchCount), [3, 3, 3, 0]);
  assert.equal(jobs[3].nonmatchCount, 3);
  for (const job of jobs.slice(0, 3)) {
    const detections = await db.detection.findMany({ where: { eventId: job.eventId } });
    assert.equal(detections.length, 3);
    assert.deepEqual(new Set(detections.map(({ ruleVersionId }) => ruleVersionId)), new Set(versions.map(({ id }) => id)));
    assert.ok(detections.every((item) => item.endpointId === job.endpointId && item.policyRevisionId === revision.id
      && item.severity === 'LOW' && item.confidence === (item.ruleVersionId === imagePath.id ? 'MEDIUM' : 'LOW')));
  }
  assert.equal(await db.alert.count(), 0);
});

test('file rule registration and scheduled replay preserve version and endpoint identity', async () => {
  const config = { pattern: 'rename-pair', name: 'fixture-pg', version: 1,
  previousPath: 'C:\\Fixture\\original.txt', path: 'C:\\Fixture\\renamed.dat' };
  const activation = await db.detectionPolicyActivation.findUniqueOrThrow({ where: { key: 'global' } });
  const [version, repeated] = await Promise.all([registerFileRule(db, config), registerFileRule(db, config)]);
  assert.equal(version.id, repeated.id);
  await assert.rejects(registerFileRule(db, { ...config, path: 'C:\\Fixture\\different.dat' }), /different content/);
  assert.deepEqual(await db.detectionPolicyActivation.findUniqueOrThrow({ where: { key: 'global' } }), activation);
  const revision = await db.detectionPolicyRevision.create({ data: { revision: 5 } });
  await db.detectionPolicyRule.create({ data: { policyRevisionId: revision.id, ruleId: version.ruleId, ruleVersionId: version.id } });
  await db.detectionPolicyRevision.update({ where: { id: revision.id }, data: { sealedAt: new Date() } });
  await db.detectionPolicyActivation.update({ where: { key: 'global' }, data: { policyRevisionId: revision.id } });
  const foreignOwner = await db.user.create({ data: { email: 'file-rule-foreign@example.test', passwordHash: 'fixture' } });
  const foreign = await makeEndpoint(foreignOwner.id);
  const other = await issueAgentFixture(db, foreign);
  const payload = { previousPath: config.previousPath, path: config.path, extension: '.dat', fileName: 'renamed.dat' };
  const input = event(fixtures.file, payload);
  const distinct = event(fixtures.file, payload);
  const negative = event(fixtures.file, { ...payload, previousPath: 'C:\\Unrelated\\original.txt' });
  for (const item of [input, distinct, negative]) assert.equal((await post(item)).status, 201);
  assert.equal((await post(input)).status, 200);
  assert.equal((await post(input, { token: other.agentToken })).status, 201);
  assert.equal((await post(input, { token: other.agentToken })).status, 200);
  const worker = await child('worker');
  const jobs = await Promise.all([completed(input.eventId), completed(distinct.eventId),
    completed(input.eventId, foreign.id), completed(negative.eventId)]);
  await terminate(worker);
  assert.equal(new Set(jobs.map(({ eventId }) => eventId)).size, 4);
  assert.deepEqual(jobs.map(({ matchCount }) => matchCount), [1, 1, 1, 0]);
  assert.equal(jobs[3].nonmatchCount, 1);
  const detections = await db.detection.findMany({ where: { ruleVersionId: version.id } });
  assert.equal(detections.length, 3);
  for (const job of jobs.slice(0, 3)) {
    const match = detections.find(({ eventId }) => eventId === job.eventId);
    assert.equal(match?.endpointId, job.endpointId);
    assert.deepEqual(match.evidence.conditions.map(({ observed }) => observed), [config.previousPath, config.path, '.dat']);
  }
  assert.equal(await db.alert.count(), 0);
});

test('network policies preserve rule provenance and isolate endpoint replay identities', async () => {
  const config = { pattern: 'remote-ip', name: 'fixture-pg', version: 1, address: '2001:db8::2',
    remotePort: 443, provenance: 'Disposable test policy' };
  const activated = await db.detectionPolicyActivation.findUniqueOrThrow({ where: { key: 'global' } });
  const [version, same] = await Promise.all([registerNetworkRule(db, config),
    registerNetworkRule(db, { ...config, address: '2001:0DB8:0::2' })]);
  assert.equal(version.id, same.id);
  await assert.rejects(registerNetworkRule(db, { ...config, remotePort: 444 }), /different content/);
  assert.deepEqual(await db.detectionPolicyActivation.findUniqueOrThrow({ where: { key: 'global' } }), activated);
  const revision = await db.detectionPolicyRevision.create({ data: { revision: 6 } });
  await db.detectionPolicyRule.create({ data: { policyRevisionId: revision.id, ruleId: version.ruleId, ruleVersionId: version.id } });
  await db.detectionPolicyRevision.update({ where: { id: revision.id }, data: { sealedAt: new Date() } });
  await db.detectionPolicyActivation.update({ where: { key: 'global' }, data: { policyRevisionId: revision.id } });
  const anotherOwner = await db.user.create({ data: { email: 'network-rule-foreign@example.test', passwordHash: 'fixture' } });
  const another = await makeEndpoint(anotherOwner.id);
  const other = await issueAgentFixture(db, another);
  const payload = { protocol: 'TCP', observationKind: 'TCP_CONNECTION', addressFamily: 'IPv6', state: 'Established',
    localAddress: '::1', localPort: 50000, remoteAddress: '2001:0DB8:0::2', remotePort: 443 };
  const first = event(fixtures.network, payload);
  const second = event(fixtures.network, payload);
  const wrongPort = event(fixtures.network, { ...payload, remotePort: 444 });
  for (const input of [first, second, wrongPort]) assert.equal((await post(input)).status, 201);
  assert.equal((await post(first)).status, 200);
  assert.equal((await post(first, { token: other.agentToken })).status, 201);
  assert.equal((await post(first, { token: other.agentToken })).status, 200);
  const worker = await child('worker');
  const jobs = await Promise.all([completed(first.eventId), completed(second.eventId),
    completed(first.eventId, another.id), completed(wrongPort.eventId)]);
  await terminate(worker);
  assert.equal(new Set(jobs.map(({ eventId }) => eventId)).size, 4);
  assert.deepEqual(jobs.map(({ matchCount }) => matchCount), [1, 1, 1, 0]);
  const detections = await db.detection.findMany({ where: { ruleVersionId: version.id } });
  assert.equal(detections.length, 3);
  for (const job of jobs.slice(0, 3)) {
    const match = detections.find(({ eventId }) => eventId === job.eventId);
    assert.equal(match?.endpointId, job.endpointId);
    assert.equal(match.policyRevisionId, revision.id);
    assert.equal(match.evidence.conditions.find(({ field }) => field === 'remoteAddress').observed, payload.remoteAddress);
  }
  assert.equal(await db.alert.count(), 0);
});

test('Security rules preserve exact source record IDs and endpoint-local replay under a mixed policy', async () => {
  const { registerSecurityRule } = require('../src/services/securityDetectionRules');
  const config = { pattern: 'basename', name: 'fixture-pg', version: 1, basenames: ['pid.exe'] };
  const [version, repeated] = await Promise.all([registerSecurityRule(db, config), registerSecurityRule(db, config)]);
  assert.equal(version.id, repeated.id);
  await assert.rejects(registerSecurityRule(db, { ...config, basenames: ['different.exe'] }), /different content/);
  const pair = await registerSecurityRule(db, { pattern: 'creator-child', name: 'fixture-pg', version: 1,
    creator: 'launcher.exe', child: 'pid.exe' });
  const revision = await db.detectionPolicyRevision.create({ data: { revision: 7 } });
  const versions = await db.detectionRuleVersion.findMany({ where: { version: 1, category: { in: ['PROCESS', 'FILE', 'NETWORK'] },
    rule: { key: { endsWith: '.fixture-pg' } } } });
  await db.detectionPolicyRule.createMany({ data: [...versions, version, pair].map((item) => ({
    policyRevisionId: revision.id, ruleId: item.ruleId, ruleVersionId: item.id,
  })) });
  await db.detectionPolicyRevision.update({ where: { id: revision.id }, data: { sealedAt: new Date() } });
  await db.detectionPolicyActivation.update({ where: { key: 'global' }, data: { policyRevisionId: revision.id } });
  const foreignOwner = await db.user.create({ data: { email: 'security-rule-foreign@example.test', passwordHash: 'fixture' } });
  const foreign = await makeEndpoint(foreignOwner.id);
  const other = await issueAgentFixture(db, foreign);
  const security = Object.values(fixtures).find(({ category }) => category === 'WINDOWS_SECURITY');
  const recordId = '18446744073709551615';
  const input = event(security, { processName: 'pid.exe', eventVersion: 2, parentProcessName: 'launcher.exe', recordId });
  const v0 = event(security, { processName: 'pid.exe', eventVersion: 0, parentProcessName: null, recordId });
  const processRow = event(fixtures.process, { processId: input.payload.processId, processName: 'pid.exe' });
  const fileRow = event(fixtures.file, { previousPath: 'C:\\Fixture\\original.txt', path: 'C:\\Fixture\\renamed.dat',
    extension: '.dat', fileName: 'renamed.dat' });
  const networkRow = event(fixtures.network, { protocol: 'TCP', observationKind: 'TCP_CONNECTION', state: 'Established',
    localAddress: '::1', remoteAddress: '2001:db8::2', remotePort: 443 });
  const batch = { events: [input, v0, processRow, fileRow, networkRow] };
  assert.ok((await post(batch)).data.results.every(({ status }) => status === 'accepted'));
  assert.equal((await post(input)).status, 200);
  assert.equal((await post(input, { token: other.agentToken })).status, 201);
  assert.equal((await post(input, { token: other.agentToken })).status, 200);
  const worker = await child('worker');
  const jobs = await Promise.all([...batch.events.map((item) => completed(item.eventId)), completed(input.eventId, foreign.id)]);
  await terminate(worker);
  assert.deepEqual(jobs.map(({ matchCount }) => matchCount), [2, 1, 1, 1, 1, 2]);
  const all = await db.detection.findMany({ where: { policyRevisionId: revision.id } });
  assert.equal(all.length, 8);
  const found = all.filter(({ ruleVersionId }) => [version.id, pair.id].includes(ruleVersionId));
  assert.equal(found.length, 5);
  assert.equal(new Set(found.map(({ eventId }) => eventId)).size, 3);
  for (const match of found) {
    const source = jobs.find(({ eventId }) => eventId === match.eventId);
    assert.equal(match.endpointId, source.endpointId);
    assert.deepEqual(match.evidence.source, { category: 'WINDOWS_SECURITY', eventType: 'SECURITY_EVENT_OBSERVED',
      provider: 'windows.eventlog.security', eventId: 4688, eventVersion: source.eventId === jobs[1].eventId ? 0 : 2, recordId });
  }
  assert.equal(await db.alert.count(), 0);
});

test('an alert survives a worker exit after commit and is not recreated on restart', async () => {
  const { registerProcessRule } = require('../src/services/processDetectionRules');
  const rule = await registerProcessRule(db, { name: 'fixture-alert-crash', version: 1, pattern: 'basename', basenames: ['fixture.exe'] });
  const policy = await db.detectionPolicyRevision.create({ data: { revision: 8 } });
  await db.detectionPolicyRule.create({ data: { policyRevisionId: policy.id, ruleId: rule.ruleId, ruleVersionId: rule.id, createAlert: true } });
  await db.detectionPolicyRevision.update({ where: { id: policy.id }, data: { sealedAt: new Date() } });
  await db.detectionPolicyActivation.update({ where: { key: 'global' }, data: { policyRevisionId: policy.id } });
  const match = event();
  assert.equal((await post(match)).status, 201);
  const committed = await child('committed');
  assert.equal(committed.state, 'COMPLETED');
  await terminate(committed, true);
  const settled = await completed(match.eventId);
  const found = await db.alert.findFirstOrThrow({ where: { sourceEventId: settled.eventId }, include: { detection: true } });
  assert.equal(found.endpointId, endpoint.id);
  assert.equal(found.detection.ruleVersionId, rule.id);
  assert.equal((await post(match)).status, 200);
  const negative = event(fixtures.process, { processName: 'benign-unrelated.exe' });
  assert.equal((await post(negative)).status, 201);
  const distinct = event();
  assert.equal((await post(distinct)).status, 201);
  const restarted = await child('worker');
  const [nonmatching, another] = await Promise.all([completed(negative.eventId), completed(distinct.eventId)]);
  await terminate(restarted);
  assert.equal(nonmatching.matchCount, 0);
  assert.equal(await db.alert.count({ where: { sourceEventId: nonmatching.eventId } }), 0);
  assert.equal(await db.alert.count({ where: { sourceEventId: settled.eventId } }), 1);
  const creation = await db.alertStatusTransition.findMany({ where: { alertId: found.id, type: 'ALERT_CREATED' } });
  assert.equal(creation.length, 1);
  assert.equal(creation[0].actorType, 'SYSTEM');
  assert.equal(await db.alert.count({ where: { sourceEventId: another.eventId } }), 1);
  assert.equal(await queue.complete(db, committed.job, { matches: [], nonmatches: 0, indeterminate: 0 }), 'STALE');

  const failureFixture = event();
  assert.equal((await post(failureFixture)).status, 201);
  const [attempt] = await queue.claim(db, 1, 30000);
  assert.equal(attempt.id, (await readJob(failureFixture.eventId)).id);
  const plan = await evaluateJob(db, attempt);
  assert.equal(plan.matches.length, 1);
  await db.$executeRaw`CREATE FUNCTION fixture_reject_alert_creation_activity() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Synthetic creation activity rejection'; END $$`;
  await db.$executeRaw`CREATE TRIGGER fixture_reject_alert_creation_activity BEFORE INSERT ON "AlertStatusTransition"
    FOR EACH ROW EXECUTE FUNCTION fixture_reject_alert_creation_activity()`;
  try {
    await assert.rejects(queue.complete(db, attempt, plan), /Synthetic creation activity rejection/);
    assert.equal(await db.detection.count({ where: { eventId: attempt.eventId } }), 0);
    assert.equal(await db.alert.count({ where: { sourceEventId: attempt.eventId } }), 0);
    assert.equal((await readJob(failureFixture.eventId)).status, 'PROCESSING');
  } finally {
    await db.$executeRaw`DROP TRIGGER fixture_reject_alert_creation_activity ON "AlertStatusTransition"`;
    await db.$executeRaw`DROP FUNCTION fixture_reject_alert_creation_activity()`;
  }
  await assert.rejects(queue.complete(db, attempt, {
    ...plan, matches: plan.matches.map((match) => ({ ...match, ruleVersionId: randomUUID() })),
  }));
  // This fault occurs after Detection and Alert materialization but before commit.
  await assert.rejects(queue.complete(db, attempt, { ...plan, nonmatches: -1 }), /check constraint/i);
  assert.equal(await db.detection.count({ where: { eventId: attempt.eventId } }), 0);
  assert.equal(await db.alert.count({ where: { sourceEventId: attempt.eventId } }), 0);
  assert.equal((await readJob(failureFixture.eventId)).status, 'PROCESSING');
  assert.equal(await queue.complete(db, attempt, plan), 'COMPLETED');
  assert.equal(await db.detection.count({ where: { eventId: attempt.eventId } }), 1);
  assert.equal(await db.alert.count({ where: { sourceEventId: attempt.eventId } }), 1);
  assert.equal(await db.alertStatusTransition.count({
    where: { type: 'ALERT_CREATED', alert: { is: { sourceEventId: attempt.eventId } } },
  }), 1);
});

test('owners activate isolated revisions and the database rejects foreign membership', async () => {
  const auth = async (email) => {
    const response = await fetch(http.base + '/api/auth/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: 'Synthetic configuration password 41' }),
    });
    assert.equal(response.status, 201);
    return (await response.json()).data;
  };
  const api = async (account, route, body, status = 200) => {
    const response = await fetch(http.base + '/api/detection' + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + account.tokens.accessToken },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, status, route);
    return (await response.json()).data;
  };
  const [a, b] = await Promise.all([auth('policy-a@example.test'), auth('policy-b@example.test')]);
  const [ea, eb] = await Promise.all([makeEndpoint(a.user.id), makeEndpoint(b.user.id)]);
  const [agentA, agentB] = await Promise.all([issueAgentFixture(db, ea), issueAgentFixture(db, eb)]);
  const config = (basename) => ({ label: basename, template: 'PROCESS:basename', indicators: { basenames: [basename] } });
  const runA = await api(a, '/rules', config('fixture.exe'), 201);
  const runB = await api(b, '/rules', config('other.exe'), 201);
  const versionA = runA.versions[0].id;
  const versionB = runB.versions[0].id;
  assert.equal((await api(a, '/templates')).length, 11);
  assert.deepEqual((await api(a, '/rules')).items.map(({ id }) => id), [runA.id]);
  assert.equal((await api(a, '/policy')).scope, 'GLOBAL');
  await api(a, '/rules', { ...config('fixture.exe'), ownerId: b.user.id }, 400);
  const wire = event();
  assert.equal((await api(a, '/preview', { ruleVersionId: versionA, event: wire })).outcome, 'MATCH');
  await api(a, '/preview', { ruleVersionId: versionB, event: wire }, 404);
  await api(a, '/preview', { ruleVersionId: versionA, event: wire, eventId: randomUUID() }, 400);
  assert.equal((await api(a, '/audit')).items.length, 1);
  const policy = (ruleVersionId, expectedRevisionId = null, enabled = true) => ({
    expectedRevisionId, requestId: randomUUID(), enabled, rules: [{ ruleVersionId, enabled: true, createAlert: true }],
  });
  await api(a, '/policy', policy(versionB), 404);
  const submitted = policy(versionA);
  const pointerA = await api(a, '/policy', submitted);
  assert.equal((await api(a, '/policy', submitted)).id, pointerA.id);
  const pointerB = await api(b, '/policy', policy(versionB));
  assert.notEqual(pointerA.id, pointerB.id);
  assert.deepEqual((await api(a, '/history')).items.map(({ id }) => id), [pointerA.id]);
  assert.equal((await api(a, '/audit')).items.length, 2);
  assert.equal((await api(b, '/policy')).id, pointerB.id);
  await api(a, '/policy', policy(versionA, pointerB.id), 409);
  const authDenied = await fetch(http.base + '/api/detection/policy', {
    headers: { authorization: 'Bearer ' + agentA.agentToken },
  });
  assert.equal(authDenied.status, 401);

  const draft = await db.detectionPolicyRevision.create({ data: { ownerId: a.user.id, revision: 99, requestId: randomUUID() } });
  await assert.rejects(db.detectionPolicyRule.create({ data: {
    policyRevisionId: draft.id, ruleId: runB.id, ruleVersionId: versionB,
  } }), /owner mismatch/i);
  await assert.rejects(db.detectionPolicyActivation.update({ where: { key: 'global' },
    data: { policyRevisionId: pointerA.id } }), /owner mismatch/i);
  assert.equal((await post(wire, { token: agentA.agentToken })).status, 201);
  assert.equal((await post(wire, { token: agentB.agentToken })).status, 201);
  const pending = await readJob(wire.eventId, ea.id);
  assert.equal(pending.policyRevisionId, pointerA.id);
  assert.equal((await readJob(wire.eventId, eb.id)).policyRevisionId, pointerB.id);

  const contenders = [policy(versionA, pointerA.id, false), policy(versionA, pointerA.id, false)];
  const duringActivation = event();
  const [racing, ...results] = await Promise.all([post(duringActivation, { token: agentA.agentToken }),
    ...contenders.map((body) => fetch(http.base + '/api/detection/policy', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + a.tokens.accessToken },
    body: JSON.stringify(body),
  }))]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
  assert.equal(racing.status, 201);
  const racingJob = await readJob(duringActivation.eventId, ea.id);
  if (racingJob) assert.equal(racingJob.policyRevisionId, pointerA.id);
  assert.equal((await post(wire, { token: agentA.agentToken })).status, 200);
  assert.equal((await readJob(wire.eventId, ea.id)).id, pending.id);
  const future = event();
  assert.equal((await post(future, { token: agentA.agentToken })).status, 201);
  assert.equal(await readJob(future.eventId, ea.id), null);
  assert.equal((await post(future, { token: agentB.agentToken })).status, 201);
  assert.equal((await readJob(future.eventId, eb.id)).policyRevisionId, pointerB.id);
  const worker = await child('worker');
  const [done, noMatch] = await Promise.all([completed(wire.eventId, ea.id), completed(wire.eventId, eb.id),
    completed(future.eventId, eb.id), ...(racingJob ? [completed(duringActivation.eventId, ea.id)] : [])]);
  await terminate(worker);
  assert.equal(done.matchCount, 1);
  assert.equal(noMatch.matchCount, 0);
  const alert = await db.alert.findFirstOrThrow({ where: { endpointId: ea.id }, include: { detection: true } });
  assert.equal(alert.detection.policyRevisionId, pointerA.id);
  assert.equal(alert.detection.ruleVersionId, versionA);
  assert.equal(await db.alert.count({ where: { endpointId: eb.id } }), 0);
});
