const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { test } = require('node:test');
const express = require('express');
const { chromium } = require('../../frontend/node_modules/playwright');
const { openFixtures, prismaMigrate } = require('./disposableDatabase');
const { closeHttp, configureFixture, loopbackServer } = require('./httpFixture');

test('Chromium verifies session isolation, live notifications, and four-family detection investigation', { timeout: 120000 }, async (t) => {
  const [url] = await openFixtures(['GUARDIAN_BROWSER_TEST_DATABASE_URL']);
  prismaMigrate('deploy', url);
  const frontend = express();
  frontend.use(express.static(path.resolve(__dirname, '../../frontend/dist')));
  frontend.get(['/login', '/events', '/alerts', '/detection-rules', '/detections', '/alerts/:id', '/detections/:id',
    '/investigation/events/:id', '/investigation/endpoints/:id', '/investigation/endpoints/:id/timeline',
    '/cases', '/cases/:id', '/cases/:id/timeline', '/correlation-findings', '/correlation-findings/:id'],
  (req, res) => res.sendFile(path.resolve(__dirname, '../../frontend/dist/index.html')));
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
    DETECTION_SCHEDULING_ENABLED: 'true',
    // This fixture navigates through many independently mounted dashboards in one minute.
    WS_TICKETS_PER_MINUTE: '90' });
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
      window.fixtureStatusHints = [];
      window.fixtureTriageHints = [];
      window.fixtureTimelineHints = [];
      const Native = window.WebSocket;
      window.WebSocket = class extends Native {
        constructor(...args) {
          super(...args);
          window.fixtureSockets.push(this);
          this.addEventListener('message', ({ data }) => {
            if (typeof data === 'string' && JSON.parse(data).type === 'alert.created') window.fixtureAlertHints++;
            if (typeof data === 'string' && JSON.parse(data).type === 'alert.status_changed') {
              window.fixtureStatusHints.push(JSON.parse(data));
            }
            if (typeof data === 'string' && JSON.parse(data).type === 'alert.triage_changed') {
              window.fixtureTriageHints.push(JSON.parse(data));
            }
            if (typeof data === 'string' && JSON.parse(data).type === 'case.changed') {
              window.fixtureTimelineHints.push(JSON.parse(data));
            }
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
  let alertListRequests = 0;
  pa.on('request', (request) => { if (new URL(request.url()).pathname === '/api/alerts') alertListRequests++; });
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
  const beforeBurstResult = performance.now();
  await pa.getByRole('row', { name: /Browser alert PROCESS/ }).waitFor();
  assert.ok(alertListRequests >= 1 && alertListRequests <= 3, `Alert burst requested ${alertListRequests} lists`);
  t.diagnostic(`Four-Alert notification burst used ${alertListRequests} list requests; visible result after ${Math.round(performance.now() - beforeBurstResult)} ms from completed ingest assertions.`);
  const processAlert = await prisma.alert.findFirstOrThrow({ where: { title } });
  await pa.getByRole('row', { name: /Browser alert PROCESS/ }).getByText('LOW', { exact: true }).first().waitFor();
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
  const measured = async (route) => {
    const start = performance.now();
    const response = await get(a, route);
    assert.equal(response.status, 200);
    const { data } = await response.json();
    t.diagnostic(`${route.split('?')[0]} returned in ${Math.round(performance.now() - start)} ms.`);
    return data;
  };
  const detectionList = await measured('/api/detections?limit=2&page=1');
  assert.equal(detectionList.pagination.total, 5);
  assert.equal(detectionList.detections.length, 2);
  const second = await measured('/api/detections?limit=2&page=2');
  assert.ok(second.detections.every(({ id }) => !detectionList.detections.some((row) => row.id === id)));
  const filtered = await measured(`/api/detections?endpointId=${ea.endpointId}&category=PROCESS&eventType=PROCESS_STARTED&alerted=false`);
  assert.equal(filtered.pagination.total, 1);
  const silentDetection = filtered.detections[0];
  await measured(`/api/detections/${silentDetection.id}`);
  await measured('/api/alerts?limit=1');
  await measured(`/api/alerts/${processAlert.id}`);
  const overview = await measured('/api/detections/overview?days=7');
  assert.equal(overview.detections, 5);
  assert.equal(overview.alerts, 4);
  assert.equal(overview.detectionCategories.length, 4);
  assert.equal((await (await get(b, '/api/detections/overview')).json()).data.detections, 0);
  assert.equal((await (await get(b, `/api/detections?endpointId=${ea.endpointId}&page=2&limit=1`)).json()).data.pagination.total, 0);
  assert.equal((await (await get(b, `/api/alerts?endpointId=${ea.endpointId}&page=2&limit=1`)).json()).data.pagination.total, 0);
  for (const route of [`/api/detections/${silentDetection.id}`, `/api/events/${silentDetection.event.id}`, `/api/endpoints/${ea.endpointId}`]) {
    const foreign = await get(b, route);
    const unknown = await get(b, route.replace(/[^/]+$/, randomUUID()));
    assert.equal(foreign.status, 404);
    assert.equal(unknown.status, 404);
    assert.deepEqual(await foreign.json(), await unknown.json());
  }
  assert.equal((await get(a, `/api/detections?ownerId=${randomUUID()}`)).status, 400);
  assert.equal((await get(a, '/api/detections?limit=101')).status, 400);
  assert.equal((await get(a, '/api/alerts?category=TEST')).status, 400);
  const agentRead = await fetch(`${base}/api/detections`, { headers: { authorization: `Bearer ${ea.agentToken}` } });
  assert.equal(agentRead.status, 401);
  const [plan] = await prisma.$queryRaw`EXPLAIN (ANALYZE, FORMAT JSON)
    SELECT d.id FROM "Detection" d JOIN "Endpoint" ep ON ep.id = d."endpointId"
    WHERE ep."ownerId" = (SELECT "ownerId" FROM "Endpoint" WHERE id = ${ea.endpointId}::uuid)
    ORDER BY d."evaluatedAt" DESC, d.id DESC LIMIT 25`;
  const [alertPlan] = await prisma.$queryRaw`EXPLAIN (ANALYZE, FORMAT JSON)
    SELECT a.id FROM "Alert" a JOIN "Endpoint" ep ON ep.id = a."endpointId"
    WHERE ep."ownerId" = (SELECT "ownerId" FROM "Endpoint" WHERE id = ${ea.endpointId}::uuid)
    AND a.status = 'OPEN' ORDER BY a."detectedAt" DESC, a.id DESC LIMIT 25`;
  const [aggregatePlan] = await prisma.$queryRaw`EXPLAIN (ANALYZE, FORMAT JSON)
    SELECT e.category, count(*) FROM "Detection" d JOIN "Endpoint" ep ON ep.id = d."endpointId"
    JOIN "Event" e ON e.id = d."eventId" AND e."endpointId" = d."endpointId"
    WHERE ep."ownerId" = (SELECT "ownerId" FROM "Endpoint" WHERE id = ${ea.endpointId}::uuid)
    GROUP BY e.category`;
  const nodes = (node) => [node['Node Type'] + (node['Index Name'] ? '(' + node['Index Name'] + ')' : ''),
    ...(node.Plans ?? []).flatMap(nodes)];
  t.diagnostic(`Detection plan nodes: ${nodes(plan['QUERY PLAN'][0].Plan).join(', ')}. Alert plan nodes: ${nodes(alertPlan['QUERY PLAN'][0].Plan).join(', ')}. Aggregate plan nodes: ${nodes(aggregatePlan['QUERY PLAN'][0].Plan).join(', ')}.`);
  const renderStarted = performance.now();
  await pa.getByRole('link', { name: 'Detections', exact: true }).click();
  await pa.getByRole('button', { name: 'Silent matching rule' }).waitFor();
  t.diagnostic(`Detection first useful render in ${Math.round(performance.now() - renderStarted)} ms.`);
  await pa.getByLabel('Rows per page').fill('2');
  await pa.getByRole('button', { name: 'Apply filters' }).click();
  await pa.getByText(/Page 1 of 3/).waitFor();
  const nextPageStarted = performance.now();
  await pa.getByRole('button', { name: 'Next', exact: true }).click();
  await pa.getByText(/Page 2 of 3/).waitFor();
  t.diagnostic(`Detection next page rendered in ${Math.round(performance.now() - nextPageStarted)} ms.`);
  await pa.getByLabel('Has Alert').selectOption('false');
  await pa.getByRole('button', { name: 'Apply filters' }).click();
  await pa.getByText(/1 results/).waitFor();
  let detectionRequests = 0;
  pa.on('request', (request) => { if (new URL(request.url()).pathname === '/api/detections') detectionRequests++; });
  const refreshed = pa.waitForResponse((response) => new URL(response.url()).pathname === '/api/detections');
  await pa.getByRole('button', { name: 'Refresh', exact: true }).click();
  await refreshed;
  assert.equal(detectionRequests, 1);
  await pa.getByRole('button', { name: 'Silent matching rule' }).click();
  await pa.getByText('This Detection has no associated Alert.').waitFor();
  await pa.getByRole('table', { name: 'Condition evidence' }).waitFor();
  await pa.getByRole('link', { name: 'Open source Event' }).click();
  await pa.getByRole('region', { name: 'Source Event' }).getByText(silentDetection.event.id, { exact: true }).waitFor();
  await pa.getByRole('link', { name: 'Open endpoint fixture-host-a' }).click();
  await pa.getByRole('region', { name: 'Endpoint context' }).getByText('fixture-host-a', { exact: true }).waitFor();
  const responseFixture = require('./responseOperator.fixture');
  await responseFixture.provision(prisma, ea.endpointId);
  const clickResponse = name => pa.getByRole('button', { name, exact: true }).click({ timeout: 5000 });
  await clickResponse('Check response permission');
  await clickResponse('Enable health requests');
  await clickResponse('Request health review');
  await pa.getByLabel('Confirmation password').fill(a.credentials.password, { timeout: 5000 });
  await clickResponse('Confirm this request');
  await pa.getByRole('heading', { name: 'AUTHORIZED', exact: true }).waitFor({ timeout: 5000 });
  await clickResponse('Cancel request');
  await pa.getByRole('heading', { name: 'CANCELED', exact: true }).waitFor({ timeout: 5000 });
  await pa.getByRole('link', { name: 'Alerts', exact: true }).first().click();
  await pa.getByText('Realtime connected', { exact: true }).waitFor();
  await pa.getByRole('button', { name: title }).click();
  const panel = pa.getByRole('region', { name: 'Alert lifecycle' });
  const activity = pa.getByRole('region', { name: 'Alert activity' });
  await activity.getByText('Alert created', { exact: true }).waitFor();
  await activity.getByText(/System$/).waitFor();
  const inertReason = '<img src=x onerror="window.guardianFixtureRan=true">';
  await panel.getByRole('textbox', { name: 'Reason (optional)' }).fill(inertReason);
  await panel.getByRole('button', { name: 'Acknowledge' }).click();
  await panel.getByText('ACKNOWLEDGED', { exact: true }).waitFor();
  await activity.getByText(inertReason, { exact: true }).waitFor();
  assert.equal(await activity.locator('img').count(), 0);
  assert.equal(await pa.evaluate(() => window.guardianFixtureRan), undefined);
  await pa.waitForFunction(() => window.fixtureStatusHints.length > 0);
  const hints = await pa.evaluate(() => window.fixtureStatusHints);
  assert.deepEqual(Object.keys(hints[0]).sort(), ['endpointId', 'occurredAt', 'type']);
  assert.equal(await pb.evaluate(() => window.fixtureStatusHints.length), 0);
  assert.equal(await panel.getByRole('button', { name: 'Acknowledge' }).count(), 0);
  await pa.reload();
  await pa.getByRole('button', { name: title }).click();
  await panel.getByText('ACKNOWLEDGED', { exact: true }).waitFor();
  const updatePath = `/api/alerts/${processAlert.id}/status`;
  await pa.route('**' + updatePath, async (route) => {
    const response = await fetch(base + updatePath, { method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${a.tokens.accessToken}` },
      body: JSON.stringify({ status: 'RESOLVED', expectedRevision: 1, requestId: randomUUID() }),
    });
    assert.equal(response.status, 200);
    await route.continue();
  }, { times: 1 });
  await panel.getByRole('button', { name: 'Resolve' }).click();
  await panel.getByRole('alert').getByText(/Review the refreshed status/).waitFor();
  await panel.getByText('RESOLVED', { exact: true }).waitFor();
  assert.equal(await panel.getByRole('button', { name: 'Resolve' }).count(), 0);
  const notes = pa.getByRole('region', { name: 'Analyst notes' });
  const triage = pa.getByRole('region', { name: 'Alert disposition' });
  const noteText = '<img src=x onerror="window.guardianNoteRan=true"> https://example.test/fixture';
  await notes.getByRole('textbox', { name: 'New note' }).fill(noteText);
  await notes.getByRole('button', { name: 'Add note' }).click();
  await notes.getByText(noteText, { exact: true }).waitFor();
  assert.equal(await notes.locator('img, a').count(), 0);
  assert.equal(await pa.evaluate(() => window.guardianNoteRan), undefined);
  await triage.getByRole('combobox', { name: 'New disposition' }).selectOption('FALSE_POSITIVE');
  await triage.getByRole('textbox', { name: 'Disposition explanation' }).fill('Fixture expected observation');
  await triage.getByRole('button', { name: 'Save disposition' }).click();
  await triage.getByText('False positive', { exact: true }).waitFor();
  await activity.getByText('Note added', { exact: true }).waitFor();
  await activity.getByText('Disposition changed', { exact: true }).waitFor();
  await panel.getByText('RESOLVED', { exact: true }).waitFor();
  await pa.waitForFunction(() => window.fixtureTriageHints.length > 0);
  const triageHints = await pa.evaluate(() => window.fixtureTriageHints);
  assert.ok(triageHints.every((hint) => Object.keys(hint).sort().join(',') === 'endpointId,occurredAt,type'));
  assert.equal(await pb.evaluate(() => window.fixtureTriageHints.length), 0);
  await pb.goto(`${base}/alerts/${processAlert.id}`);
  await pb.getByText('This record could not be opened.').waitFor();
  assert.equal(await pb.getByRole('region', { name: 'Alert lifecycle' }).count(), 0);
  assert.equal(await pb.getByRole('region', { name: 'Alert activity' }).count(), 0);
  const original = await prisma.alert.findUniqueOrThrow({ where: { id: processAlert.id } });
  const index = jobs.findIndex(({ eventId }) => eventId === processAlert.sourceEventId);
  const beforeVersionUpdate = await (await get(a, `/api/alerts/${original.id}`)).json();
  await registerBuiltInRule(prisma, { ...rules.ruleFor(wires[0]), key: 'builtin.alert-fixture.process',
    title: 'Revised fixture title', version: 2, severity: 'MEDIUM',
    explanationPolicy: { ...explanationPolicy, severityRationale: 'Revised rationale.' } });
  const attempts = await Promise.all(Array.from({ length: 3 }, () => prisma.$transaction((tx) => materializeAlerts(tx, jobs[index], plans[index].matches))));
  assert.ok(attempts.every((created) => created.length === 0));
  assert.deepEqual(await prisma.alert.findUnique({ where: { id: original.id } }), original);
  assert.equal(await prisma.alertStatusTransition.count({ where: { alertId: original.id, type: 'ALERT_CREATED' } }), 1);
  assert.equal(await prisma.alertStatusTransition.count({ where: { alertId: original.id } }), 5);
  assert.equal(await prisma.alertNote.count({ where: { alertId: original.id, text: noteText } }), 1);
  assert.deepEqual(await (await get(a, `/api/alerts/${original.id}`)).json(), beforeVersionUpdate);
  assert.equal(await prisma.alert.count(), 4);
  for (const finding of await prisma.alert.findMany({ where: { detectionId: { not: null } } })) {
    await pa.goto(`${base}/alerts/${finding.id}`);
    const detail = pa.getByRole('region', { name: 'Alert details' });
    await detail.getByRole('table', { name: 'Condition evidence' }).waitFor();
    await detail.getByText(finding.id, { exact: true }).waitFor();
    assert.equal(await detail.getByRole('link', { name: 'Open Detection' }).count(), 1);
    await detail.getByRole('link', { name: 'Open source Event' }).click();
    await pa.getByRole('region', { name: 'Source Event' }).getByText(finding.sourceEventId, { exact: true }).waitFor();
  }
  const [connections] = await prisma.$queryRaw`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database()`;
  const [storage] = await prisma.$queryRaw`SELECT max(pg_column_size(evidence)) AS "maxEvidenceBytes",
    max(octet_length((evidence->'explanation')::text)) AS "maxExplanationBytes" FROM "Detection"`;
  t.diagnostic(`Maximum PostgreSQL evidence storage: ${storage.maxEvidenceBytes} bytes. Maximum explanation JSON text: ${storage.maxExplanationBytes} bytes.`);
  assert.equal(await prisma.detectionJob.count({ where: { status: 'COMPLETED' } }), 4);
  t.diagnostic(`Four-family Alert fixture completed 4 jobs and created 4 alerts in ${materializationMs} ms, prevented 3 materialization retries, and used ${connections.count} sampled database connections. Pending jobs: 0. Owner hints: 4. Foreign hints: 0.`);
  const bearer = { authorization: `Bearer ${a.tokens.accessToken}` };
  const timelineTitle = '<img src=x onerror="window.fixtureTimelineRan=true">';
  const recentEvent = await prisma.event.create({ data: {
    endpointId: ea.endpointId, eventType: 'PROCESS_STARTED', payload: { processName: 'timeline-fixture.exe' },
    occurredAt: new Date(Date.now() - 1000),
  } });
  const timelineLegacy = await prisma.alert.create({ data: {
    endpointId: ea.endpointId, sourceEventId: recentEvent.id, title: timelineTitle, type: 'fixture.timeline', severity: 'LOW',
  } });
  const caseTitle = 'Browser timeline case';
  const confirm = () => pa.once('dialog', (dialog) => dialog.accept());
  await pa.goto(base + `/alerts/${timelineLegacy.id}`);
  await pa.getByRole('button', { name: 'Create investigation case' }).click();
  await pa.getByLabel('Case title').fill(caseTitle);
  confirm();
  await pa.getByRole('button', { name: 'Create case', exact: true }).click();
  const caseDetails = pa.getByRole('region', { name: 'Case details' });
  await caseDetails.getByRole('heading', { name: caseTitle }).waitFor();
  const timelineCase = await prisma.investigationCase.findFirstOrThrow({ where: { title: caseTitle } });
  assert.equal(timelineCase.endpointId, ea.endpointId);
  await caseDetails.getByRole('button', { name: 'Associated Alerts' }).click();
  await caseDetails.getByRole('link', { name: timelineTitle, exact: true }).waitFor();
  await caseDetails.getByRole('button', { name: 'Choose owned finding' }).click();
  await caseDetails.getByLabel('Owned finding').selectOption(processAlert.id);
  confirm();
  await caseDetails.getByRole('button', { name: 'Associate finding' }).click();
  await caseDetails.getByText('Finding associated.', { exact: true }).waitFor();
  await caseDetails.getByText('false positive', { exact: true }).waitFor();
  confirm();
  await caseDetails.getByRole('button', { name: 'Associate finding' }).click();
  await caseDetails.getByText('Finding already associated.', { exact: true }).waitFor();

  const { observation } = require('./correlationEvaluator.fixture');
  const { registerCrossFamilyRule } = require('../src/services/crossFamilyCorrelationRules');
  const correlationQueue = require('../src/services/correlationQueue.service');
  const correlationWorker = require('../src/services/correlationWorker.service');
  const atOccurrence = Date.now() - 10000;
  const first = await prisma.event.create({ data: { ...observation('process', 950),
    endpointId: ea.endpointId, occurredAt: new Date(atOccurrence) } });
  await prisma.event.create({ data: { ...observation('security', 951, { ms: 250 }),
    endpointId: ea.endpointId, occurredAt: new Date(atOccurrence + 250) } });
  const ruleVersion = await registerCrossFamilyRule(prisma, 'process-security-start');
  await prisma.correlationJob.create({ data: { endpointId: ea.endpointId, ownerId: timelineCase.ownerId,
    anchorEventId: first.id, ruleVersionId: ruleVersion.id } });
  const [correlationJob] = await correlationQueue.claim(prisma, 1, 10000);
  assert.equal(await correlationQueue.complete(prisma, correlationJob, await correlationWorker.evaluateJob(prisma, correlationJob)), 'COMPLETED');
  const correlation = await prisma.correlationFinding.findFirstOrThrow({ where: { jobId: correlationJob.id } });
  await caseDetails.getByRole('button', { name: 'Correlation findings' }).click();
  await caseDetails.getByRole('button', { name: 'Choose owned finding' }).click();
  await caseDetails.getByLabel('Owned finding').selectOption(correlation.id);
  confirm();
  await caseDetails.getByRole('button', { name: 'Associate finding' }).click();
  const correlationStart = performance.now();
  await caseDetails.getByRole('link', { name: correlation.id }).click();
  await pa.getByRole('heading', { name: 'Supporting observations' }).waitFor();
  t.diagnostic('Correlation detail ms ' + Math.round(performance.now() - correlationStart));
  await pa.getByText('Relationship evidence', { exact: true }).waitFor();
  const detailRegion = pa.getByRole('region', { name: 'Correlation findings' });
  await detailRegion.getByText('LIMITED', { exact: true }).waitFor();
  await detailRegion.getByText(/verifiedProcessStartTime/).waitFor();
  assert.equal(await detailRegion.locator('table tbody tr a').count(), 2);
  const networkVersion = await registerCrossFamilyRule(prisma, 'process-network-sample');
  const networkAnchor = await prisma.event.create({ data: { ...observation('process', 954, { payload: { processId: 1954 } }),
    endpointId: ea.endpointId, occurredAt: new Date(atOccurrence) } });
  const networkMatch = await prisma.event.create({ data: { ...observation('network', 952, { payload: { processId: 1954, processName: 'fixture.exe' } }),
    endpointId: ea.endpointId, occurredAt: new Date(atOccurrence + 800) } });
  await prisma.event.create({ data: { ...observation('network', 953, { payload: { processId: 1954 } }),
    endpointId: ea.endpointId, occurredAt: new Date(atOccurrence + 900) } });
  await prisma.correlationJob.create({ data: { endpointId: ea.endpointId, ownerId: timelineCase.ownerId,
    anchorEventId: networkAnchor.id, ruleVersionId: networkVersion.id } });
  const [networkJob] = await correlationQueue.claim(prisma, 1, 10000);
  const networkPlan = await correlationWorker.evaluateJob(prisma, networkJob);
  assert.equal(networkPlan.matches, 1);
  assert.equal(networkPlan.incomplete, true);
  assert.equal(await correlationQueue.complete(prisma, networkJob, networkPlan), 'COMPLETED');
  const networkFinding = await prisma.correlationFinding.findFirstOrThrow({ where: { jobId: networkJob.id } });
  await pa.goto(base + `/correlation-findings/${networkFinding.id}`);
  await detailRegion.getByText('Incomplete', { exact: true }).waitFor();
  await detailRegion.getByText(/Some observations could not be assessed conclusively/).waitFor();
  await detailRegion.locator(`a[href="/investigation/events/${networkMatch.id}"]`).waitFor();
  await pa.goto(base + `/correlation-findings/${correlation.id}`);
  await pa.getByRole('link', { name: 'All correlation findings' }).click();
  await pa.getByText(/Evaluations that reach a candidate limit can finish without a finding/).waitFor();
  await pa.getByLabel('Relationship', { exact: true }).selectOption(correlation.relationship);
  await pa.getByRole('button', { name: 'Apply filters' }).click();
  await pa.getByRole('region', { name: 'Correlation findings' })
    .locator(`a[href="/correlation-findings/${correlation.id}"]`).waitFor();
  await pa.goto(base + `/cases/${timelineCase.id}`);
  await caseDetails.getByRole('button', { name: 'Analyst notes' }).click();
  const caseNote = '<img src=x onerror="window.fixtureCaseNoteRan=true"> https://example.test/note';
  await caseDetails.getByLabel('Investigation note').fill(caseNote);
  confirm();
  await caseDetails.getByRole('button', { name: 'Add case note' }).click();
  await caseDetails.getByText(caseNote, { exact: true }).waitFor();
  assert.equal(await caseDetails.locator('img').count(), 0);
  assert.equal(await pa.evaluate(() => window.fixtureCaseNoteRan), undefined);
  await caseDetails.getByRole('button', { name: 'Activity history' }).click();
  await caseDetails.getByText('Case note added', { exact: true }).waitFor();
  await caseDetails.getByRole('button', { name: 'Overview' }).click();
  await caseDetails.getByLabel('New case status').selectOption('IN_PROGRESS');
  confirm();
  await caseDetails.getByRole('button', { name: 'Change status' }).click();
  await caseDetails.getByText('in progress', { exact: true }).waitFor();
  await pa.reload();
  await caseDetails.getByText('in progress', { exact: true }).waitFor();
  await caseDetails.getByRole('button', { name: 'Analyst notes' }).click();
  await caseDetails.getByText(caseNote, { exact: true }).waitFor();
  const caseTimelinePath = `/cases/${timelineCase.id}/timeline`;
  await prisma.investigationCase.createMany({ data: Array.from({ length: 21 }, (_, index) => ({
    title: 'Pagination fixture ' + index, ownerId: timelineCase.ownerId, creatorId: timelineCase.ownerId,
    endpointId: ea.endpointId, requestId: randomUUID(),
  })) });
  const caseListStarted = performance.now();
  await pa.getByRole('link', { name: 'Investigation cases' }).click();
  await pa.getByRole('button', { name: 'Next page' }).click({ trial: true });
  t.diagnostic(`Case list first useful render with 22 owned cases: ${Math.round(performance.now() - caseListStarted)} ms.`);
  await pa.getByRole('button', { name: 'Next page' }).click();
  await pa.getByText('Page 2', { exact: true }).waitFor();
  await pa.getByLabel('Case status', { exact: true }).selectOption('IN_PROGRESS');
  await pa.getByRole('button', { name: 'Apply filters' }).click();
  const detailStart59 = performance.now();
  await pa.getByRole('link', { name: caseTitle }).click();
  await pa.getByRole('link', { name: 'Open full timeline' }).waitFor();
  t.diagnostic('Case detail ms ' + Math.round(performance.now() - detailStart59));
  await pa.getByRole('link', { name: 'Open full timeline' }).click();
  const timeline = pa.getByRole('region', { name: 'Investigation timeline' });
  await timeline.getByText(timelineTitle, { exact: true }).waitFor();
  await timeline.getByText('Case created', { exact: true }).waitFor();
  await timeline.getByRole('link', { name: 'Open Event', exact: true })
    .and(timeline.locator(`a[href="/investigation/events/${recentEvent.id}"]`)).click();
  await pa.getByRole('region', { name: 'Source Event' }).getByText(recentEvent.id, { exact: true }).waitFor();
  await pa.goBack();
  await timeline.getByText(timelineTitle, { exact: true }).waitFor();
  assert.equal(await timeline.locator('img').count(), 0);
  assert.equal(await pa.evaluate(() => window.fixtureTimelineRan), undefined);
  await pa.getByText('Realtime connected', { exact: true }).waitFor();
  const caseBeforePatch = await prisma.investigationCase.findUniqueOrThrow({ where: { id: timelineCase.id } });
  const patchCase = await fetch(base + `/api/cases/${timelineCase.id}/status`, { method: 'PATCH',
    headers: { ...bearer, 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: randomUUID(), expectedRevision: caseBeforePatch.revision, status: 'CLOSED' }) });
  assert.equal(patchCase.status, 200);
  await timeline.getByText('New timeline activity may be available.').waitFor();
  const timelineHints = await pa.evaluate(() => window.fixtureTimelineHints);
  assert.ok(timelineHints.some((hint) => hint.endpointId === ea.endpointId));
  assert.ok(timelineHints.every((hint) => Object.keys(hint).sort().join(',') === 'endpointId,occurredAt,type'));
  assert.equal(await pb.evaluate(() => window.fixtureTimelineHints.length), 0);
  assert.equal(await timeline.getByText('Case status changed', { exact: true }).count(), 1);
  await timeline.getByRole('button', { name: 'Refresh timeline' }).click();
  await timeline.getByText('Case status changed', { exact: true }).nth(1).waitFor();
  await timeline.getByRole('combobox', { name: 'Entry type' }).selectOption('ALERT');
  await timeline.getByRole('button', { name: 'Apply filters' }).click();
  await pa.locator('[aria-label="Investigation timeline"][aria-busy="false"]').waitFor();
  await timeline.getByText(timelineTitle, { exact: true }).waitFor();
  await timeline.getByRole('link', { name: 'Open Alert', exact: true }).first().click();
  await pa.getByRole('region', { name: 'Alert details' }).waitFor();
  await prisma.event.createMany({ data: Array.from({ length: 26 }, (_, i) => ({
    endpointId: ea.endpointId, eventType: 'PROCESS_STARTED', payload: {}, occurredAt: new Date(Date.now() - 60_000 - i),
  })) });
  await pa.goto(base + `/investigation/endpoints/${ea.endpointId}/timeline`);
  await timeline.getByText('fixture-host-a', { exact: true }).waitFor();
  const pageStarted = performance.now();
  await timeline.getByRole('button', { name: 'Next page' }).click();
  await timeline.getByText('Page 2', { exact: true }).waitFor();
  t.diagnostic('Endpoint timeline page two ms ' + Math.round(performance.now() - pageStarted));
  await timeline.getByRole('button', { name: 'Previous page' }).click();
  await timeline.getByText('Page 1', { exact: true }).waitFor();
  await pa.goto(base + caseTimelinePath);
  await timeline.getByText(timelineTitle, { exact: true }).waitFor();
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
  await pa.goto(base + `/cases/${timelineCase.id}`);
  await caseDetails.getByRole('alert').getByText('Case or finding not found').waitFor();
  assert.equal(await caseDetails.getByText(caseNote, { exact: true }).count(), 0);
  await pa.goto(base + `/correlation-findings/${correlation.id}`);
  await pa.getByRole('alert').getByText('Correlation finding not found').waitFor();
  await pa.goto(base + caseTimelinePath);
  await timeline.getByRole('alert').getByText('Timeline not found').waitFor();
  assert.equal(await timeline.getByText(timelineTitle, { exact: true }).count(), 0);
  await pa.goto(base + `/investigation/endpoints/${ea.endpointId}/timeline`);
  await timeline.getByRole('alert').getByText('Timeline not found').waitFor();
  t.diagnostic('Chromium verified case and endpoint timelines, inert text, authorized source navigation, pagination, explicit live refresh, and account switching.');
  await pa.getByRole('link', { name: 'Alerts', exact: true }).click();
  await pa.getByText('No alerts found.', { exact: true }).waitFor();
  assert.equal(await pa.getByRole('button', { name: title }).count(), 0);
  assert.equal(await pa.getByText(inertReason, { exact: true }).count(), 0);
  assert.equal(await pa.getByText(noteText, { exact: true }).count(), 0);
  const ownerless = await prisma.endpoint.create({ data: {
    agentId: randomUUID(), deviceUuid: randomUUID(), hostname: 'legacy-alert-fixture',
    osName: 'Fixture', architecture: 'X64', username: 'fixture', agentVersion: '1',
  } });
  const { createAlert } = require('../src/services/alert.service');
  const historicalEvent = await prisma.event.create({ data: {
    endpointId: ownerless.id, eventType: 'PROCESS_STARTED', payload: { processName: 'fixture' },
  } });
  assert.equal((await get(a, `/api/events/${historicalEvent.id}`)).status, 404);
  assert.equal((await get(b, `/api/endpoints/${ownerless.id}`)).status, 404);
  const legacy = await createAlert({ endpointId: ownerless.id, title: 'Ownerless fixture', type: 'fixture', severity: 'LOW' });
  assert.equal((await get(a, `/api/alerts/${legacy.id}`)).status, 404);
  assert.equal((await get(b, `/api/alerts/${legacy.id}`)).status, 404);
  await createAlert({ endpointId: eb.endpointId, title: 'Historical fixture alert', type: 'fixture', severity: 'MEDIUM' });
  await pa.getByRole('button', { name: 'Historical fixture alert' }).click();
  await pa.getByRole('region', { name: 'Alert details' }).getByText('Historical fixture alert', { exact: true }).waitFor();
  await pa.getByText('No Detection provenance is recorded for this historical Alert.').waitFor();
  await pa.goto(`${base}/detections/${silentDetection.id}`);
  await pa.getByRole('alert').getByText('This record could not be opened.').waitFor();
  assert.equal(await pa.getByText('Silent matching rule', { exact: true }).count(), 0);
  await pa.goto(`${base}/investigation/events/${silentDetection.event.id}`);
  await pa.getByRole('alert').getByText('This record could not be opened.').waitFor();
  await pa.goBack();
  await pa.getByRole('alert').getByText('This record could not be opened.').waitFor();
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
  await pa.goto(base + `/investigation/endpoints/${ea.endpointId}/timeline`);
  await timeline.getByText('fixture-host-a', { exact: true }).waitFor();
  await pa.getByText('Realtime connected', { exact: true }).waitFor();
  let timelineRequests = 0;
  pa.on('request', (request) => { if (new URL(request.url()).pathname.endsWith('/timeline') && request.url().includes('/api/')) timelineRequests++; });
  const arrived = await Promise.all(Array.from({ length: 3 }, () => post('/api/agent/events', {
    ...wires[0], eventId: randomUUID(), occurredAt: new Date(Date.now() - 1000).toISOString(),
  }, { authorization: `Bearer ${ea.agentToken}` })));
  await timeline.getByText('New timeline activity may be available.').waitFor();
  assert.equal(timelineRequests, 0);
  await timeline.getByRole('button', { name: 'Refresh timeline' }).click();
  for (const { event } of arrived) await timeline.locator(`a[href="/investigation/events/${event.id}"]`).waitFor();
  assert.equal(timelineRequests, 1);
  await pa.getByRole('button', { name: 'Sign out' }).click();
  await login(pa, b);
  await pa.getByRole('link', { name: 'Detection Rules' }).click();
  await pa.getByText(/Trusted global policy/).waitFor();
  assert.equal(await pa.getByText('Private process fixture', { exact: true }).count(), 0);
  assert.equal(await pa.getByText('POLICY_ACTIVATED', { exact: false }).count(), 0);
  t.diagnostic('Chromium verified private rule creation, positive and negative simulation, policy activation, generated alert, disablement, history and account switching.');
  await responseFixture.verify(prisma, base, b, a, eb);
  t.diagnostic('Response review, permission, session, replay, race, rate and rollback checks passed.');
});
