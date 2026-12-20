const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { closeHttp, issueAgentFixture, loopbackServer } = require('./httpFixture');
const { after, before, test } = require('node:test');
const jwt = require('jsonwebtoken');
const { Transport } = require('winston');
const { openFixtures, prismaMigrate } = require('./disposableDatabase');

const tokensPath = '/api/enrollment-tokens';
const summaryPath = '/api/dashboard/summary';
const inventoryPath = '/api/endpoints';
const eventsPath = '/api/events';
const started = 'PROCESS_STARTED';
const terminated = 'PROCESS_TERMINATED';
const unknownEndpoint = randomUUID();
const logs = [];
let app, base, database, beforeAudit, agentToken, a, b, c, legacy;

const request = async (path, { bearer, authorization, method = 'GET', headers, json, raw } = {}) => {
  const response = await fetch(base + path, {
    method,
    headers: {
      ...((bearer || authorization) && { authorization: authorization ?? `Bearer ${bearer}` }),
      ...((json !== undefined || raw !== undefined) && { 'content-type': 'application/json' }),
      ...headers,
    },
    body: raw ?? (json === undefined ? undefined : JSON.stringify(json)),
  });
  return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() };
};
const get = (user, path, headers) => request(path, { bearer: user.accessToken, headers });
const post = (user, path, json) => request(path, { bearer: user.accessToken, method: 'POST', json });
const idPath = (id, suffix = '') => `${inventoryPath}/${id}${suffix}`;

const signup = async (name) => {
  const result = await request('/api/auth/register', {
    method: 'POST',
    json: { email: `${name}-${randomUUID()}@example.test`, password: 'Synthetic R2 fixture password' },
  });
  assert.equal(result.status, 201);
  return { id: result.body.data.user.id, email: result.body.data.user.email, ...result.body.data.tokens };
};

const issue = async (user, label) => {
  const result = await post(user, tokensPath, { label });
  assert.equal(result.status, 201);
  return result.body.data;
};

const addEndpoint = (ownerId, hostname, connectivity, containment = 'NOT_ISOLATED') => database.endpoint.create({
  data: {
    ownerId, hostname, connectivity, containment, username: 'synthetic', osName: 'Synthetic Windows',
    architecture: 'X64', agentVersion: '1.0', agentId: randomUUID(), deviceUuid: randomUUID(),
  },
});

const addEvent = (endpoint, eventType, seconds) => database.event.create({
  data: {
    endpointId: endpoint.id, eventType, occurredAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)),
    payload: {
      processId: seconds, processName: `${endpoint.hostname}-process`,
      commandLine: `${endpoint.hostname}-command`, executablePath: `C:/fixture/${endpoint.hostname}.exe`,
    },
  },
});

const addAlert = (endpoint, status, severity, sourceEventId) => database.alert.create({
  data: { endpointId: endpoint.id, status, severity, sourceEventId, type: 'fixture', title: `${endpoint.hostname}-alert` },
});

const snapshot = async () => {
  const orderBy = { id: 'asc' };
  return Promise.all([
    database.endpoint.findMany({
      orderBy, select: { id: true, ownerId: true, agentId: true, deviceUuid: true, hostname: true },
    }),
    database.event.findMany({ orderBy }),
    database.alert.findMany({ orderBy }),
    database.enrollmentToken.findMany({ orderBy }),
  ]);
};

