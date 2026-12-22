const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { Prisma, PrismaClient } = require('@prisma/client');
const { openFixtures, previousMigrationSchema, prismaMigrate } = require('./disposableDatabase');
const { configureFixture, issueAgentFixture, loopbackServer, closeHttp } = require('./httpFixture');
const { prepareBuiltInRule } = require('../src/validations/detectionRule.validation');
const { registerCrossFamilyRule } = require('../src/services/crossFamilyCorrelationRules');
const { evaluateJob } = require('../src/services/correlationWorker.service');
const queue = require('../src/services/correlationQueue.service');
const detectionDefinition = require('./detectionRule.fixture');
const { observation } = require('./correlationEvaluator.fixture');

const migration = '20261221150000_investigation_cases';
let db, appDb, upgrade, upgradeUrl, http, owner, foreign, endpoint, other, foreignEndpoint, orphan;
let alert, foreignAlert, otherAlert, orphanAlert, detection, finding, agent;
const signup = async () => {
  const result = await call(null, 'POST', '/api/auth/register', {
    email: randomUUID() + '@example.test', password: 'Synthetic cases fixture password 55',
  });
  assert.equal(result.status, 201);
  return { id: result.data.user.id, token: result.data.tokens.accessToken };
};
const call = async (user, method, path, body) => {
  const response = await fetch(http.base + path, { method,
    headers: { ...(user && { authorization: 'Bearer ' + user.token }),
      ...(body && { 'content-type': 'application/json' }) },
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(10000),
  });
  const result = await response.json();
  return { status: response.status, data: result.data, message: result.message, cache: response.headers.get('cache-control') };
};
const machine = (database, ownerId) => database.endpoint.create({ data: {
  ownerId, hostname: randomUUID(), agentId: randomUUID(), deviceUuid: randomUUID(), osName: 'Fixture',
  architecture: 'X64', username: 'fixture', agentVersion: '1',
} });
const legacyAlert = (database, endpointId) => database.alert.create({
  data: { endpointId, severity: 'LOW', type: 'fixture', title: 'Historical Alert' },
});
const casePath = '/api/cases';
const ref = (kind, row) => ({ kind, findingId: row.id });
const createPayload = (findings = []) => ({ endpointId: endpoint.id, requestId: randomUUID(), title: 'Fixture investigation', findings });
const mutation = (expectedRevision) => ({ expectedRevision, requestId: randomUUID() });
const create = async (findings = []) => {
  const response = await call(owner, 'POST', casePath, createPayload(findings));
  assert.equal(response.status, 201);
  return response.data.case;
};
const allRefs = () => [ref('ALERT', alert), ref('DETECTION', detection), ref('CORRELATION_FINDING', finding)];

