const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { openFixtures, previousMigrationSchema, prismaMigrate } = require('./disposableDatabase');
const { historicalAlertFields, insertHistoricalAlert } = require('./httpFixture');
const { prepareBuiltInRule } = require('../src/validations/detectionRule.validation');
const definition = require('./detectionRule.fixture');

const migration = '20261218100000_detection_foundation';
let db, upgrade, inconsistent, left, right, source, foreignSource;
const endpoint = (client, ownerId) => client.endpoint.create({ data: {
  ownerId, agentId: randomUUID(), deviceUuid: randomUUID(), hostname: randomUUID(), osName: 'Fixture',
  architecture: 'X64', username: 'fixture', agentVersion: '1',
} });
const owner = (client) => client.user.create({ data: { email: randomUUID() + '@example.test', passwordHash: 'fixture' } });
const event = (client, endpointId) => client.event.create({ data: {
  endpointId, eventType: 'PROCESS_STARTED', payload: { processId: 1 },
} });
const alertData = (endpointId, sourceEventId) => ({
  endpointId, sourceEventId, type: 'fixture', title: 'Fixture', severity: 'LOW',
});
const writeVersion = async () => {
  const { key, ...data } = prepareBuiltInRule({ ...definition(), key: 'builtin.fixture-' + randomUUID() });
  const rule = await db.detectionRule.create({ data: { key } });
  const version = await db.detectionRuleVersion.create({ data: { ...data, ruleId: rule.id } });
  return { rule, version };
};
let revision = 0;
const draft = () => db.detectionPolicyRevision.create({ data: { revision: ++revision } });
const seal = (policy) => db.detectionPolicyRevision.update({ where: { id: policy.id }, data: { sealedAt: new Date() } });
const member = (policy, version) => db.detectionPolicyRule.create({ data: {
  policyRevisionId: policy.id, ruleId: version.ruleId, ruleVersionId: version.id,
} });
const jobData = (policy, from = source) => ({ policyRevisionId: policy.id, eventId: from.id, endpointId: from.endpointId });

