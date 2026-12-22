const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const queue = require('../src/services/correlationQueue.service');
const { evaluateJob } = require('../src/services/correlationWorker.service');

module.exports = async ({ prisma, owner, foreign, endpoint, source, version, matches, browserOnlyIds,
  call, base, wait, t, agentBearer }) => {
  const endpointId = endpoint.id;
  const events = await prisma.event.findMany({ where: { endpointId, id: { notIn: browserOnlyIds } },
    orderBy: { id: 'asc' } });
  const ids = events.map((e) => e.id);
  const scope = { endpointId, eventId: { in: ids } };
  await wait('final native Detection drain', async () =>
    await prisma.detectionJob.count({ where: { ...scope, status: 'COMPLETED' } }) === ids.length);
  const detections = await prisma.detection.findMany({ where: scope, include: { alerts: true } });
  assert.ok(detections.every((d) => d.alerts.length === 1 && d.alerts[0].sourceEventId === d.eventId));
  const process = events.find((e) => e.category === 'PROCESS' && detections.some((d) => d.eventId === e.id));
  const detection = detections.find((d) => d.eventId === process.id);
  const [alert] = detection.alerts;
  // Explicit fixture pin. No application-wide scheduling or historical sweep.
  await prisma.correlationJob.create({ data: { endpointId, ownerId: owner.id,
    anchorEventId: source.id, ruleVersionId: version.id } });
  const [job] = await queue.claim(prisma, 1, 30000);
  const plan = await evaluateJob(prisma, job);
  assert.equal(await queue.complete(prisma, job, plan), 'COMPLETED');
  const findings = await prisma.correlationFinding.findMany({ where: { jobId: job.id } });
  assert.deepEqual(findings.map((f) => f.evidence.eventId).sort(), matches.map((m) => m.eventId).sort());
  const [finding] = findings;
  t.diagnostic(JSON.stringify({ phase: 'phase7', events: events.map(({ id, category, source }) => ({ id, category, source })),
    excluded: browserOnlyIds.length, detections: detections.length, alerts: detections.length, correlations: findings.length }));

  const page = owner.page;
  const region = (name) => page.getByRole('region', { name, exact: true });
  const click = (root, name) => root.getByRole('button', { name, exact: true }).click();
  const confirm = () => page.once('dialog', (dialog) => dialog.accept());
  const path = '/alerts/' + alert.id;
  await page.goto(base + path);
  const lifecycle = region('Alert lifecycle');
  const history = region('Alert activity');
  await click(lifecycle, 'Acknowledge');
  await lifecycle.getByText('ACKNOWLEDGED', { exact: true }).waitFor();
  const notes = region('Analyst notes');
  const note = 'Controlled local fixture reviewed';
  await notes.getByLabel('New note').fill(note);
  await click(notes, 'Add note');
  await notes.getByText(note, { exact: true }).waitFor();
  const triage = region('Alert disposition');
  await triage.getByLabel('New disposition').selectOption('BENIGN_EXPECTED_ACTIVITY');
  await triage.getByLabel('Disposition explanation').fill(note);
  await click(triage, 'Save disposition');
  for (const text of ['Alert created', 'Note added', 'Disposition changed']) await history.getByText(text, { exact: true }).waitFor();
  const readActivity = () => prisma.alertStatusTransition.findMany({ where: { alertId: alert.id }, orderBy: { sequence: 'asc' } });
  const activity = await readActivity();
  assert.deepEqual(activity.map((row) => row.type), ['ALERT_CREATED', 'STATUS_CHANGED', 'NOTE_ADDED', 'DISPOSITION_CHANGED']);
  assert.equal(activity.at(-1).disposition, 'BENIGN_EXPECTED_ACTIVITY');

  await click(page, 'Create investigation case');
  await page.getByLabel('Case title').fill('Native fixture review');
  confirm();
  await click(page, 'Create case');
  const details = region('Case details');
  await details.getByRole('heading', { name: 'Native fixture review' }).waitFor();
  const caseId = new URL(page.url()).pathname.split('/').at(-1);
  await click(details, 'Correlation findings');
  await click(details, 'Choose owned finding');
  await details.getByLabel('Owned finding').selectOption(finding.id);
  confirm();
  await click(details, 'Associate finding');
  await details.getByRole('link', { name: finding.id }).click();
  await region('Correlation findings').getByText('LIMITED', { exact: true }).waitFor();
  for (const id of [finding.firstEventId, finding.secondEventId]) {
    if (id === finding.secondEventId) {
      await page.goto(base + '/correlation-findings/' + finding.id);
      await region('Correlation findings').getByRole('heading', { name: 'Supporting observations' }).waitFor();
    }
    await page.locator('a[href="/investigation/events/' + id + '"]').first().click();
    await region('Source Event').getByText(id, { exact: true }).waitFor();
  }
  await page.goto(base + '/cases/' + caseId);
  await details.getByRole('heading', { name: 'Native fixture review' }).waitFor();
  await details.getByLabel('New case status').selectOption('IN_PROGRESS');
  confirm();
  await click(details, 'Change status');
  await details.getByText('in progress', { exact: true }).waitFor();
  await page.reload();
  await details.getByText('in progress', { exact: true }).waitFor();
  await details.getByRole('link', { name: 'Open full timeline' }).click();
  const timeline = region('Investigation timeline');
  for (const id of [process.id, finding.firstEventId, finding.secondEventId]) {
    await timeline.getByRole('link', { name: 'Open Event', exact: true })
      .and(timeline.locator('a[href="/investigation/events/' + id + '"]')).waitFor();
  }
  const hidden = { bearer: foreign.bearer, status: 404 };
  for (const route of [path + '/notes', path + '/activity', '/cases/' + caseId, '/cases/' + caseId + '/timeline',
    '/correlation-findings/' + finding.id, '/endpoints/' + endpointId + '/timeline']) {
    await call('/api' + route, hidden);
    await call('/api' + route, { bearer: agentBearer(), status: 401 });
  }
  await call('/api/cases/' + caseId + '/findings', { ...hidden, body: { requestId: randomUUID(),
    expectedRevision: 2, kind: 'ALERT', findingId: alert.id } });
  assert.equal(foreign.messages.some((hint) => hint.endpointId === endpointId), false);
  const { producerEventId: eventId, occurredAt, eventType, category, payload, schemaVersion } = process;
  await wait('native Alert producer replay', async () => {
    const reply = await fetch(base + '/api/agent/events/batch', { method: 'POST',
      headers: { authorization: 'Bearer ' + agentBearer(), 'content-type': 'application/json' },
      body: JSON.stringify({ events: [{ eventId, occurredAt, eventType, category, payload, schemaVersion, source: process.source }] }) });
    if (reply.status === 401) return false;
    assert.equal(reply.status, 200);
    assert.equal((await reply.json()).data.results[0].status, 'duplicate');
    return true;
  });
  assert.deepEqual(await readActivity(), activity);
  assert.equal((await prisma.alert.findUniqueOrThrow({ where: { id: alert.id } })).status, 'ACKNOWLEDGED');
  assert.deepEqual(await prisma.event.findUnique({ where: { id: process.id } }), process);
  assert.deepEqual((await prisma.detection.findUniqueOrThrow({ where: { id: detection.id } })).evidence, detection.evidence);
  t.diagnostic('Native analyst workflow, case timeline, isolation, replay and unchanged evidence verified.');
};