before(async () => {
  let freshUrl;
  [freshUrl, upgradeUrl] = await openFixtures(['GUARDIAN_CASES_TEST_DATABASE_URL', 'GUARDIAN_CASES_UPGRADE_DATABASE_URL']);
  const responseUpgrade = process.env.GUARDIAN_RESPONSE_SCHEMA_TEST === '1';
  prismaMigrate('deploy', freshUrl, responseUpgrade ? previousMigrationSchema('20261222190000_response_foundation') : undefined);
  prismaMigrate('deploy', upgradeUrl, previousMigrationSchema(migration));
  db = new PrismaClient({ datasourceUrl: freshUrl });
  upgrade = new PrismaClient({ datasourceUrl: upgradeUrl });
  configureFixture(freshUrl);
  appDb = require('../src/config/prisma');
  http = await loopbackServer(require('../src/app'));
  [owner, foreign] = await Promise.all([signup(), signup()]);
  [endpoint, other, foreignEndpoint, orphan] = await Promise.all([
    machine(db, owner.id), machine(db, owner.id), machine(db, foreign.id), machine(db, null),
  ]);
  [alert, foreignAlert, otherAlert, orphanAlert] = await Promise.all(
    [endpoint, foreignEndpoint, other, orphan].map(({ id }) => legacyAlert(db, id)));
  agent = { token: (await issueAgentFixture(db, endpoint)).agentToken };

  const occurrence = Date.now() - 10 * 60 * 1000;
  const source = await db.event.create({ data: {
    ...observation('process', 550), occurredAt: new Date(occurrence), endpointId: endpoint.id,
  } });
  await db.event.create({ data: {
    ...observation('security', 551, { ms: 250 }), occurredAt: new Date(occurrence + 250), endpointId: endpoint.id,
  } });
  const { key, ...versionData } = prepareBuiltInRule(detectionDefinition());
  const rule = await db.detectionRule.create({ data: { key } });
  const version = await db.detectionRuleVersion.create({ data: { ...versionData, ruleId: rule.id } });
  const draft = await db.detectionPolicyRevision.create({ data: { revision: 1 } });
  await db.detectionPolicyRule.create({ data: { policyRevisionId: draft.id, ruleId: rule.id, ruleVersionId: version.id } });
  await db.detectionPolicyRevision.update({ where: { id: draft.id }, data: { sealedAt: new Date() } });
  const provenance = { endpointId: endpoint.id, eventId: source.id, policyRevisionId: draft.id };
  await db.detectionJob.create({ data: provenance });
  detection = await db.detection.create({ data: {
    ...provenance, ruleVersionId: version.id, severity: 'LOW', confidence: 'LOW', evidence: {}, explanationCode: 'fixture',
  } });
  const correlation = await registerCrossFamilyRule(db, 'process-security-start');
  await db.correlationJob.create({ data: { endpointId: endpoint.id, ownerId: owner.id,
    anchorEventId: source.id, ruleVersionId: correlation.id } });
  const [claimed] = await queue.claim(db, 1, 10000);
  assert.equal(await queue.complete(db, claimed, await evaluateJob(db, claimed)), 'COMPLETED');
  finding = await db.correlationFinding.findFirstOrThrow({ where: { jobId: claimed.id } });
  if (responseUpgrade) {
    await create(allRefs());
    const snapshot = async () => Promise.all(['user', 'endpoint', 'event', 'detection', 'alert',
      'investigationCase', 'caseFinding', 'caseActivity', 'alertStatusTransition'].map((model) =>
      db[model].findMany({ orderBy: { id: 'asc' } })));
    const original = await snapshot();
    assert.ok(original.slice(0, 8).every((rows) => rows.length));
    prismaMigrate('deploy', freshUrl);
    assert.deepEqual(await snapshot(), original);
  }
  assert.match(prismaMigrate('status', freshUrl), /up to date/i);
});
require('./responseSchema.fixture')(() => ({ db, endpoint, owner, foreign, foreignEndpoint, orphan }));
after(async () => {
  await closeHttp(http?.server);
  await Promise.all([db?.$disconnect(), appDb?.$disconnect(), upgrade?.$disconnect()]);
});

test('additive populated upgrade preserves existing records and starts with no cases', async () => {
  const identity = await upgrade.user.create({ data: { email: randomUUID() + '@example.test', passwordHash: 'fixture' } });
  const device = await machine(upgrade, identity.id);
  const prior = await legacyAlert(upgrade, device.id);
  const activity = await upgrade.alertStatusTransition.findMany({ where: { alertId: prior.id } });
  prismaMigrate('deploy', upgradeUrl);
  assert.match(prismaMigrate('status', upgradeUrl), /up to date/i);
  assert.deepEqual(await upgrade.alert.findUniqueOrThrow({ where: { id: prior.id } }), prior);
  assert.deepEqual(await upgrade.alertStatusTransition.findMany({ where: { alertId: prior.id } }), activity);
  assert.equal(await upgrade.investigationCase.count(), 0);
});

