const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { test } = require('node:test');
const express = require('express');
const { chromium } = require('../../frontend/node_modules/playwright');
const { openFixtures, prismaMigrate } = require('./disposableDatabase');
const { closeHttp, configureFixture, loopbackServer } = require('./httpFixture');

test('Chromium verifies login, isolation, notification delivery, logout, switching and reconnect', { timeout: 90000 }, async (t) => {
  const [url] = await openFixtures(['GUARDIAN_BROWSER_TEST_DATABASE_URL']);
  prismaMigrate('deploy', url);
  const frontend = express();
  frontend.use(express.static(path.resolve(__dirname, '../../frontend/dist')));
  frontend.get(['/login', '/events', '/alerts', '/detection-rules'], (req, res) => res.sendFile(path.resolve(__dirname, '../../frontend/dist/index.html')));
  let backend, dropAlertAck = false;
  const { server, base } = await loopbackServer((req, res) => {
    if (dropAlertAck && req.url === '/api/agent/events/batch') {
      const end = res.end;
      res.end = function (body, ...args) {
        if (res.statusCode === 200 && JSON.parse(body).data.results.every(({ status }) => status === 'accepted')) {
          dropAlertAck = false;
          req.socket.destroy();
          return this;
        }
        return end.call(this, body, ...args);
      };
    }
    (req.url.startsWith('/api/') ? backend : frontend)(req, res);
  });
  let manager, browser, prisma;
  t.after(async () => {
    try { await browser?.close(); } finally {
      manager?.close();
      await closeHttp(server);
      await prisma?.$disconnect();
    }
  });
  configureFixture(url, { WS_ALLOWED_ORIGINS: base, ENDPOINT_STATUS_CHECK_INTERVAL_SECONDS: '1',
    DETECTION_SCHEDULING_ENABLED: 'true' });
  backend = require('../src/app');
  prisma = require('../src/config/prisma');
  manager = require('../src/websocket').initializeWebSocketServer(server);
  const post = async (route, body, headers = {}) => {
    const response = await fetch(base + route, { method: 'POST',
      headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    assert.equal(response.status, 201, route);
    return (await response.json()).data;
  };
  const fixture = async (letter) => {
    const credentials = { email: `browser-${letter}@example.test`, password: `Synthetic R4 password ${letter}` };
    const { tokens } = await post('/api/auth/register', credentials);
    return { credentials, tokens };
  };
  const enroll = async (user, hostname) => {
    const { token } = await post('/api/enrollment-tokens', {}, { authorization: `Bearer ${user.tokens.accessToken}` });
    const { endpointId, agentToken } = await post('/api/agent/register', {
      hostname, operatingSystem: 'Synthetic Windows', deviceUuid: randomUUID(), architecture: 'X64',
      username: 'fixture', agentVersion: '1',
    }, { 'x-enrollment-token': token });
    return { endpointId, agentToken };
  };
  const [a, b] = await Promise.all(['a', 'b'].map(fixture));
  const [ea, eb] = await Promise.all([enroll(a, 'fixture-host-a'), enroll(b, 'fixture-host-b')]);
  await enroll(b, 'fixture-host-b-second');
  await prisma.event.createMany({ data: [ea, eb].map((endpoint, i) => ({
    endpointId: endpoint.endpointId, eventType: 'PROCESS_STARTED', payload: { processName: `fixture-process-${i}` },
  })) });
  browser = await chromium.launch(process.env.GUARDIAN_CHROMIUM_CHANNEL ? { channel: process.env.GUARDIAN_CHROMIUM_CHANNEL } : {});
  t.diagnostic(`Chromium ${browser.version()}`);
  const context = async () => {
    const ctx = await browser.newContext();
    await ctx.addInitScript(() => {
      window.fixtureSockets = [];
      window.fixtureAlertHints = 0;
      const Native = window.WebSocket;
      window.WebSocket = class extends Native {
        constructor(...args) {
          super(...args);
          window.fixtureSockets.push(this);
          this.addEventListener('message', ({ data }) => {
            if (typeof data === 'string' && JSON.parse(data).type === 'alert.created') window.fixtureAlertHints++;
          });
        }
      };
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(10000);
    return page;
  };
  const [pa, pb] = await Promise.all([context(), context()]);
  const login = async (page, user) => {
    await page.getByLabel('Email address').fill(user.credentials.email);
    await page.getByLabel('Password').fill(user.credentials.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByText('Realtime connected', { exact: true }).waitFor();
  };
  const verifyInventory = async (page, own, hidden, count) => {
    await page.getByText(own, { exact: true }).waitFor();
    assert.equal(await page.getByText(hidden, { exact: true }).count(), 0);
    const summary = page.getByRole('region', { name: 'Endpoint security summary' });
    assert.match(await summary.innerText(), new RegExp(`Total endpoints\\s+${count}(?:\\s|$)`));
  };
  for (const page of [pa, pb]) await page.goto(base + '/events');
  await pa.getByLabel('Email address').fill(a.credentials.email);
  await pa.getByLabel('Password').fill('Synthetic incorrect password');
  await pa.getByRole('button', { name: 'Sign in' }).click();
  await pa.getByRole('alert').getByText('Invalid email or password').waitFor();
  await Promise.all([login(pa, a), login(pb, b)]);
  await verifyInventory(pa, 'fixture-host-a', 'fixture-host-b', 1);
  await verifyInventory(pb, 'fixture-host-b', 'fixture-host-a', 2);
  const row = pa.getByRole('row', { name: /fixture-host-a/ });
  await row.getByRole('cell', { name: 'unknown', exact: true }).waitFor();
  await prisma.endpoint.update({ where: { id: ea.endpointId }, data: { containment: 'ISOLATED' } });
  const heartbeat = async () => {
    const response = await fetch(base + '/api/agent/heartbeat', {
      method: 'POST',
      headers: { authorization: `Bearer ${ea.agentToken}`, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(response.status, 200);
    await response.json();
  };
  await heartbeat();
  await row.getByRole('cell', { name: 'online', exact: true }).waitFor();
  await row.getByRole('cell', { name: 'Isolation recorded', exact: true }).waitFor();
  const aSummary = pa.getByRole('region', { name: 'Endpoint security summary' });
  assert.match(await aSummary.innerText(), /Online endpoints\s+1\s/);
  assert.match(await aSummary.innerText(), /Isolation recorded\s+1\s/);
  assert.match(await pb.getByRole('region', { name: 'Endpoint security summary' }).innerText(), /Isolation recorded\s+0\s/);
  await prisma.endpoint.update({ where: { id: ea.endpointId }, data: { heartbeatReceivedAt: new Date(0) } });
  await row.getByRole('cell', { name: 'offline', exact: true }).waitFor();
  await row.getByRole('cell', { name: 'Isolation recorded', exact: true }).waitFor();
  await heartbeat();
  await row.getByRole('cell', { name: 'online', exact: true }).waitFor();
  for (const [page, own, hidden] of [[pa, 0, 1], [pb, 1, 0]]) {
    await page.getByRole('link', { name: /Event logs/ }).click();
    await page.getByText(`fixture-process-${own}`, { exact: true }).waitFor();
    assert.equal(await page.getByText(`fixture-process-${hidden}`, { exact: true }).count(), 0);
    await page.getByLabel('Event type').selectOption('PROCESS_TERMINATED');
    await page.getByText('No matching events').waitFor();
    await page.getByRole('link', { name: /Overview/ }).click();
    await page.getByText('Realtime connected', { exact: true }).waitFor();
  }
  await enroll(a, 'fixture-live-a');
  await verifyInventory(pa, 'fixture-live-a', 'fixture-host-b', 2);
  await enroll(b, 'fixture-live-b');
  await verifyInventory(pb, 'fixture-live-b', 'fixture-live-a', 3);

  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  let seen;
  const retry = new Promise((resolve) => { seen = resolve; });
  await pa.route('**/api/websocket/ticket', async (route) => {
    seen();
    await hold;
    await route.continue();
  });
  try {
    await pa.evaluate(() => window.fixtureSockets.at(-1).close());
    await pa.getByText('Reconnecting realtime').waitFor();
    await retry;
    await enroll(a, 'fixture-missed-a');
    assert.equal(await pa.getByText('fixture-missed-a', { exact: true }).count(), 0);
  } finally { release(); }
  await pa.getByText('Realtime connected', { exact: true }).waitFor();
  await verifyInventory(pa, 'fixture-missed-a', 'fixture-host-b', 3);
  const socketPaths = await pa.evaluate(() => window.fixtureSockets.map(({ url }) => new URL(url).pathname + new URL(url).search));
  assert.ok(socketPaths.length >= 2 && socketPaths.every((value) => value === '/ws'));
  await pa.unroute('**/api/websocket/ticket');
  for (const page of [pa, pb]) {
    await page.getByRole('link', { name: 'Alerts', exact: true }).click();
    await page.getByText('No alerts found.', { exact: true }).waitFor();
    await page.getByText('Realtime connected', { exact: true }).waitFor();
  }
  const rules = require('./detectionEvaluator.fixture');
  const { registerBuiltInRule } = require('../src/services/builtInRuleRegistry');
  const { evaluateJob } = require('../src/services/detectionWorker.service');
  const { materializeAlerts } = require('../src/services/alert.service');
  const queue = require('../src/services/detectionQueue.service');
  const wires = Object.values(require('./fixtures/telemetry-v1.json')).map((wire) => ({ ...wire, eventId: randomUUID() }));
  const explanationPolicy = {
    severityRationale: 'Limited-impact fixture observation.',
    confidenceRationale: 'Configured metadata matched.',
    limitations: 'Synthetic observation.',
    guidance: '<img src=x onerror=window.fixtureUnsafe=1>',
  };
  const policy = await prisma.detectionPolicyRevision.create({ data: { revision: 1 } });
  for (const wire of wires) {
    const rule = await registerBuiltInRule(prisma, { ...rules.ruleFor(wire), key: 'builtin.alert-fixture.' + wire.category.toLowerCase().replaceAll('_', '-'),
      title: 'Browser alert ' + wire.category, severity: 'LOW', explanationPolicy });
    await prisma.detectionPolicyRule.create({ data: { policyRevisionId: policy.id, ruleId: rule.ruleId, ruleVersionId: rule.id, createAlert: true } });
  }
  const silent = await registerBuiltInRule(prisma, { ...rules.ruleFor(wires[0]), key: 'builtin.alert-fixture.silent', title: 'Silent matching rule' });
  await prisma.detectionPolicyRule.create({ data: { policyRevisionId: policy.id, ruleId: silent.ruleId, ruleVersionId: silent.id } });
  await prisma.detectionPolicyRevision.update({ where: { id: policy.id }, data: { sealedAt: new Date() } });
  await prisma.detectionPolicyActivation.create({ data: { key: 'global', policyRevisionId: policy.id } });
  const ingest = () => fetch(base + '/api/agent/events/batch', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${ea.agentToken}` },
    body: JSON.stringify({ events: wires }),
  });
  dropAlertAck = true;
  await assert.rejects(ingest(), /fetch failed/);
  assert.equal(dropAlertAck, false);
  const jobs = await queue.claim(prisma, 8, 30000);
  assert.equal(jobs.length, 4);
  const plans = await Promise.all(jobs.map((job) => evaluateJob(prisma, job)));
  await prisma.$executeRaw`CREATE FUNCTION fixture_alert_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Synthetic alert rollback'; END $$`;
  await prisma.$executeRaw`CREATE TRIGGER fixture_alert_failure BEFORE INSERT ON "Alert"
    FOR EACH ROW EXECUTE FUNCTION fixture_alert_failure()`;
  try {
    await assert.rejects(queue.complete(prisma, jobs[0], plans[0]), /Synthetic alert rollback/);
    assert.equal(await prisma.detection.count(), 0);
    assert.equal(await prisma.alert.count(), 0);
    assert.equal((await prisma.detectionJob.findUniqueOrThrow({ where: { id: jobs[0].id } })).status, 'PROCESSING');
  } finally {
    await prisma.$executeRaw`DROP TRIGGER fixture_alert_failure ON "Alert"`;
    await prisma.$executeRaw`DROP FUNCTION fixture_alert_failure()`;
  }
  const at = performance.now();
  const competing = await Promise.all([queue.complete(prisma, jobs[0], plans[0]), queue.complete(prisma, jobs[0], plans[0])]);
  assert.deepEqual(competing.sort(), ['COMPLETED', 'STALE']);
  for (const [index, job] of jobs.entries()) {
    if (index > 0) assert.equal(await queue.complete(prisma, job, plans[index]), 'COMPLETED');
  }
  const materializationMs = Math.round(performance.now() - at);
  assert.equal(await prisma.detection.count(), 5);
  assert.equal(await prisma.alert.count(), 4);
  const repeated = await ingest();
  assert.ok((await repeated.json()).data.results.every(({ status }) => status === 'duplicate'));
  assert.equal((await queue.claim(prisma, 8, 30000)).length, 0);
  assert.equal(await prisma.event.count({ where: { producerEventId: { in: wires.map(({ eventId }) => eventId) } } }), 4);
  assert.equal(await prisma.detectionJob.count(), 4);
  const title = 'Browser alert PROCESS';
  const processAlert = await prisma.alert.findFirstOrThrow({ where: { title } });
  await pa.getByRole('row', { name: /Browser alert PROCESS/ }).getByText('LOW', { exact: true }).waitFor();
  await pa.getByRole('row', { name: /Browser alert PROCESS/ }).getByText('OPEN', { exact: true }).waitFor();
  await pa.getByRole('button', { name: title }).click();
  await pa.getByText('builtin.alert-fixture.process v1', { exact: true }).waitFor();
  await pa.getByText(explanationPolicy.guidance, { exact: true }).waitFor();
  assert.equal(await pa.evaluate(() => window.fixtureUnsafe), undefined);
  assert.equal(await pa.getByRole('region', { name: 'Alert details' }).locator('img').count(), 0);
  await pa.waitForFunction(() => window.fixtureAlertHints === 4);
  assert.equal(await pb.evaluate(() => window.fixtureAlertHints), 0);
  assert.equal(await pb.getByRole('button', { name: title }).count(), 0);
  const get = (user, route) => fetch(base + route, { headers: { authorization: `Bearer ${user.tokens.accessToken}` } });
  for (const item of await prisma.alert.findMany()) {
    const { data } = await (await get(a, `/api/alerts/${item.id}`)).json();
    const wire = wires.find(({ eventId }) => eventId === data.sourceEvent.producerEventId);
    assert.ok(wire);
    assert.equal(data.endpoint.id, ea.endpointId);
    assert.equal(data.sourceEvent.category, wire.category);
    assert.equal(data.detection.policyRule.ruleVersion.version, 1);
    assert.equal(data.detection.severity, data.severity);
    assert.equal(data.detection.confidence, 'LOW');
    assert.equal(data.detection.evidence.observation.eventId, data.sourceEvent.id);
    assert.equal(data.detection.evidence.observation.endpointId, ea.endpointId);
    assert.equal(data.detection.evidence.observation.source, wire.source);
    assert.equal(data.detection.evidence.evaluation.policyRevisionId, policy.id);
    assert.equal(data.detection.evidence.explanation.guidance, explanationPolicy.guidance);
    assert.equal(await (await get(b, `/api/alerts/${item.id}`)).status, 404);
  }
  assert.equal((await get(b, `/api/alerts/${processAlert.id}`)).status, 404);
  assert.equal((await get(a, '/api/alerts?limit=1&limit=2')).status, 400);
  const list = await get(a, `/api/alerts?endpointId=${ea.endpointId}&severity=LOW&status=OPEN&limit=1&page=2`);
  assert.equal(list.headers.get('cache-control'), 'no-store');
  const { data: listed } = await list.json();
  assert.equal(listed.pagination.total, 4);
  assert.equal(listed.alerts.length, 1);
  const original = await prisma.alert.update({ where: { id: processAlert.id }, data: { status: 'RESOLVED' } });
  const index = jobs.findIndex(({ eventId }) => eventId === processAlert.sourceEventId);
  const beforeVersionUpdate = await (await get(a, `/api/alerts/${original.id}`)).json();
  await registerBuiltInRule(prisma, { ...rules.ruleFor(wires[0]), key: 'builtin.alert-fixture.process',
    title: 'Revised fixture title', version: 2, severity: 'MEDIUM',
    explanationPolicy: { ...explanationPolicy, severityRationale: 'Revised rationale.' } });
  const attempts = await Promise.all(Array.from({ length: 3 }, () => prisma.$transaction((tx) => materializeAlerts(tx, jobs[index], plans[index].matches))));
  assert.ok(attempts.every((created) => created.length === 0));
  assert.deepEqual(await prisma.alert.findUnique({ where: { id: original.id } }), original);
  assert.deepEqual(await (await get(a, `/api/alerts/${original.id}`)).json(), beforeVersionUpdate);
  assert.equal(await prisma.alert.count(), 4);
  const [connections] = await prisma.$queryRaw`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database()`;
  const [storage] = await prisma.$queryRaw`SELECT max(pg_column_size(evidence)) AS "maxEvidenceBytes",
    max(octet_length((evidence->'explanation')::text)) AS "maxExplanationBytes" FROM "Detection"`;
  t.diagnostic(`Maximum PostgreSQL evidence storage: ${storage.maxEvidenceBytes} bytes. Maximum explanation JSON text: ${storage.maxExplanationBytes} bytes.`);
  assert.equal(await prisma.detectionJob.count({ where: { status: 'COMPLETED' } }), 4);
  t.diagnostic(`Four-family Alert fixture completed 4 jobs and created 4 alerts in ${materializationMs} ms, prevented 3 materialization retries, and used ${connections.count} sampled database connections. Pending jobs: 0. Owner hints: 4. Foreign hints: 0.`);
  await pa.getByRole('button', { name: 'Sign out' }).click();
  await pa.getByRole('button', { name: 'Sign in' }).waitFor();
  await pa.waitForFunction(() => window.fixtureSockets.every(({ readyState }) => readyState === WebSocket.CLOSED));
  assert.equal(await pa.getByText('fixture-host-a', { exact: true }).count(), 0);
  await pb.getByRole('link', { name: /Overview/ }).click();
  await pb.getByText('Realtime connected', { exact: true }).waitFor();
  await enroll(b, 'fixture-after-logout-b');
  await verifyInventory(pb, 'fixture-after-logout-b', 'fixture-host-a', 4);
  await login(pa, b);
  await verifyInventory(pa, 'fixture-host-b', 'fixture-host-a', 4);
  await pa.getByRole('link', { name: 'Alerts', exact: true }).click();
  await pa.getByText('No alerts found.', { exact: true }).waitFor();
  assert.equal(await pa.getByRole('button', { name: title }).count(), 0);
  const ownerless = await prisma.endpoint.create({ data: {
    agentId: randomUUID(), deviceUuid: randomUUID(), hostname: 'legacy-alert-fixture',
    osName: 'Fixture', architecture: 'X64', username: 'fixture', agentVersion: '1',
  } });
  const { createAlert } = require('../src/services/alert.service');
  const legacy = await createAlert({ endpointId: ownerless.id, title: 'Ownerless fixture', type: 'fixture', severity: 'LOW' });
  assert.equal((await get(a, `/api/alerts/${legacy.id}`)).status, 404);
  assert.equal((await get(b, `/api/alerts/${legacy.id}`)).status, 404);
  await createAlert({ endpointId: eb.endpointId, title: 'Historical fixture alert', type: 'fixture', severity: 'MEDIUM' });
  await pa.getByRole('button', { name: 'Historical fixture alert' }).click();
  await pa.getByRole('region', { name: 'Alert details' }).getByText('Historical fixture alert', { exact: true }).waitFor();
  assert.equal(await pa.getByText('Ownerless fixture', { exact: true }).count(), 0);
  await pa.getByRole('button', { name: 'Sign out' }).click();
  await login(pa, a);
  await pa.getByRole('link', { name: 'Detection Rules' }).click();
  await pa.getByText(/Trusted global policy/).waitFor();
  await pa.getByLabel('Rule template').selectOption('PROCESS:basename');
  await pa.getByLabel('Rule label').fill('Private process fixture');
  await pa.getByLabel('Basenames (comma separated)').fill('fixture.exe');
  await pa.getByRole('button', { name: 'Save rule' }).click();
  const configured = pa.getByRole('region', { name: 'Private process fixture' });
  await configured.getByRole('button', { name: 'Preview rule' }).click();
  await pa.getByRole('region', { name: 'Simulation result' }).getByText(/^MATCH /).waitFor();
  const currentWire = JSON.parse(await pa.getByLabel('Synthetic Event JSON').inputValue());
  await pa.getByLabel('Synthetic Event JSON').fill(JSON.stringify({
    ...currentWire, payload: { ...currentWire.payload, processName: 'unrelated.exe' },
  }));
  await configured.getByRole('button', { name: 'Preview rule' }).click();
  await pa.getByRole('region', { name: 'Simulation result' }).getByText(/^NO_MATCH /).waitFor();
  assert.equal(await prisma.detectionJob.count(), 4);
  await configured.getByLabel('Enable rule').check();
  await configured.getByLabel('Generate alerts').check();
  await pa.getByRole('button', { name: 'Activate policy' }).click();
  await pa.getByRole('status').getByText('Policy revision 1 activated.').waitFor();
  const sendProcess = async () => post('/api/agent/events', { ...wires[0], eventId: randomUUID() },
    { authorization: `Bearer ${ea.agentToken}` });
  const scheduled = await sendProcess();
  const [ownedJob] = await queue.claim(prisma, 8, 30000);
  assert.equal(ownedJob.eventId, scheduled.event.id);
  const ownedPlan = await evaluateJob(prisma, ownedJob);
  assert.equal(ownedPlan.matches.length, 1);
  assert.equal(await queue.complete(prisma, ownedJob, ownedPlan), 'COMPLETED');
  assert.equal(await prisma.alert.count({ where: { sourceEventId: ownedJob.eventId } }), 1);
  await configured.getByLabel('Enable rule').uncheck();
  await pa.getByRole('button', { name: 'Activate policy' }).click();
  await pa.getByRole('status').getByText('Policy revision 2 activated.').waitFor();
  const later = await sendProcess();
  assert.equal(await prisma.detectionJob.count({ where: { eventId: later.event.id } }), 0);
  await pa.getByText('Revision 2 · Enabled', { exact: true }).waitFor();
  await pa.getByRole('button', { name: 'Sign out' }).click();
  await login(pa, b);
  await pa.getByRole('link', { name: 'Detection Rules' }).click();
  await pa.getByText(/Trusted global policy/).waitFor();
  assert.equal(await pa.getByText('Private process fixture', { exact: true }).count(), 0);
  assert.equal(await pa.getByText('POLICY_ACTIVATED', { exact: false }).count(), 0);
  t.diagnostic('Chromium verified private rule creation, positive and negative simulation, policy activation, generated alert, disablement, history and account switching.');
});