before(async () => {
  const [url] = await openFixtures(['GUARDIAN_AUTHORIZATION_TEST_DATABASE_URL']);
  prismaMigrate('deploy', url);
  assert.match(prismaMigrate('status', url), /up to date/i);
  Object.assign(process.env, {
    DATABASE_URL: url, NODE_ENV: 'test', ENROLLMENT_ALLOW_LOOPBACK_HTTP: 'true',
    JWT_ACCESS_SECRET: randomUUID() + randomUUID(),
    JWT_REFRESH_SECRET: randomUUID() + randomUUID(),
    AGENT_JWT_SECRET: randomUUID() + randomUUID(), BCRYPT_SALT_ROUNDS: '10',
  });
  delete process.env.ENROLLMENT_TRUSTED_PROXY_IP;
  const logger = require('../src/config/logger');
  logger.clear();
  logger.add(new class extends Transport {
    log(info, callback) {
      logs.push(JSON.stringify(info));
      callback();
    }
  }());
  database = require('../src/config/prisma');
  ({ server: app, base } = await loopbackServer(require('../src/app')));

  [a, b, c] = await Promise.all(['a', 'b', 'c'].map(signup));
  [a.online, a.offline, a.empty, b.online, b.second, legacy] = await Promise.all([
    addEndpoint(a.id, 'fixture-a-online', 'ONLINE', 'ISOLATED'),
    addEndpoint(a.id, 'fixture-a-offline', 'OFFLINE'),
    addEndpoint(a.id, 'fixture-a-empty', 'UNKNOWN'),
    addEndpoint(b.id, 'fixture-b-online', 'ONLINE'),
    addEndpoint(b.id, 'fixture-b-second', 'ONLINE'),
    addEndpoint(null, 'fixture-legacy-ownerless', 'ONLINE'),
  ]);

  [a.events, b.events, legacy.events] = await Promise.all([
    Promise.all([
      addEvent(a.online, started, 30), addEvent(a.offline, terminated, 25),
      addEvent(a.online, terminated, 20), addEvent(a.offline, started, 15), addEvent(a.online, started, 10),
    ]),
    Promise.all([addEvent(b.online, started, 35), addEvent(b.second, terminated, 32), addEvent(b.online, started, 29)]),
    Promise.all([addEvent(legacy, started, 40), addEvent(legacy, terminated, 38)]),
  ]);
  await Promise.all([
    addAlert(a.online, 'OPEN', 'HIGH', a.events[0].id),
    addAlert(a.online, 'RESOLVED', 'LOW'),
    addAlert(a.offline, 'ACKNOWLEDGED', 'MEDIUM'),
    addAlert(b.online, 'DISMISSED', 'CRITICAL', b.events[0].id),
    addAlert(legacy, 'OPEN', 'HIGH'),
    addAlert(legacy, 'RESOLVED', 'MEDIUM'),
  ]);
  [a.enrollment, b.enrollment] = await Promise.all([issue(a, 'fixture-a-token'), issue(b, 'fixture-b-token')]);
  agentToken = (await issueAgentFixture(database, a.online)).agentToken;
  beforeAudit = await snapshot();
});

after(async () => {
  await closeHttp(app);
  await database?.$disconnect();
});

test('dashboard routes enforce access-token type, audience, expiration, signature and UUID subject', async () => {
  const protectedPaths = [
    '/api/auth/me', '/api/users/me', summaryPath, inventoryPath, idPath(a.online.id),
    idPath(a.online.id, '/events'), eventsPath, tokensPath,
  ];
  for (const path of protectedPaths) {
    assert.equal((await request(path)).status, 401);
  }

  const opts = { subject: a.id, issuer: 'guardian-edr', audience: 'guardian-edr-dashboard', expiresIn: 60 };
  const key = process.env.JWT_ACCESS_SECRET;
  const invalid = [
    'unrecognized', agentToken, a.refreshToken, a.enrollment.token,
    jwt.sign({ type: 'access' }, randomUUID() + randomUUID(), opts),
    jwt.sign({ type: 'access' }, key, { ...opts, expiresIn: -1 }),
    jwt.sign({ type: 'access' }, key, { ...opts, audience: 'wrong-audience' }),
    jwt.sign({ type: 'access' }, key, { ...opts, subject: 'not-a-uuid' }),
    jwt.sign({ type: 'unknown' }, key, opts),
    jwt.sign({ type: 'refresh' }, key, opts),
    jwt.sign({ type: 'access' }, key, { subject: a.id, issuer: opts.issuer, audience: opts.audience }),
  ];
  for (const bearer of invalid) {
    const response = await request(summaryPath, { bearer });
    assert.equal(response.status, 401);
    assert.equal(response.cache, 'no-store');
  }
  assert.equal((await request(inventoryPath, { authorization: `Basic ${a.accessToken}` })).status, 401);
  assert.equal((await request(inventoryPath, { authorization: `Bearer ${a.accessToken}, Bearer ${b.accessToken}` })).status, 401);
  assert.equal((await get(a, summaryPath)).status, 200);
  for (const path of ['/api/agent/heartbeat', '/api/agent/events']) {
    assert.equal((await post(a, path, {})).status, 401);
  }
});

