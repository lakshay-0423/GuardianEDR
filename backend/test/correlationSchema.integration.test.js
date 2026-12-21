const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { openFixtures, previousMigrationSchema, prismaMigrate } = require('./disposableDatabase');
const { prepareBuiltInRule } = require('../src/validations/detectionRule.validation');
const detectionDefinition = require('./detectionRule.fixture');
const { prepareCorrelationRule, canonicalEvidence } = require('../src/services/correlationRule.service');
const { evaluateOwnedCorrelation } = require('../src/services/correlationCandidates.service');
const { observation, definition: evaluationDefinition } = require('./correlationEvaluator.fixture');

let db, upgrade, upgradeUrl, owned, sameOwner, foreign, orphan, anchor, candidate, version;
const migration = '20261221110000_correlation_foundation';
const time = new Date('2026-01-01T00:00:00Z');
const definition = {
  key: 'builtin.fixture-correlation', version: 1, anchor: { category: 'PROCESS', eventType: 'PROCESS_STARTED' },
  candidate: { category: 'WINDOWS_SECURITY', eventType: 'SECURITY_EVENT_OBSERVED' },
  relationship: 'POSSIBLY_SAME_PROCESS_INSTANCE', windowMs: 2000, maxCandidates: 64, maxEvidenceBytes: 512,
  severity: 'LOW', confidence: 'LOW', severityRationale: 'Fixture severity.',
  confidenceRationale: 'Source timing and PID remain uncertain.', limitations: 'No verified instance identity.',
};
const owner = (database) => database.user.create({
  data: { email: randomUUID() + '@example.test', passwordHash: 'fixture' },
});
const endpoint = (database, ownerId) => database.endpoint.create({ data: {
  ownerId, hostname: randomUUID(), agentId: randomUUID(), deviceUuid: randomUUID(),
  osName: 'Fixture', architecture: 'X64', username: 'fixture', agentVersion: '1',
} });
const event = (database, machine, category = 'PROCESS', occurredAt = time) => database.event.create({ data: {
  endpointId: machine.id, category, occurredAt, schemaVersion: 1, producerEventId: randomUUID(),
  eventType: category === 'PROCESS' ? 'PROCESS_STARTED' : 'SECURITY_EVENT_OBSERVED',
  source: category === 'PROCESS' ? 'windows.wmi' : 'windows.eventlog.security', payload: { processId: 1 },
} });
const jobData = {
  status: 'PROCESSING', attempts: 1, leaseToken: randomUUID(),
};
const claim = (id, expires = Date.now() + 60000) => db.correlationJob.update({
  where: { id }, data: { ...jobData, leaseExpiresAt: new Date(expires) },
});

before(async () => {
  let freshUrl;
  [freshUrl, upgradeUrl] = await openFixtures([
    'GUARDIAN_CORRELATION_TEST_DATABASE_URL', 'GUARDIAN_CORRELATION_UPGRADE_DATABASE_URL',
  ]);
  prismaMigrate('deploy', freshUrl);
  assert.match(prismaMigrate('status', freshUrl), /up to date/i);
  prismaMigrate('deploy', upgradeUrl, previousMigrationSchema(migration));
  db = new PrismaClient({ datasourceUrl: freshUrl });
  upgrade = new PrismaClient({ datasourceUrl: upgradeUrl });
  const ownerA = await owner(db);
  const ownerB = await owner(db);
  [owned, sameOwner, foreign, orphan] = await Promise.all([
    endpoint(db, ownerA.id), endpoint(db, ownerA.id), endpoint(db, ownerB.id), endpoint(db, null),
  ]);
  anchor = await event(db, owned);
  candidate = await event(db, owned, 'WINDOWS_SECURITY', new Date(+time + 1000));
  const { key, row } = prepareCorrelationRule(definition);
  assert.equal(await db.correlationRule.count(), 0);
  assert.equal(await db.correlationJob.count(), 0);
  assert.equal(await db.correlationFinding.count(), 0);
  const rule = await db.correlationRule.create({ data: { key } });
  version = await db.correlationRuleVersion.create({ data: { ...row, ruleId: rule.id } });
});

after(async () => Promise.all([db?.$disconnect(), upgrade?.$disconnect()]));