test('creates cases from each finding family and a mixed set with order-independent replay', async () => {
  assert.equal(await db.alert.count({ where: { detectionId: detection.id } }), 0);
  for (const item of allRefs()) {
    const current = await create([item]);
    const result = await call(owner, 'GET', casePath + '/' + current.id + '/findings');
    assert.deepEqual(result.data.entries.map(({ kind, findingId }) => ({ kind, findingId })), [item]);
  }
  const input = createPayload(allRefs());
  const prior = await Promise.all([call(owner, 'POST', casePath, input), call(owner, 'POST', casePath, input)]);
  assert.deepEqual(prior.map(({ status }) => status).sort(), [200, 201]);
  const id = prior[0].data.case.id;
  assert.equal(prior[1].data.case.id, id);
  assert.equal((await call(owner, 'POST', casePath, { ...input, findings: input.findings.toReversed() })).data.case.id, id);
  assert.equal((await call(owner, 'POST', casePath, { ...input, title: 'Different' })).status, 409);
  assert.equal((await call(owner, 'GET', casePath + '/' + id)).cache, 'no-store');
  assert.equal((await call(owner, 'GET', casePath + '/' + id + '/findings?limit=1')).data.hasMore, true);
  assert.equal((await call(owner, 'GET', casePath + '/' + id + '/findings?kind=DETECTION')).data.entries.length, 1);
  const audit = (await call(owner, 'GET', casePath + '/' + id + '/activity')).data.entries;
  assert.deepEqual(audit.map(({ revision, type, actorId }) => [revision, type, actorId]), [[0, 'CREATED', owner.id]]);
});

test('returns identical hidden-resource errors and enforces endpoint scope in PostgreSQL', async () => {
  const current = await create();
  const path = casePath + '/' + current.id;
  const unavailable = await call(owner, 'GET', casePath + '/' + randomUUID());
  assert.equal(unavailable.status, 404);
  assert.deepEqual(await call(foreign, 'GET', path), unavailable);
  for (const suffix of ['/activity', '/findings']) assert.deepEqual(await call(foreign, 'GET', path + suffix), unavailable);
  assert.deepEqual(await call(foreign, 'PATCH', path + '/status', { ...mutation(0), status: 'CLOSED' }), unavailable);
  assert.equal((await call(agent, 'GET', path)).status, 401);
  assert.equal((await call(agent, 'POST', path + '/findings', { ...mutation(0), ...ref('ALERT', alert) })).status, 401);
  assert.equal((await call(foreign, 'GET', casePath + '?endpointId=' + endpoint.id)).data.entries.length, 0);
  const base = createPayload([]);
  for (const source of [foreignAlert, orphanAlert, otherAlert]) {
    assert.deepEqual(await call(owner, 'POST', casePath, { ...base, findings: [ref('ALERT', source)] }), unavailable);
    assert.deepEqual(await call(owner, 'POST', path + '/findings', { ...mutation(0), ...ref('ALERT', source) }), unavailable);
    await assert.rejects(db.caseFinding.create({ data: {
      caseId: current.id, endpointId: endpoint.id, alertId: source.id, kind: 'ALERT', linkedRevision: 0,
    } }), { code: 'P2003' });
  }
  assert.deepEqual(await call(owner, 'POST', casePath, { ...base, endpointId: orphan.id }), unavailable);
  await assert.rejects(db.investigationCase.create({ data: {
    title: 'Invalid scope', requestId: randomUUID(), endpointId: foreignEndpoint.id, ownerId: owner.id, creatorId: owner.id,
  } }), { code: 'P2003' });
  assert.equal((await call(owner, 'POST', casePath, { ...base, ownerId: foreign.id })).status, 400);
  assert.equal((await call(owner, 'GET', casePath + '?limit=51')).status, 400);
  assert.equal((await call(owner, 'POST', casePath, { ...base, findings: [ref('ALERT', alert), ref('ALERT', alert)] })).status, 400);
});