test('both account aliases return only the authenticated profile and omit credentials', async () => {
  for (const path of ['/api/auth/me', '/api/users/me']) {
    const response = await get(a, `${path}?ownerId=${b.id}`, { 'x-owner-id': b.id });
    assert.equal(response.status, 200);
    assert.equal(response.cache, 'no-store');
    assert.equal(response.body.data.user.id, a.id);
    assert.equal(response.body.data.user.email, a.email);
    assert.deepEqual(Object.keys(response.body.data.user).sort(), ['createdAt', 'email', 'id', 'updatedAt']);
    assert.equal((await get(b, path)).body.data.user.id, b.id);
  }
});

test('inventory scopes all results and safely ignores unsupported selectors', async () => {
  for (const [user, endpoints, foreign] of [
    [a, [a.online, a.offline, a.empty], [b.online, b.second, legacy]],
    [b, [b.online, b.second], [a.online, a.offline, a.empty, legacy]],
    [c, [], [a.online, b.online, legacy]],
  ]) {
    const response = await get(user, `${inventoryPath}?ownerId=${foreign[0].ownerId}&deviceUuid=${foreign[0].deviceUuid}`, {
      'x-owner-id': foreign[0].ownerId ?? 'ownerless',
    });
    assert.equal(response.status, 200);
    assert.equal(response.cache, 'no-store');
    assert.deepEqual(response.body.data.endpoints.map(({ id }) => id).sort(), endpoints.map(({ id }) => id).sort());
    for (const hidden of foreign) {
      assert.ok(!JSON.stringify(response.body).includes(hidden.hostname));
      assert.ok(!JSON.stringify(response.body).includes(hidden.id));
    }
  }
});

test('endpoint detail projects safe metadata and hides foreign and legacy IDs like missing IDs', async () => {
  for (const [user, own, foreign] of [[a, a.online, b.online], [b, b.online, a.online]]) {
    const result = await get(user, idPath(own.id));
    assert.equal(result.status, 200);
    assert.equal(result.body.data.endpoint.id, own.id);
    assert.deepEqual(Object.keys(result.body.data.endpoint).sort(),
      ['agentId', 'connectivity', 'containment', 'cpuUsage', 'createdAt', 'hostname', 'id',
        'ipAddress', 'lastSeenAt', 'memoryUsage', 'osName', 'status', 'updatedAt']);
    const missing = await get(user, idPath(unknownEndpoint));
    assert.equal(missing.status, 404);
    for (const hidden of [foreign, legacy]) assert.deepEqual(await get(user, idPath(hidden.id)), missing);
    assert.equal((await get(user, idPath('bad-uuid'))).status, 400);
  }
});

test('endpoint event reads are scoped and distinguish authorized empty results from hidden resources', async () => {
  for (const [user, own, foreign] of [[a, a.online, b.online], [b, b.online, a.online]]) {
    const path = idPath(own.id, '/events');
    const response = await get(user, path + '?limit=1');
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.data.events.map(({ id }) => id), [user.events[0].id]);
    assert.equal(response.body.data.events[0].payload.processName, `${own.hostname}-process`);
    const missing = await get(user, idPath(unknownEndpoint, '/events'));
    assert.equal(missing.status, 404);
    for (const hidden of [foreign, legacy]) assert.deepEqual(await get(user, idPath(hidden.id, '/events')), missing);
    assert.equal((await get(user, idPath('bad-uuid', '/events'))).status, 400);
  }
  const empty = await get(a, idPath(a.empty.id, '/events'));
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.data.events, []);
});