before(async () => {
  const [freshUrl, upgradeUrl, inconsistentUrl] = await openFixtures([
    'GUARDIAN_DETECTION_TEST_DATABASE_URL', 'GUARDIAN_DETECTION_UPGRADE_DATABASE_URL',
    'GUARDIAN_DETECTION_INCONSISTENT_DATABASE_URL',
  ]);
  prismaMigrate('deploy', freshUrl);
  assert.match(prismaMigrate('status', freshUrl), /up to date/i);
  db = new PrismaClient({ datasourceUrl: freshUrl });
  const freshCounts = await Promise.all([
    db.detectionRule.count(), db.detectionPolicyRevision.count(), db.detectionPolicyActivation.count(),
    db.ownerDetectionActivation.count(), db.detectionJob.count(), db.detection.count(), db.alert.count(),
  ]);
  assert.deepEqual(freshCounts, [0, 0, 0, 0, 0, 0, 0], 'Fresh migrations leave detection and Alerts unconfigured');
  upgrade = new PrismaClient({ datasourceUrl: upgradeUrl });
  inconsistent = new PrismaClient({ datasourceUrl: inconsistentUrl });
  left = await endpoint(db, (await owner(db)).id);
  right = await endpoint(db, (await owner(db)).id);
  source = await event(db, left.id);
  foreignSource = await event(db, right.id);
  const previous = previousMigrationSchema(migration);
  prismaMigrate('deploy', upgradeUrl, previous);
  prismaMigrate('deploy', inconsistentUrl, previous);

  const historicalEndpoint = await endpoint(upgrade, null);
  const history = await event(upgrade, historicalEndpoint.id);
  const alert = await insertHistoricalAlert(upgrade, { ...alertData(historicalEndpoint.id, history.id), status: 'RESOLVED', resolvedAt: new Date('2026-01-01T00:00:00Z') });
  prismaMigrate('deploy', upgradeUrl, previousMigrationSchema('20261219110000_owner_detection_policy'));
  const historicalOwner = await owner(upgrade);
  const historicalOwned = await endpoint(upgrade, historicalOwner.id);
  const ownedEvent = await event(upgrade, historicalOwned.id);
  const ruleId = randomUUID();
  const policyRevisionId = randomUUID();
  const key = 'builtin.historical-owner-migration';
  await upgrade.$executeRaw`INSERT INTO "DetectionRule" (id, key) VALUES (${ruleId}::uuid, ${key})`;
  const { key: ignored, ...prepared } = prepareBuiltInRule({ ...definition(), key });
  assert.equal(ignored, key);
  const historicalRule = await upgrade.detectionRuleVersion.create({ data: { ...prepared, ruleId } });
  const v2 = await upgrade.detectionRuleVersion.create({ data: { ...prepared, ruleId, version: 2 } });
  await upgrade.$executeRaw`INSERT INTO "DetectionPolicyRevision" (id, revision) VALUES (${policyRevisionId}::uuid, 1)`;
  await upgrade.$executeRaw`INSERT INTO "DetectionPolicyRule" ("policyRevisionId", "ruleId", "ruleVersionId", "createAlert")
    VALUES (${policyRevisionId}::uuid, ${ruleId}::uuid, ${historicalRule.id}::uuid, true)`;
  await upgrade.$executeRaw`UPDATE "DetectionPolicyRevision" SET "sealedAt" = clock_timestamp() WHERE id = ${policyRevisionId}::uuid`;
  await upgrade.detectionPolicyActivation.create({ data: { key: 'global', policyRevisionId } });
  const oldJob = await upgrade.detectionJob.create({ data: { policyRevisionId, endpointId: historicalOwned.id, eventId: ownedEvent.id } });
  const oldDetection = await upgrade.detection.create({ data: { policyRevisionId, endpointId: historicalOwned.id,
    eventId: ownedEvent.id, ruleVersionId: historicalRule.id, severity: 'LOW', confidence: 'LOW',
    evidence: { processId: 1 }, explanationCode: 'fixture' } });
  const generated = await insertHistoricalAlert(upgrade, { ...alertData(historicalOwned.id, ownedEvent.id), detectionId: oldDetection.id });
  prismaMigrate('deploy', upgradeUrl, previousMigrationSchema('20261220130000_alert_activity_history'));
  const transition = { id: randomUUID(), requestId: randomUUID(), changedAt: new Date('2026-12-20T10:00:00.123Z') };
  await upgrade.$executeRaw`INSERT INTO "AlertStatusTransition"
    ("id", "alertId", "ownerId", "actorId", "requestId", "revision", "previousStatus", "status", "changedAt", "reason")
    VALUES (${transition.id}::uuid, ${generated.id}::uuid, ${historicalOwner.id}::uuid, ${historicalOwner.id}::uuid,
      ${transition.requestId}::uuid, 1, 'OPEN', 'ACKNOWLEDGED', ${transition.changedAt}, 'fixture review')`;
  await upgrade.$executeRaw`UPDATE "Alert" SET "status" = 'ACKNOWLEDGED', "statusRevision" = 1,
    "statusChangedAt" = ${transition.changedAt} WHERE "id" = ${generated.id}::uuid`;
  prismaMigrate('deploy', upgradeUrl);
  assert.match(prismaMigrate('status', upgradeUrl), /up to date/i);
  assert.deepEqual(await upgrade.event.findUniqueOrThrow({ where: { id: history.id } }), history);
  assert.deepEqual(await upgrade.alert.findUniqueOrThrow({ where: { id: alert.id } }), { ...alert, detectionId: null, statusRevision: 0, statusChangedAt: null });
  assert.deepEqual(await upgrade.detectionJob.findUnique({ where: { id: oldJob.id } }), oldJob);
  assert.deepEqual(await upgrade.detection.findUnique({ where: { id: oldDetection.id } }), oldDetection);
  assert.deepEqual(await upgrade.alert.findUnique({ where: { id: generated.id } }), {
    ...generated, status: 'ACKNOWLEDGED', statusRevision: 1, statusChangedAt: transition.changedAt,
  });
  assert.deepEqual(await upgrade.alertStatusTransition.findMany(), [{
    ...transition, alertId: generated.id, ownerId: historicalOwner.id, actorId: historicalOwner.id, actorType: 'USER',
    type: 'STATUS_CHANGED', revision: 1, sequence: 1, previousStatus: 'OPEN', status: 'ACKNOWLEDGED', reason: 'fixture review',
    noteId: null, disposition: null, previousDisposition: null,
  }]);
  assert.deepEqual(await upgrade.detectionRuleVersion.findUnique({ where: { id: historicalRule.id } }), historicalRule);
  assert.deepEqual(await upgrade.detectionRuleVersion.findUnique({ where: { id: v2.id } }), v2);
  assert.equal((await upgrade.detectionPolicyActivation.findUnique({ where: { key: 'global' } })).policyRevisionId, policyRevisionId);

  const a = await endpoint(inconsistent, null);
  const b = await endpoint(inconsistent, null);
  const wrong = await event(inconsistent, b.id);
  const mismatch = await insertHistoricalAlert(inconsistent, alertData(a.id, wrong.id));
  assert.throws(() => prismaMigrate('deploy', inconsistentUrl), /Fixture migration deploy failed/);
  assert.deepEqual(await inconsistent.alert.findUniqueOrThrow({
    where: { id: mismatch.id }, select: historicalAlertFields,
  }), mismatch);
  const [state] = await inconsistent.$queryRaw`SELECT to_regclass('"DetectionRule"') IS NULL AS untouched`;
  assert.equal(state.untouched, true);
  const [journal] = await inconsistent.$queryRaw`SELECT finished_at FROM "_prisma_migrations" WHERE migration_name = ${migration}`;
  assert.equal(journal.finished_at, null);
});

after(async () => {
  await Promise.all([db, upgrade, inconsistent].filter(Boolean).map((client) => client.$disconnect()));
});