test('populated migration preserves Event, policy, Detection, and generated Alert records', async () => {
  const machine = await endpoint(upgrade, (await owner(upgrade)).id);
  const source = await event(upgrade, machine);
  const { key, ...prepared } = prepareBuiltInRule(detectionDefinition());
  const rule = await upgrade.detectionRule.create({ data: { key } });
  const existingVersion = await upgrade.detectionRuleVersion.create({ data: { ruleId: rule.id, ...prepared } });
  const draft = await upgrade.detectionPolicyRevision.create({ data: { revision: 1 } });
  const membership = await upgrade.detectionPolicyRule.create({ data: {
    policyRevisionId: draft.id, ruleId: rule.id, ruleVersionId: existingVersion.id,
  } });
  const policy = await upgrade.detectionPolicyRevision.update({ where: { id: draft.id }, data: { sealedAt: time } });
  const provenance = { endpointId: machine.id, eventId: source.id, policyRevisionId: policy.id };
  await upgrade.detectionJob.create({ data: provenance });
  const detection = await upgrade.detection.create({ data: {
    ...provenance, ruleVersionId: existingVersion.id, severity: 'LOW', confidence: 'LOW', evidence: {}, explanationCode: 'fixture',
  } });
  const alert = await upgrade.alert.create({ data: {
    endpointId: machine.id, sourceEventId: source.id, detectionId: detection.id,
    severity: 'LOW', type: 'fixture', title: 'Historical generated Alert',
  } });
  const activity = await upgrade.alertStatusTransition.findMany({ where: { alertId: alert.id } });
  prismaMigrate('deploy', upgradeUrl, previousMigrationSchema('20261221140000_correlation_late_arrivals'));
  const otherEvent = await event(upgrade, machine, 'WINDOWS_SECURITY');
  const { key: priorKey, row } = prepareCorrelationRule(definition);
  const priorRule = await upgrade.correlationRule.create({ data: { key: priorKey } });
  const priorVersion = await upgrade.correlationRuleVersion.create({ data: { ...row, ruleId: priorRule.id } });
  const jobId = randomUUID();
  const findingId = randomUUID();
  const pair = canonicalEvidence(source.id, otherEvent.id);
  await upgrade.$executeRaw`INSERT INTO "CorrelationJob"
    (id, "endpointId", "ownerId", "anchorEventId", "ruleVersionId", status, attempts, "leaseToken", "leaseExpiresAt")
    VALUES (${jobId}::uuid, ${machine.id}::uuid, ${machine.ownerId}::uuid, ${source.id}::uuid, ${priorVersion.id}::uuid,
      'PROCESSING', 1, gen_random_uuid(), now() + interval '1 minute')`;
  await upgrade.$executeRaw`INSERT INTO "CorrelationFinding"
    (id, "jobId", "endpointId", "ownerId", "ruleVersionId", "firstEventId", "secondEventId", relationship, evidence)
    VALUES (${findingId}::uuid, ${jobId}::uuid, ${machine.id}::uuid, ${machine.ownerId}::uuid, ${priorVersion.id}::uuid,
      ${pair.firstEventId}::uuid, ${pair.secondEventId}::uuid, 'POSSIBLY_SAME_PROCESS_INSTANCE', '{"fixture":true}'::json)`;
  await upgrade.$executeRaw`UPDATE "CorrelationJob" SET status = 'COMPLETED', "finishedAt" = now(),
    "leaseToken" = NULL, "leaseExpiresAt" = NULL WHERE id = ${jobId}::uuid`;
  const [oldJob] = await upgrade.$queryRaw`SELECT * FROM "CorrelationJob" WHERE id = ${jobId}::uuid`;
  const [oldFinding] = await upgrade.$queryRaw`SELECT * FROM "CorrelationFinding" WHERE id = ${findingId}::uuid`;
  prismaMigrate('deploy', upgradeUrl);
  assert.match(prismaMigrate('status', upgradeUrl), /up to date/i);
  assert.deepEqual(await upgrade.event.findUniqueOrThrow({ where: { id: source.id } }), source);
  assert.deepEqual(await upgrade.detectionPolicyRevision.findUniqueOrThrow({ where: { id: policy.id } }), policy);
  assert.deepEqual(await upgrade.detectionPolicyRule.findMany({ where: { policyRevisionId: policy.id } }), [membership]);
  assert.deepEqual(await upgrade.detection.findUniqueOrThrow({ where: { id: detection.id } }), detection);
  assert.deepEqual(await upgrade.alert.findUniqueOrThrow({ where: { id: alert.id } }), alert);
  assert.deepEqual(await upgrade.alertStatusTransition.findMany({ where: { alertId: alert.id } }), activity);
  assert.deepEqual(await upgrade.correlationJob.findUniqueOrThrow({ where: { id: jobId } }),
    { ...oldJob, generation: 0, triggerEventId: null });
  assert.deepEqual(await upgrade.correlationFinding.findUniqueOrThrow({ where: { id: findingId } }), oldFinding);
  assert.equal(await upgrade.correlationFinding.count(), 1);
});