test('global event filters and pagination constrain both rows and counts to the authenticated owner', async () => {
  for (const [user, endpoints] of [[a, [a.online, a.offline]], [b, [b.online, b.second]], [c, []]]) {
    const expected = user.events ?? [];
    const cases = [
      ['', expected, 25, 1],
      ['?limit=2&page=2', expected, 2, 2],
      ['?limit=2&page=9', expected, 2, 9],
      [`?eventType=${terminated}`, expected.filter((event) => event.eventType === terminated), 25, 1],
    ];
    if (endpoints.length) {
      const [endpoint] = endpoints;
      const scoped = expected.filter((event) => event.endpointId === endpoint.id);
      cases.push(
        [`?endpointId=${endpoint.id}`, scoped, 25, 1],
        [`?endpointId=${endpoint.id}&eventType=${started}`, scoped.filter((event) => event.eventType === started), 25, 1],
      );
    }
    for (const [query, matching, limit, page] of cases) {
      const response = await get(user, eventsPath + query);
      assert.equal(response.status, 200);
      const { events, pagination } = response.body.data;
      assert.deepEqual(events.map(({ id }) => id), matching.slice((page - 1) * limit, page * limit).map(({ id }) => id));
      assert.deepEqual(pagination, { limit, page, total: matching.length, totalPages: Math.ceil(matching.length / limit) });
      for (const event of events) {
        const endpoint = endpoints.find(({ id }) => id === event.endpoint.id);
        assert.ok(endpoint, 'event contains a foreign endpoint');
        assert.deepEqual(event.endpoint, { id: endpoint.id, hostname: endpoint.hostname });
        assert.equal(event.process.commandLine, `${endpoint.hostname}-command`);
      }
    }
  }
  for (const [user, foreign] of [[a, b.online], [b, a.online]]) {
    const filtered = (id) => get(user, `${eventsPath}?endpointId=${id}&eventType=${started}`);
    const missing = await filtered(unknownEndpoint);
    assert.equal(missing.status, 200);
    assert.deepEqual(missing.body.data, {
      events: [], pagination: { limit: 25, page: 1, total: 0, totalPages: 0 },
    });
    assert.deepEqual(await filtered(foreign.id), missing);
    assert.deepEqual(await filtered(legacy.id), missing);
  }
});

test('dashboard summaries use exact owner endpoint and alert totals with linked source events', async () => {
  for (const [user, expected] of [
    [a, { totalEndpoints: 3, onlineEndpoints: 1, offlineEndpoints: 1, unknownEndpoints: 1, isolatedEndpoints: 1, totalAlerts: 3 }],
    [b, { totalEndpoints: 2, onlineEndpoints: 2, offlineEndpoints: 0, unknownEndpoints: 0, isolatedEndpoints: 0, totalAlerts: 1 }],
    [c, { totalEndpoints: 0, onlineEndpoints: 0, offlineEndpoints: 0, unknownEndpoints: 0, isolatedEndpoints: 0, totalAlerts: 0 }],
  ]) {
    const response = await get(user, `${summaryPath}?ownerId=${legacy.id}`);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.data.summary, expected);
  }
});

test('enrollment listings and revocations preserve R1 ownership and secret handling', async () => {
  for (const [user, other] of [[a, b], [b, a]]) {
    const response = await get(user, tokensPath);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.data.tokens.map(({ id }) => id), [user.enrollment.id]);
    assert.doesNotMatch(JSON.stringify(response.body), /tokenHash|agentToken|"token"/);
    assert.equal((await post(user, tokensPath, { ownerId: other.id })).status, 400);
    const missing = await post(user, `${tokensPath}/${randomUUID()}/revoke`);
    assert.equal(missing.status, 404);
    assert.deepEqual(await post(user, `${tokensPath}/${other.enrollment.id}/revoke`), missing);
  }
});

test('unsupported filters and malformed requests cannot override ownership or reflect supplied values', async () => {
  const sentinel = `fixture-redaction-${randomUUID()}`;
  for (const [path, query] of [
    [eventsPath, `ownerId=${b.id}`], [eventsPath, `endpointId=${a.online.id}&endpointId=${b.online.id}`],
    [eventsPath, 'endpointId=not-a-uuid'], [eventsPath, 'limit=1&limit=3'], [eventsPath, 'limit[]=1'],
    [idPath(a.online.id, '/events'), `ownerId=${b.id}`],
    [eventsPath, `${sentinel}=${sentinel}`],
  ]) {
    const response = await get(a, `${path}?${query}`);
    assert.equal(response.status, 400);
    assert.equal(response.cache, 'no-store');
    assert.ok(!JSON.stringify(response.body).includes(sentinel));
    assert.deepEqual(Object.keys(response.body).sort(), ['message', 'success']);
  }
  const malformed = await request('/api/auth/login', { method: 'POST', raw: `"${sentinel}` });
  assert.equal(malformed.status, 400);
  assert.ok(!JSON.stringify(malformed.body).includes(sentinel));
  assert.ok(logs.some((entry) => entry.includes('Dashboard request failed')));
  for (const value of [sentinel, a.accessToken, b.accessToken, a.refreshToken, a.enrollment.token, agentToken, b.online.id]) {
    assert.ok(!logs.some((entry) => entry.includes(value)), 'logs contain sensitive fixture data');
  }
});