test('rule keys and per-rule versions are unique and PostgreSQL rejects version mutation', async () => {
  const { rule, version } = await writeVersion();
  await assert.rejects(db.detectionRule.create({ data: { key: rule.key } }), { code: 'P2002' });
  const { ruleId, category, definition: body } = version;
  await assert.rejects(db.detectionRuleVersion.create({ data: { ruleId, category, definition: body, version: 1 } }), { code: 'P2002' });
  await db.detectionRuleVersion.create({ data: { ruleId, category, definition: body, version: 2 } });
  await assert.rejects(db.detectionRuleVersion.update({ where: { id: version.id }, data: { definition: {} } }), /immutable/);
  await assert.rejects(db.detectionRuleVersion.delete({ where: { id: version.id } }), /immutable/);
});

test('sealed policy pins membership and global activation rejects drafts', async () => {
  const policy = await draft();
  const { version } = await writeVersion();
  await member(policy, version);
  const activate = () => db.detectionPolicyActivation.create({ data: { key: 'global', policyRevisionId: policy.id } });
  await assert.rejects(activate(), /wrong sealing state/);
  await seal(policy);
  await activate();
  await assert.rejects(member(policy, (await writeVersion()).version), /wrong sealing state/);
  await assert.rejects(db.detectionPolicyRule.deleteMany({ where: { policyRevisionId: policy.id } }), /immutable/);
});

test('concurrent duplicate jobs and multiple automatic revisions are rejected', async () => {
  const policy = await seal(await draft());
  const second = await seal(await draft());
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => db.detectionJob.create({ data: jobData(policy) })));
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.ok(results.filter(({ status }) => status === 'rejected').every(({ reason }) => reason.code === 'P2002'));
  await assert.rejects(db.detectionJob.create({ data: jobData(second) }), { code: 'P2002' });
  await db.detectionJob.create({ data: { ...jobData(second), mode: 'REPLAY_RESULTS' } });
  await assert.rejects(db.detectionJob.create({ data: { ...jobData(second, foreignSource), endpointId: left.id } }), { code: 'P2003' });
  await assert.rejects(db.detectionJob.create({ data: { ...jobData(second, foreignSource), status: 'PROCESSING' } }), /check constraint/i);
});

test('detection provenance and generated alert identity are enforced', async () => {
  const policy = await draft();
  const { version } = await writeVersion();
  await member(policy, version);
  await seal(policy);
  await db.detectionJob.create({ data: { ...jobData(policy), mode: 'REPLAY_ALERTS' } });
  const data = { ...jobData(policy), ruleVersionId: version.id, severity: 'LOW', confidence: 'LOW',
    evidence: { processId: 1 }, explanationCode: 'fixture.match' };
  await assert.rejects(db.detection.create({ data: { ...data, endpointId: right.id } }), { code: 'P2003' });
  await assert.rejects(db.detection.create({ data: { ...data, ruleVersionId: (await writeVersion()).version.id } }), { code: 'P2003' });
  const detection = await db.detection.create({ data });
  await assert.rejects(db.detection.create({ data }), { code: 'P2002' });
  await assert.rejects(db.alert.create({ data: { ...alertData(left.id, null), detectionId: detection.id } }), /check constraint/i);
  const generated = { ...alertData(left.id, source.id), detectionId: detection.id };
  await assert.rejects(db.alert.create({ data: { ...generated, endpointId: right.id, sourceEventId: foreignSource.id } }), { code: 'P2003' });
  const alert = await db.alert.create({ data: generated });
  await assert.rejects(db.alert.create({ data: generated }), { code: 'P2002' });
  await assert.rejects(db.alert.update({ where: { id: alert.id }, data: { detectionId: null } }), /immutable/);
  await assert.rejects(db.alert.delete({ where: { id: alert.id } }), /immutable/);
  await db.alert.update({ where: { id: alert.id }, data: { status: 'ACKNOWLEDGED' } });
  await assert.rejects(db.event.delete({ where: { id: source.id } }),
    (error) => error.code === 'P2003' || /Generated alert identity is immutable/.test(error.message));
  assert.deepEqual(await db.event.findUniqueOrThrow({ where: { id: source.id } }), source);
  await assert.rejects(db.detection.delete({ where: { id: detection.id } }),
    (error) => error.code === 'P2003' || error.message.includes('Alert_detectionId_endpointId_sourceEventId_fkey'));
});

test('legacy alert links enforce endpoint equality and preserve null-on-delete behavior', async () => {
  await assert.rejects(db.alert.create({ data: alertData(right.id, source.id) }), { code: 'P2003' });
  const temporary = await event(db, right.id);
  const linked = await db.alert.create({ data: alertData(right.id, temporary.id) });
  await db.event.delete({ where: { id: temporary.id } });
  const saved = await db.alert.findUniqueOrThrow({ where: { id: linked.id } });
  assert.equal(saved.sourceEventId, null);
  assert.equal(saved.endpointId, right.id);
  const [constraint] = await db.$queryRaw`SELECT convalidated AS valid, pg_get_constraintdef(oid) AS definition
    FROM pg_constraint WHERE conname = 'Alert_source_event_endpoint_fkey' AND conrelid = '"Alert"'::regclass`;
  assert.equal(constraint.valid, true);
  assert.match(constraint.definition, /FOREIGN KEY \("endpointId", "sourceEventId"\).*ON DELETE SET NULL \("sourceEventId"\)/);
});