test('status, linking, unlinking, replay and revision races preserve source and history', async () => {
  const current = await create([ref('ALERT', alert)]);
  const path = casePath + '/' + current.id;
  const before = await db.alert.findUniqueOrThrow({ where: { id: alert.id } });
  const duplicate = await call(owner, 'POST', path + '/findings', { ...mutation(0), ...ref('ALERT', alert) });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.data.case.revision, 0);
  const link = { ...mutation(0), ...ref('DETECTION', detection) };
  const [a, b] = await Promise.all([
    call(owner, 'POST', path + '/findings', link),
    call(owner, 'POST', path + '/findings', { ...mutation(0), ...ref('CORRELATION_FINDING', finding) }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [201, 409]);
  const winning = a.status === 201 ? a : b;
  if (a.status === 201) assert.equal((await call(owner, 'POST', path + '/findings', link)).data.replayed, true);
  const status = (expectedRevision, next) => call(owner, 'PATCH', path + '/status', { ...mutation(expectedRevision), status: next });
  assert.equal((await status(1, 'IN_PROGRESS')).status, 200);
  assert.equal((await status(2, 'OPEN')).status, 409);
  assert.equal((await status(2, 'CLOSED')).status, 200);
  const unlink = mutation(4);
  const assocPath = path + '/findings/' + winning.data.association.id;
  assert.equal((await call(owner, 'DELETE', assocPath, mutation(3))).status, 409);
  assert.equal((await status(3, 'OPEN')).status, 200);
  const removed = await call(owner, 'DELETE', assocPath, unlink);
  assert.equal(removed.status, 200);
  assert.equal(removed.data.association.unlinkedRevision, 5);
  assert.equal((await call(owner, 'DELETE', assocPath, unlink)).data.replayed, true);
  assert.equal((await call(owner, 'GET', path + '/findings')).data.entries.length, 1);
  const relink = await call(owner, 'POST', path + '/findings', { ...mutation(5),
    kind: winning.data.association.kind, findingId: winning.data.association.findingId });
  assert.equal(relink.status, 201);
  assert.notEqual(relink.data.association.id, winning.data.association.id);
  assert.deepEqual(await db.alert.findUniqueOrThrow({ where: { id: alert.id } }), before);
  assert.deepEqual(await db.detection.findUniqueOrThrow({ where: { id: detection.id } }), detection);
  assert.deepEqual(await db.correlationFinding.findUniqueOrThrow({ where: { id: finding.id } }), finding);
  const first = (await call(owner, 'GET', path + '/activity?limit=2')).data;
  assert.deepEqual(first.entries.map(({ revision }) => revision), [6, 5]);
  const next = (await call(owner, 'GET', path + '/activity?before=' + first.nextBefore)).data;
  assert.deepEqual(next.entries.map(({ revision }) => revision), [4, 3, 2, 1, 0]);
  await assert.rejects(db.caseActivity.delete({ where: { id: first.entries[0].id } }), /immutable/);
  await assert.rejects(db.caseFinding.delete({ where: { id: winning.data.association.id } }), /immutable/);
});

test('a mandatory activity write failure rolls back creation and association updates', async () => {
  const current = await create();
  const path = casePath + '/' + current.id;
  await db.$executeRaw`CREATE FUNCTION fixture_case_rejection() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Synthetic case audit rejection'; END $$`;
  await db.$executeRaw`CREATE TRIGGER fixture_case_rejection BEFORE INSERT ON "CaseActivity"
    FOR EACH ROW EXECUTE FUNCTION fixture_case_rejection()`;
  const input = createPayload([ref('ALERT', alert)]);
  try {
    assert.equal((await call(owner, 'POST', casePath, input)).status, 500);
    assert.equal(await db.investigationCase.count({ where: { ownerId: owner.id, requestId: input.requestId } }), 0);
    assert.equal((await call(owner, 'POST', path + '/findings', { ...mutation(0), ...ref('ALERT', alert) })).status, 500);
    assert.equal(await db.caseFinding.count({ where: { caseId: current.id } }), 0);
    assert.equal((await call(owner, 'GET', path)).data.revision, 0);
  } finally {
    await db.$executeRaw`DROP TRIGGER fixture_case_rejection ON "CaseActivity"`;
    await db.$executeRaw`DROP FUNCTION fixture_case_rejection()`;
  }
  assert.equal((await call(owner, 'POST', casePath, input)).status, 201);
});

test('timeline case evidence is deduplicated by Event UUID and membership is pinned across pages', async () => {
  const linkedAlert = await db.alert.create({ data: { endpointId: endpoint.id, sourceEventId: detection.eventId,
    type: 'fixture', severity: 'LOW', title: 'Linked legacy Alert' } });
  const current = await create([...allRefs(), ref('ALERT', linkedAlert)]);
  const path = `${casePath}/${current.id}`;
  assert.equal((await call(owner, 'PATCH', path + '/status', { ...mutation(0), status: 'IN_PROGRESS' })).status, 200);
  const initial = await call(owner, 'GET', path + '/timeline');
  assert.equal(initial.status, 200);
  assert.equal(initial.cache, 'no-store');
  const entries = initial.data.entries;
  assert.deepEqual(new Set(entries.map(({ type }) => type)),
    new Set(['CASE_ACTIVITY', 'CORRELATION_FINDING', 'ALERT', 'DETECTION', 'EVENT']));
  const events = entries.filter(({ type }) => type === 'EVENT');
  assert.equal(events.length, 2);
  const process = events.find(({ source }) => source.id === detection.eventId);
  assert.equal(process.lateArrival, true);
  assert.equal(process.timestampType, 'EVENT_OCCURRENCE');
  assert.ok(process.provenance.ingestedAt > process.timestamp);
  assert.equal(process.provenance.observedAt, null);
  assert.deepEqual(process.related.map(({ type }) => type), ['ALERT', 'CORRELATION_FINDING', 'DETECTION']);
  assert.ok(events.some(({ category, source }) => category === 'WINDOWS_SECURITY' && source.id !== process.source.id));
  assert.ok(entries.some(({ type, provenance }) => type === 'ALERT' && provenance.legacy));
  assert.equal(entries.find(({ type }) => type === 'CORRELATION_FINDING').related.length, 2);
  const categoryPage = await call(owner, 'GET', path + '/timeline?category=WINDOWS_SECURITY');
  assert.deepEqual(new Set(categoryPage.data.entries.map(({ type }) => type)), new Set(['EVENT', 'CORRELATION_FINDING']));
  const activity = (await call(owner, 'GET', path + '/timeline?type=CASE_ACTIVITY')).data.entries;
  assert.deepEqual(activity.map(({ provenance }) => provenance.revision), [1, 0]);

  const first = (await call(owner, 'GET', path + '/timeline?type=EVENT&limit=1')).data;
  const links = (await call(owner, 'GET', path + '/findings?kind=CORRELATION_FINDING')).data.entries;
  assert.equal((await call(owner, 'DELETE', path + '/findings/' + links[0].id, mutation(1))).status, 200);
  const next = (await call(owner, 'GET', path + '/timeline?type=EVENT&limit=1&cursor=' + first.nextCursor)).data;
  assert.equal(next.entries[0].source.id, process.source.id);
  assert.equal(next.entries[0].related.length, 3);
  assert.equal(next.nextCursor, null);
  const refreshed = (await call(owner, 'GET', path + '/timeline?type=EVENT')).data;
  assert.deepEqual(refreshed.entries.map(({ source }) => source.id), [process.source.id]);
  assert.equal(refreshed.entries[0].related.length, 2);
});

test('timeline endpoint cursor handles equal timestamps, late inserts, validation and scope', async () => {
  const path = `/api/endpoints/${other.id}/timeline`;
  const time = new Date(Date.now() - 60_000);
  const ids = [randomUUID(), randomUUID(), randomUUID()].sort().reverse();
  await db.event.createMany({ data: ids.map((id, index) => ({
    ...observation(['file', 'network', 'process'][index], 600 + index), id, occurredAt: time, endpointId: other.id,
  })) });
  const first = (await call(owner, 'GET', path + '?type=EVENT&limit=1')).data;
  assert.equal(first.entries[0].source.id, ids[0]);
  await new Promise((resolve) => setTimeout(resolve, 15));
  await db.event.create({ data: { occurredAt: time, endpointId: other.id, eventType: 'LATE_FIXTURE', payload: {} } });
  const cursor = '?type=EVENT&cursor=' + first.nextCursor;
  const rest = (await call(owner, 'GET', path + cursor)).data;
  assert.deepEqual(rest.entries.map(({ source }) => source.id), ids.slice(1));
  assert.equal((await call(owner, 'GET', path + '?type=EVENT')).data.entries.length, 4);
  assert.equal((await call(owner, 'GET', path + '?category=NETWORK')).data.entries.length, 1);
  assert.equal((await call(owner, 'GET', path + cursor + '&category=FILE')).status, 400);
  assert.equal((await call(owner, 'GET', path + '?cursor=bad')).status, 400);
  assert.equal((await call(owner, 'GET', path + '?type=CASE_ACTIVITY')).status, 400);
  assert.equal((await call(owner, 'GET', path + '?from=2020-01-01T00:00:00Z&to=2020-02-02T00:00:00Z')).status, 400);
  assert.equal((await call(owner, 'GET', path + '?findingId=' + ids[0])).status, 400);
  const hidden = await call(owner, 'GET', `/api/endpoints/${randomUUID()}/timeline`);
  assert.equal(hidden.status, 404);
  assert.deepEqual(await call(foreign, 'GET', path + cursor), hidden);
  assert.deepEqual(await call(owner, 'GET', `/api/endpoints/${orphan.id}/timeline`), hidden);
  const current = await create();
  assert.deepEqual(await call(foreign, 'GET', `${casePath}/${current.id}/timeline`), hidden);
  assert.equal((await call(agent, 'GET', path)).status, 401);
});

test('timeline PostgreSQL plans use the endpoint time and UUID index and bound per-branch output', async (t) => {
  const { timelineQuery } = require('../src/services/investigationTimeline.service');
  const sample = await machine(db, owner.id);
  await db.$executeRaw`INSERT INTO "Event" (id, "endpointId", "eventType", payload, "occurredAt")
    SELECT gen_random_uuid(), ${sample.id}::uuid, 'TIMELINE_FIXTURE', '{}'::jsonb, now() - i * interval '10 seconds'
    FROM generate_series(1, 10000) i`;
  await db.$executeRaw`ANALYZE "Event"`;
  const now = Date.now();
  const window = { scope: 'endpoint', id: sample.id, from: new Date(now - 3600000).toISOString(),
    to: new Date(now).toISOString(), snapshot: new Date(now).toISOString(), type: null, category: null };
  const query = timelineQuery(sample.id, owner.id, window, 26);
  const parsePlan = async (statement) => {
    const [explain] = await db.$queryRaw(Prisma.sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`);
    const [report] = explain['QUERY PLAN'];
    const flatten = (node) => [node, ...(node.Plans ?? []).flatMap(flatten)];
    return [report, flatten(report.Plan)];
  };
  const [report, nodes] = await parsePlan(query);
  const index = nodes.find((node) => node['Index Name'] === 'Event_endpointId_occurredAt_id_idx');
  assert.ok(index);
  assert.ok(index['Actual Rows'] <= 26);
  assert.ok(report.Plan['Actual Rows'] <= 26);
  t.diagnostic(`Endpoint timeline after 10000 Events: ${index['Node Type']} on ${index['Index Name']}, ${index['Actual Rows']} rows, ${report['Execution Time']} ms.`);
  const current = await create(allRefs());
  const [casePlan, caseNodes] = await parsePlan(timelineQuery(endpoint.id, owner.id,
    { ...window, scope: 'case', id: current.id, revision: current.revision }, 26));
  assert.ok(casePlan.Plan['Actual Rows'] <= 26);
  t.diagnostic(`Case timeline with three linked findings: ${casePlan.Plan['Actual Rows']} rows, ${casePlan['Execution Time']} ms, ${new Set(caseNodes.map((node) => node['Node Type'])).size} plan node types.`);
});

test('case dashboard note, audit and correlation reads enforce owner scope and bounded projections', async (t) => {
  const current = await create(allRefs());
  const root = `${casePath}/${current.id}`;
  const timing = performance.now();
  const summary = await call(owner, 'GET', casePath + '/summary');
  assert.equal(summary.status, 200);
  assert.equal(summary.data.correlationFindings, 1);
  assert.ok(summary.data.cases.OPEN > 0);
  assert.ok(summary.data.unreviewedAlerts >= 1);
  t.diagnostic(`Case summary completed in ${Math.round(performance.now() - timing)} ms on the disposable case fixture.`);
  const foreignSummary = await call(foreign, 'GET', casePath + '/summary');
  assert.equal(foreignSummary.data.correlationFindings, 0);
  assert.deepEqual(foreignSummary.data.cases, { OPEN: 0, IN_PROGRESS: 0, CLOSED: 0 });
  const read = '/api/correlation-findings';
  const list = await call(owner, 'GET', read + '?limit=1&endpointId=' + endpoint.id);
  assert.deepEqual(list.data.entries.map(({ id }) => id), [finding.id]);
  const detail = await call(owner, 'GET', read + '/' + finding.id);
  assert.equal(detail.data.rule.id, finding.ruleVersionId);
  assert.equal(detail.cache, 'no-store');
  assert.equal(detail.data.evidence.outcome, 'MATCH');
  assert.ok(detail.data.first.occurredAt && detail.data.second.occurredAt);
  assert.equal(detail.data.first.payload, undefined);
  assert.equal((await call(foreign, 'GET', read + '/' + finding.id)).status, 404);
  assert.deepEqual((await call(foreign, 'GET', read)).data.entries, []);
  assert.equal((await call(owner, 'GET', read + '?limit=51')).status, 400);
  assert.equal((await call(agent, 'GET', read)).status, 401);

  const input = { ...mutation(0), text: '<img src=x onerror=fixture()> Owner note' };
  const endpointPath = root + '/notes';
  const writes = await Promise.all([call(owner, 'POST', endpointPath, input), call(owner, 'POST', endpointPath, input)]);
  assert.deepEqual(writes.map(({ status }) => status).sort(), [200, 201]);
  const note = writes[0].data.note;
  assert.equal(writes[1].data.note.id, note.id);
  assert.equal(note.authorId, owner.id);
  assert.equal((await call(owner, 'POST', endpointPath, { ...input, text: 'Changed' })).status, 409);
  assert.equal((await call(owner, 'POST', endpointPath, { ...mutation(1), text: 'a'.repeat(2001) })).status, 400);
  assert.equal((await call(foreign, 'POST', endpointPath, { ...mutation(1), text: 'Foreign' })).status, 404);
  assert.equal((await call(foreign, 'GET', endpointPath)).status, 404);
  assert.equal((await call(owner, 'GET', endpointPath)).data.entries[0].text, input.text);
  const audit = (await call(owner, 'GET', root + '/activity?type=NOTE_ADDED')).data.entries;
  assert.equal(audit.length, 1);
  assert.equal(audit[0].noteId, note.id);
  assert.equal(audit[0].text, undefined);
  await assert.rejects(db.caseNote.update({ where: { id: note.id }, data: { text: 'Changed' } }), /immutable/);
  if (process.env.GUARDIAN_INVESTIGATION_PROFILE === '1') {
    const timings = {};
    for (const [name, path] of Object.entries({ cases: casePath, detail: root, findings: read,
      activity: root + '/activity', notes: endpointPath, overview: casePath + '/summary',
      caseTimeline: root + '/timeline', endpointTimeline: '/api/endpoints/' + endpoint.id + '/timeline' })) {
      const samples = [];
      for (let i = 0; i < 25; i++) {
        const start = performance.now();
        assert.equal((await call(owner, 'GET', path)).status, 200);
        samples.push(performance.now() - start);
      }
      timings[name] = require('./detectionWorkload.fixture.cjs').stats(samples);
    }
    t.diagnostic(JSON.stringify({ events: await db.event.count(), cases: await db.investigationCase.count(), timings }));
  }
});