test('owned agents retain compatible authentication and R2 reads preserve historical data', async () => {
  const response = await request('/api/agent/heartbeat', {
    method: 'POST', bearer: agentToken,
    json: { cpuUsage: 10, memoryUsage: 20, timestamp: new Date().toISOString() },
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.data.endpoint.id, a.online.id);
  assert.deepEqual(await snapshot(), beforeAudit);
});

test('Alert lifecycle enforces the complete transition matrix and keeps history immutable', async () => {
  const allowed = { OPEN: ['ACKNOWLEDGED', 'RESOLVED', 'DISMISSED'],
    ACKNOWLEDGED: ['RESOLVED', 'DISMISSED'], RESOLVED: ['OPEN'], DISMISSED: [] };
  for (const [previousStatus, permitted] of Object.entries(allowed)) {
    for (const status of Object.keys(allowed)) {
      const alert = await addAlert(a.online, previousStatus, 'HIGH', a.events[0].id);
      const path = '/api/alerts/' + alert.id + '/status';
      const json = { status, expectedRevision: 0, requestId: randomUUID(), reason: ' synthetic review ' };
      const before = await get(a, '/api/alerts/' + alert.id);
      assert.equal(before.body.data.statusChangedAt, null);
      assert.deepEqual(before.body.data.allowedTransitions, permitted);
      const result = await request(path, { bearer: a.accessToken, method: 'PATCH', json });
      if (!permitted.includes(status)) {
        assert.equal(result.status, 409, previousStatus + ' to ' + status);
        assert.deepEqual(await database.alert.findUniqueOrThrow({ where: { id: alert.id } }), alert);
        assert.equal(await database.alertStatusTransition.count({ where: { alertId: alert.id, type: 'STATUS_CHANGED' } }), 0);
        continue;
      }
      assert.equal(result.status, 200, previousStatus + ' to ' + status);
      assert.equal(result.cache, 'no-store');
      const changed = result.body.data.alert;
      assert.equal(changed.status, status);
      assert.equal(changed.statusRevision, 1);
      assert.ok(Date.parse(changed.statusChangedAt) >= +alert.createdAt);
      assert.equal(changed.resolvedAt, status === 'RESOLVED' ? changed.statusChangedAt : null);
      const history = await database.alertStatusTransition.findFirstOrThrow({ where: { alertId: alert.id, type: 'STATUS_CHANGED' } });
      assert.equal(history.ownerId, a.id);
      assert.equal(history.actorId, a.id);
      assert.equal(history.reason, 'synthetic review');
      assert.equal(history.previousStatus, previousStatus);
      assert.equal(history.status, status);
      assert.equal(history.changedAt.toISOString(), changed.statusChangedAt);
      await assert.rejects(database.alertStatusTransition.update({ where: { id: history.id }, data: { reason: 'rewrite' } }));
      await assert.rejects(database.alertStatusTransition.delete({ where: { id: history.id } }));
      const read = await get(a, '/api/alerts/' + alert.id);
      assert.equal(read.body.data.severity, alert.severity);
      assert.equal(read.body.data.sourceEvent.id, a.events[0].id);
      assert.equal(JSON.stringify(read.body).includes('synthetic review'), false);
    }
  }
});

test('Alert status fences concurrent writes, stale revisions, and replay', async () => {
  const alert = await addAlert(a.online, 'OPEN', 'LOW');
  const path = '/api/alerts/' + alert.id + '/status';
  const patch = (json) => request(path, { bearer: a.accessToken, method: 'PATCH', json });
  const one = { status: 'ACKNOWLEDGED', expectedRevision: 0, requestId: randomUUID() };
  const two = { status: 'RESOLVED', expectedRevision: 0, requestId: randomUUID() };
  const results = await Promise.all([patch(one), patch(two)]);
  assert.deepEqual(results.map((row) => row.status).sort(), [200, 409]);
  const accepted = results[0].status === 200 ? one : two;
  const retry = await patch(accepted);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.data.replayed, true);
  const next = accepted.status === 'RESOLVED' ? 'OPEN' : 'RESOLVED';
  assert.equal((await patch({ status: next, expectedRevision: 1, requestId: randomUUID() })).status, 200);
  const oldRetry = await patch(accepted);
  assert.equal(oldRetry.body.data.replayed, true);
  assert.equal(oldRetry.body.data.alert.statusRevision, 2);
  assert.equal(oldRetry.body.data.alert.status, next);
  assert.equal((await patch({ ...accepted, reason: 'different' })).status, 409);
  assert.equal((await patch({ ...one, requestId: randomUUID() })).status, 409);
  assert.equal(await database.alertStatusTransition.count({ where: { alertId: alert.id, type: 'STATUS_CHANGED' } }), 2);
});