test('rule grammar is strict, bounded, and backed by immutable version rows', async () => {
  for (const bad of [{ code: 'fixture' }, { relationship: 'SAME_PROCESS_INSTANCE' }, { maxCandidates: 65 },
    { windowMs: 30001 }, { maxEvidenceBytes: 1025 }, { confidence: 'HIGH' }, { limitations: ' ' },
    { anchor: { category: 'PROCESS', eventType: 'SECURITY_EVENT_OBSERVED' } }]) {
    assert.throws(() => prepareCorrelationRule({ ...definition, ...bad }));
  }
  assert.throws(() => canonicalEvidence(anchor.id, anchor.id.toUpperCase()));
  assert.deepEqual(canonicalEvidence(anchor.id, candidate.id), canonicalEvidence(candidate.id, anchor.id));
  const { id, createdAt, ...fields } = version;
  await assert.rejects(db.correlationRuleVersion.create({ data: fields }), { code: 'P2002' });
  await assert.rejects(db.correlationRuleVersion.create({ data: { ...fields, version: 2, maxCandidates: 65 } }), /check constraint/i);
  await assert.rejects(db.correlationRuleVersion.update({ where: { id }, data: { windowMs: 1 } }), /immutable/);
  await assert.rejects(db.correlationRuleVersion.delete({ where: { id } }), /immutable/);
});

