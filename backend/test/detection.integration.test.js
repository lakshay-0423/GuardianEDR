const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { openFixtures, previousMigrationSchema, prismaMigrate } = require('./disposableDatabase');
const { historicalAlertFields } = require('./httpFixture');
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
  const alert = await upgrade.alert.create({
    data: alertData(historicalEndpoint.id, history.id), select: historicalAlertFields,
  });
  prismaMigrate('deploy', upgradeUrl);
  assert.match(prismaMigrate('status', upgradeUrl), /up to date/i);
  assert.deepEqual(await upgrade.event.findUniqueOrThrow({ where: { id: history.id } }), history);
  assert.deepEqual(await upgrade.alert.findUniqueOrThrow({ where: { id: alert.id } }), { ...alert, detectionId: null });
  assert.equal(await upgrade.detectionJob.count(), 0);
  assert.equal(await upgrade.detection.count(), 0);

  const a = await endpoint(inconsistent, null);
  const b = await endpoint(inconsistent, null);
  const wrong = await event(inconsistent, b.id);
  const mismatch = await inconsistent.alert.create({ data: alertData(a.id, wrong.id), select: historicalAlertFields });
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