test('Alert lifecycle fails closed for hidden Alerts and rolls back if audit persistence fails', async () => {
  const [own, foreign, ownerless] = await Promise.all([
    addAlert(a.online, 'OPEN', 'LOW'), addAlert(b.online, 'OPEN', 'LOW'), addAlert(legacy, 'OPEN', 'LOW'),
  ]);
  const payload = { status: 'RESOLVED', expectedRevision: 0, requestId: randomUUID() };
  const patch = (id, bearer, json = payload) => request('/api/alerts/' + id + '/status', { method: 'PATCH', bearer, json });
  const absent = await patch(randomUUID(), a.accessToken);
  assert.equal(absent.status, 404);
  assert.deepEqual(await patch(foreign.id, a.accessToken), absent);
  assert.deepEqual(await patch(ownerless.id, a.accessToken), absent);
  assert.equal((await patch(own.id, agentToken)).status, 401);
  for (const forged of [{ ownerId: a.id }, { actorId: b.id }, { expectedRevision: '0' }, { reason: 'x'.repeat(501) }]) {
    assert.equal((await patch(own.id, a.accessToken, { ...payload, ...forged })).status, 400);
  }
  await database.$executeRaw`CREATE FUNCTION fixture_lifecycle_reject() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Synthetic lifecycle audit rejection'; END $$`;
  await database.$executeRaw`CREATE TRIGGER fixture_lifecycle_reject BEFORE INSERT ON "AlertStatusTransition"
    FOR EACH ROW EXECUTE FUNCTION fixture_lifecycle_reject()`;
  try {
    assert.equal((await patch(own.id, a.accessToken)).status, 500);
    assert.deepEqual(await database.alert.findUniqueOrThrow({ where: { id: own.id } }), own);
    assert.equal(await database.alertStatusTransition.count({ where: { alertId: own.id, type: 'STATUS_CHANGED' } }), 0);
    const title = 'fixture failed creation transaction';
    await assert.rejects(database.alert.create({ data: {
      endpointId: a.online.id, type: 'fixture', title, severity: 'LOW',
    } }), /Synthetic lifecycle audit rejection/);
    assert.equal(await database.alert.count({ where: { title } }), 0);
  } finally {
    await database.$executeRaw`DROP TRIGGER fixture_lifecycle_reject ON "AlertStatusTransition"`;
    await database.$executeRaw`DROP FUNCTION fixture_lifecycle_reject()`;
  }
  assert.equal((await patch(own.id, a.accessToken)).status, 200);
});