test('jobs fence owner, anchor, lease and terminal shape; findings fence both evidence references', async () => {
  const data = { endpointId: owned.id, ownerId: owned.ownerId, anchorEventId: anchor.id, ruleVersionId: version.id };
  await assert.rejects(db.correlationJob.create({ data: { ...data, ownerId: foreign.ownerId } }), { code: 'P2003' });
  await assert.rejects(db.correlationJob.create({ data: { ...data, anchorEventId: (await event(db, foreign)).id } }), /outside rule scope/);
  await assert.rejects(db.correlationJob.create({ data: {
    ...data, endpointId: orphan.id, anchorEventId: (await event(db, orphan)).id,
  } }), { code: 'P2003' });
  await assert.rejects(db.correlationJob.create({ data: { ...data, status: 'PROCESSING' } }), /check constraint/i);
  const job = await db.correlationJob.create({ data });
  await assert.rejects(db.correlationJob.create({ data }), { code: 'P2002' });
  const { anchorEventId, ...scope } = data;
  const findingData = { ...scope, jobId: job.id, relationship: version.relationship };
  const withEvidence = (id) => ({ ...findingData, ...canonicalEvidence(anchor.id, id) });
  await assert.rejects(db.correlationFinding.create({ data: withEvidence(candidate.id) }), /outside job or rule scope/);
  await claim(job.id, Date.now() - 1000);
  await assert.rejects(db.correlationFinding.create({ data: withEvidence(candidate.id) }), /outside job or rule scope/);
  const retry = await db.correlationJob.update({ where: { id: job.id }, data: {
    status: 'RETRY', leaseToken: null, leaseExpiresAt: null, failure: 'LEASE_EXPIRED', availableAt: new Date(),
  } });
  const reclaimed = await db.correlationJob.update({ where: { id: job.id }, data: {
    status: 'PROCESSING', attempts: retry.attempts + 1, leaseToken: randomUUID(), leaseExpiresAt: new Date(Date.now() + 60000), failure: null,
  } });
  assert.notEqual(reclaimed.leaseToken, jobData.leaseToken);
  for (const other of [sameOwner, foreign]) {
    await assert.rejects(db.correlationFinding.create({ data: withEvidence((await event(db, other, 'WINDOWS_SECURITY')).id) }),
      /outside job or rule scope/);
  }
  const distant = await event(db, owned, 'WINDOWS_SECURITY', new Date(+time + 2001));
  await assert.rejects(db.correlationFinding.create({ data: withEvidence(distant.id) }), /outside job or rule scope/);
  await assert.rejects(db.correlationFinding.create({ data: { ...withEvidence(candidate.id), ownerId: foreign.ownerId } }),
    /outside job or rule scope/);
  const canonical = withEvidence(candidate.id);
  await assert.rejects(db.correlationFinding.create({ data: {
    ...canonical, firstEventId: canonical.secondEventId, secondEventId: canonical.firstEventId,
  } }), /check constraint/i);
  const concurrent = await Promise.allSettled([1, 2].map(() => db.correlationFinding.create({ data: canonical })));
  assert.equal(concurrent.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.equal(concurrent.find(({ status }) => status === 'rejected').reason.code, 'P2002');
  const finding = concurrent.find(({ status }) => status === 'fulfilled').value;
  await assert.rejects(db.correlationFinding.delete({ where: { id: finding.id } }), /immutable/);
  await assert.rejects(db.event.delete({ where: { id: candidate.id } }),
    (error) => error.code === 'P2003' || /CorrelationFinding_endpointId_.*EventId_fkey/.test(error.message));
  await assert.rejects(db.correlationJob.update({ where: { id: job.id }, data: { ownerId: foreign.ownerId } }), /immutable/);
  await db.correlationJob.update({ where: { id: job.id }, data: {
    status: 'COMPLETED', finishedAt: new Date(), leaseToken: null, leaseExpiresAt: null,
  } });
  await assert.rejects(db.correlationJob.update({ where: { id: job.id }, data: { status: 'PENDING' } }), /immutable/);
});

test('bounded Event and ready-job queries use their indexes on representative disposable fixtures', async (t) => {
  await db.$executeRaw`INSERT INTO "Event" (id, "endpointId", "eventType", category, source, "schemaVersion",
    "producerEventId", "occurredAt", payload)
    SELECT gen_random_uuid(), CASE WHEN i % 2 = 0 THEN ${owned.id}::uuid ELSE ${foreign.id}::uuid END,
      CASE WHEN i % 5 = 0 THEN 'SECURITY_EVENT_OBSERVED' ELSE 'PROCESS_STARTED' END,
      CASE WHEN i % 5 = 0 THEN 'WINDOWS_SECURITY' ELSE 'PROCESS' END,
      CASE WHEN i % 5 = 0 THEN 'windows.eventlog.security' ELSE 'windows.wmi' END,
      1, gen_random_uuid(), ${time}::timestamptz + i * interval '1 second', '{}'::jsonb
    FROM generate_series(1, 30000) i`;
  await db.$executeRaw`INSERT INTO "CorrelationJob" (id, "endpointId", "ownerId", "anchorEventId", "ruleVersionId",
    status, attempts, "finishedAt")
    SELECT gen_random_uuid(), e."endpointId", ${owned.ownerId}::uuid, e.id, ${version.id}::uuid,
      'COMPLETED'::"DetectionJobStatus", 1, now() FROM "Event" e
    WHERE e."endpointId" = ${owned.id}::uuid AND e.category = 'PROCESS' AND e."occurredAt" > ${time} LIMIT 1000`;
  await db.$executeRaw`INSERT INTO "CorrelationJob" (id, "endpointId", "ownerId", "anchorEventId", "ruleVersionId")
    SELECT gen_random_uuid(), e."endpointId", ${owned.ownerId}::uuid, e.id, ${version.id}::uuid
    FROM "Event" e WHERE e."endpointId" = ${owned.id}::uuid AND e.category = 'PROCESS'
      AND NOT EXISTS (SELECT 1 FROM "CorrelationJob" j WHERE j."anchorEventId" = e.id)
    LIMIT 20`;
  await db.$executeRaw`UPDATE "CorrelationJob" SET status = 'PROCESSING', attempts = 1,
    "leaseToken" = gen_random_uuid(), "leaseExpiresAt" = now() - interval '1 second'
    WHERE id IN (SELECT id FROM "CorrelationJob" WHERE status = 'PENDING' LIMIT 4)`;
  await db.$executeRaw`ANALYZE "Event"`;
  await db.$executeRaw`ANALYZE "CorrelationJob"`;
  const [events] = await db.$queryRaw`EXPLAIN (ANALYZE, FORMAT JSON)
    SELECT id FROM "Event" WHERE "endpointId" = ${owned.id}::uuid AND category = 'WINDOWS_SECURITY'
      AND "eventType" = 'SECURITY_EVENT_OBSERVED' AND "occurredAt" BETWEEN ${time} AND ${new Date(+time + 2000)}
    ORDER BY "occurredAt", id LIMIT 65`;
  const [jobs] = await db.$queryRaw`EXPLAIN (ANALYZE, FORMAT JSON)
    SELECT id FROM "CorrelationJob" WHERE status IN ('PENDING', 'RETRY')
      AND "availableAt" <= statement_timestamp() AND attempts < 5
    ORDER BY "availableAt", id LIMIT 16 FOR UPDATE SKIP LOCKED`;
  const [expired] = await db.$queryRaw`EXPLAIN (ANALYZE, FORMAT JSON)
    SELECT id FROM "CorrelationJob" WHERE status = 'PROCESSING' AND "leaseExpiresAt" <= statement_timestamp()
    ORDER BY "leaseExpiresAt", id LIMIT 16 FOR UPDATE SKIP LOCKED`;
  for (const [result, expected, count] of [[events, 'Event_correlation_candidates_idx', 1],
    [jobs, 'CorrelationJob_ready_idx', 16], [expired, 'CorrelationJob_expired_idx', 4]]) {
    const [details] = result['QUERY PLAN'];
    const indexes = [expected, ...(result === events ? [] : ['CorrelationJob_owner_active_idx'])];
    const actual = indexes.find((name) => JSON.stringify(details.Plan).includes(name));
    assert.ok(actual, JSON.stringify(details.Plan));
    assert.equal(details.Plan['Actual Rows'], count);
    t.diagnostic(`${actual}: ${details.Plan['Actual Rows']} rows, ${details['Execution Time']} ms execution`);
  }
});

test('candidate reads isolate owner and endpoint, use occurrence time, and observe only committed arrivals', async () => {
  const machine = await endpoint(db, owned.ownerId);
  const write = (kind, number, target, options) => db.event.create({
    data: { ...observation(kind, number, options), endpointId: target.id },
  });
  const { key, row } = prepareCorrelationRule({ ...evaluationDefinition, key: 'builtin.query-fixture', maxCandidates: 2 });
  const registered = await db.correlationRule.create({ data: { key } });
  const configured = await db.correlationRuleVersion.create({ data: { ...row, ruleId: registered.id } });
  const baseline = await write('process', 30, machine);
  const input = { ownerId: machine.ownerId, endpointId: machine.id, anchorEventId: baseline.id, ruleVersionId: configured.id };
  await write('security', 31, sameOwner);
  await write('security', 32, foreign);
  await write('security', 33, machine, { ms: 2001, payload: { processId: 77 } });
  const inapplicable = await evaluateOwnedCorrelation(db, { ...input, ownerId: foreign.ownerId });
  assert.equal(inapplicable.code, 'ANCHOR_UNAVAILABLE');
  assert.deepEqual(inapplicable, await evaluateOwnedCorrelation(db, { ...input, endpointId: sameOwner.id }));
  assert.deepEqual(inapplicable, await evaluateOwnedCorrelation(db, { ...input, anchorEventId: randomUUID() }));
  assert.equal((await evaluateOwnedCorrelation(db, input)).code, 'NO_ELIGIBLE_CANDIDATES');
  const late = await write('security', 34, machine, { ms: -2000 });
  const matched = await evaluateOwnedCorrelation(db, input);
  assert.equal(matched.outcome, 'MATCH');
  assert.equal(matched.examined, 1);
  assert.equal(matched.evidence[0].eventId, late.id);
  assert.equal(matched.evidence[0].deltaMs, -2000);
  assert.deepEqual(matched, await evaluateOwnedCorrelation(db, input));
  await write('process', 35, machine, { ms: -1000, eventType: 'PROCESS_TERMINATED' });
  assert.equal((await evaluateOwnedCorrelation(db, input)).evidence[0].code, 'INTERVENING_TERMINATION');
  await write('security', 36, machine, { ms: 2000, payload: { processId: 78 } });
  assert.equal((await evaluateOwnedCorrelation(db, input)).examined, 2);
  await write('security', 37, machine, { ms: 0, payload: { processId: 79 } });
  const limited = await evaluateOwnedCorrelation(db, input);
  assert.equal(limited.code, 'CANDIDATE_LIMIT_EXCEEDED');
  assert.equal(limited.incomplete, true);
  assert.equal(limited.examined, 0);
  assert.deepEqual(limited.evidence, []);
});

test('a saturated PostgreSQL lifetime slice prevents conclusions even with few matching candidates', async () => {
  const machine = await endpoint(db, owned.ownerId);
  const { key, row } = prepareCorrelationRule({ ...evaluationDefinition, key: 'builtin.context-fixture' });
  const registered = await db.correlationRule.create({ data: { key } });
  const configured = await db.correlationRuleVersion.create({ data: { ...row, ruleId: registered.id } });
  const baseline = await db.event.create({ data: { ...observation('process', 40), endpointId: machine.id } });
  await db.event.create({ data: { ...observation('security', 41), endpointId: machine.id } });
  await db.event.createMany({ data: Array.from({ length: 64 }, (_, index) => ({
    ...observation('process', 300 + index, { ms: index, payload: { processId: 500 + index } }), endpointId: machine.id,
  })) });
  const result = await evaluateOwnedCorrelation(db, {
    ownerId: machine.ownerId, endpointId: machine.id, anchorEventId: baseline.id, ruleVersionId: configured.id,
  });
  assert.equal(result.outcome, 'INDETERMINATE');
  assert.equal(result.code, 'CONTEXT_LIMIT_EXCEEDED');
  assert.equal(result.matches, 0);
});