test('Alert activity preserves owner scope, validates query bounds, and paginates stably during writes', async () => {
  const [own, foreign, ownerless] = await Promise.all([
    addAlert(a.online, 'OPEN', 'LOW'), addAlert(b.online, 'OPEN', 'LOW'), addAlert(legacy, 'OPEN', 'LOW'),
  ]);
  const path = (id) => '/api/alerts/' + id + '/activity';
  const missing = await get(a, path(randomUUID()));
  assert.equal(missing.status, 404);
  assert.deepEqual(await get(a, path(foreign.id)), missing);
  assert.deepEqual(await get(a, path(ownerless.id)), missing);
  assert.equal((await request(path(own.id), { bearer: agentToken })).status, 401);
  for (const query of ['limit=51', 'limit=1&limit=2', 'before=0', 'before=2147483648', 'type=CASE_LINKED', 'ownerId=' + b.id]) {
    assert.equal((await get(a, path(own.id) + '?' + query)).status, 400);
  }
  const patch = (status, expectedRevision, requestId = randomUUID(), reason) => request('/api/alerts/' + own.id + '/status', {
    bearer: a.accessToken, method: 'PATCH', json: { status, expectedRevision, requestId, reason },
  });
  assert.equal((await patch('ACKNOWLEDGED', 0, own.id, 'x'.repeat(501))).status, 400);
  assert.equal((await patch('ACKNOWLEDGED', 0, own.id, 'reviewed')).status, 200);
  assert.equal((await patch('ACKNOWLEDGED', 0, own.id, 'reviewed')).body.data.replayed, true);
  const first = await get(a, path(own.id) + '?limit=1');
  assert.equal(first.cache, 'no-store');
  assert.equal(first.body.data.total, 2);
  assert.equal(first.body.data.nextBefore, 1);
  assert.equal(first.body.data.creationRecorded, true);
  assert.deepEqual(first.body.data.entries.map(({ revision, actorId, actorType, type, reason }) =>
    ({ revision, actorId, actorType, type, reason })), [
    { revision: 1, actorId: a.id, actorType: 'USER', type: 'STATUS_CHANGED', reason: 'reviewed' },
  ]);
  assert.equal((await patch('RESOLVED', 1)).status, 200);
  const next = (await get(a, path(own.id) + '?limit=1&before=1')).body.data;
  assert.equal(next.total, 3);
  assert.equal(next.nextBefore, null);
  assert.deepEqual(next.entries.map(({ revision, actorId, actorType, type }) => ({ revision, actorId, actorType, type })), [
    { revision: 0, actorId: null, actorType: 'SYSTEM', type: 'ALERT_CREATED' },
  ]);
  const filtered = (await get(a, path(own.id) + '?type=STATUS_CHANGED')).body.data;
  assert.equal(filtered.total, 2);
  assert.equal(filtered.creationRecorded, true);
  assert.deepEqual(filtered.entries.map(({ revision }) => revision), [2, 1]);
  await assert.rejects(database.alertStatusTransition.update({ where: { id: next.entries[0].id }, data: { reason: 'rewrite' } }));
  await assert.rejects(database.$executeRaw`TRUNCATE TABLE "AlertStatusTransition"`);
});

test('Analyst notes and disposition are scoped, idempotent, atomic, and independent of lifecycle', async () => {
  const [own, foreign, ownerless] = await Promise.all([
    addAlert(a.online, 'OPEN', 'HIGH', a.events[0].id), addAlert(b.online, 'OPEN', 'LOW'), addAlert(legacy, 'OPEN', 'LOW'),
  ]);
  const path = (id, type) => '/api/alerts/' + id + '/' + type;
  const note = { requestId: randomUUID(), text: 'fixture analyst note' };
  const assessment = { requestId: randomUUID(), disposition: 'SUSPICIOUS', expectedRevision: 0, reason: 'fixture review' };
  const write = (id, type, json, bearer = a.accessToken) => request(path(id, type), {
    bearer, method: type === 'notes' ? 'POST' : 'PATCH', json,
  });
  for (const id of [foreign.id, ownerless.id, randomUUID()]) {
    assert.equal((await get(a, path(id, 'notes'))).status, 404);
    assert.equal((await write(id, 'notes', note)).status, 404);
    assert.equal((await write(id, 'disposition', assessment)).status, 404);
  }
  assert.equal((await request(path(own.id, 'notes'), { bearer: agentToken })).status, 401);
  assert.equal((await write(own.id, 'notes', note, agentToken)).status, 401);
  assert.equal((await write(own.id, 'disposition', assessment, agentToken)).status, 401);
  for (const fields of [{ authorId: b.id }, { ownerId: b.id }, { text: 'x'.repeat(2001) }, { text: '   ' }]) {
    assert.equal((await write(own.id, 'notes', { ...note, ...fields })).status, 400);
  }
  for (const fields of [{ actorId: b.id }, { ownerId: b.id }, { disposition: 'MALICIOUS' }, { reason: ' ' }, { reason: 'x'.repeat(501) }]) {
    assert.equal((await write(own.id, 'disposition', { ...assessment, ...fields })).status, 400);
  }
  const duplicateNotes = await Promise.all([write(own.id, 'notes', note), write(own.id, 'notes', note)]);
  assert.deepEqual(duplicateNotes.map((row) => row.status).sort(), [200, 201]);
  const saved = duplicateNotes[0].body.data.note;
  assert.equal(duplicateNotes[1].body.data.note.id, saved.id);
  assert.equal(saved.authorId, a.id);
  assert.equal((await write(own.id, 'notes', { ...note, text: 'changed' })).status, 409);
  await assert.rejects(database.alertNote.update({ where: { id: saved.id }, data: { text: 'rewrite' } }));
  await assert.rejects(database.alertNote.delete({ where: { id: saved.id } }));
  assert.equal((await write(own.id, 'notes', { requestId: randomUUID(), text: 'later note' })).status, 201);
  const page = (await get(a, path(own.id, 'notes') + '?limit=1')).body.data;
  assert.equal(page.entries[0].text, 'later note');
  const older = (await get(a, path(own.id, 'notes') + '?limit=1&before=' + page.nextBefore)).body.data;
  assert.equal(older.entries[0].id, saved.id);
  assert.equal(older.nextBefore, null);
  const other = { ...assessment, requestId: randomUUID(), disposition: 'INCONCLUSIVE' };
  const submissions = await Promise.all([write(own.id, 'disposition', assessment), write(own.id, 'disposition', other)]);
  assert.deepEqual(submissions.map((row) => row.status).sort(), [200, 409]);
  const winner = submissions[0].status === 200 ? assessment : other;
  assert.equal((await write(own.id, 'disposition', winner)).body.data.replayed, true);
  assert.equal((await write(own.id, 'disposition', { ...winner, reason: 'changed' })).status, 409);
  const transition = await request(path(own.id, 'status'), {
    bearer: a.accessToken, method: 'PATCH', json: { status: 'ACKNOWLEDGED', expectedRevision: 0, requestId: randomUUID() },
  });
  assert.equal(transition.status, 200);
  const activity = (await get(a, path(own.id, 'activity'))).body.data.entries;
  assert.deepEqual(activity.map((entry) => entry.type), ['STATUS_CHANGED', 'DISPOSITION_CHANGED', 'NOTE_ADDED', 'NOTE_ADDED', 'ALERT_CREATED']);
  assert.equal(activity.find((entry) => entry.noteId === saved.id).reason, null);
  assert.equal(JSON.stringify(activity).includes(note.text), false);
  assert.equal(activity[1].previousDisposition, 'UNREVIEWED');
  assert.equal(activity[1].disposition, winner.disposition);
  const detail = (await get(a, '/api/alerts/' + own.id)).body.data;
  assert.equal(detail.status, 'ACKNOWLEDGED');
  assert.equal(detail.statusRevision, 1);
  assert.equal(detail.disposition, winner.disposition);
  assert.equal(detail.dispositionRevision, 1);
  assert.equal(detail.severity, own.severity);
  assert.equal(detail.sourceEvent.id, own.sourceEventId);

  await database.$executeRaw`CREATE FUNCTION fixture_reject_triage() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Synthetic triage audit rejection'; END $$`;
  await database.$executeRaw`CREATE TRIGGER fixture_reject_triage BEFORE INSERT ON "AlertStatusTransition"
    FOR EACH ROW EXECUTE FUNCTION fixture_reject_triage()`;
  try {
    assert.equal((await write(own.id, 'notes', { requestId: randomUUID(), text: 'rolled back' })).status, 500);
    assert.equal((await write(own.id, 'disposition', {
      ...assessment, requestId: randomUUID(), expectedRevision: 1, disposition: 'FALSE_POSITIVE',
    })).status, 500);
    assert.equal(await database.alertNote.count({ where: { alertId: own.id } }), 2);
    assert.equal((await get(a, '/api/alerts/' + own.id)).body.data.disposition, winner.disposition);
    assert.equal((await get(a, path(own.id, 'activity'))).body.data.total, 5);
  } finally {
    await database.$executeRaw`DROP TRIGGER fixture_reject_triage ON "AlertStatusTransition"`;
    await database.$executeRaw`DROP FUNCTION fixture_reject_triage()`;
  }
});
