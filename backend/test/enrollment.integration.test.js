const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { closeHttp, historicalAlertFields, historicalEventFields, insertHistoricalEndpoint, issueAgentFixture, loopbackServer } = require('./httpFixture');
const { after, before, test } = require('node:test');
const { PrismaClient } = require('@prisma/client');
const jwt = require('jsonwebtoken');
const { Transport } = require('winston');
const { WebSocket } = require('ws');
const { digestEnrollmentToken, generateEnrollmentToken } = require('../src/utils/enrollmentTokens');
const { openFixtures, previousMigrationSchema, prismaMigrate } = require('./disposableDatabase');

let prisma, upgrade, upgradeUrl, legacy, freshUrl, server, sockets, base, agentTokens, userA, userB;
const logs = [];
const knownSecrets = [];
const tokenRoute = '/api/enrollment-tokens';
const agentRoute = '/api/agent/register';
const inventory = (override = {}) => ({
  hostname: `fixture-${randomUUID()}`,
  deviceUuid: randomUUID(),
  operatingSystem: 'Synthetic Windows',
  architecture: 'X64',
  username: 'fixture',
  agentVersion: '1.0',
  ...override,
});
const asEndpoint = ({ deviceUuid, hostname, operatingSystem, architecture, username, agentVersion }, ownerId) => ({
  deviceUuid, hostname, osName: operatingSystem, architecture, username, agentVersion, ownerId, agentId: randomUUID(),
});
const historicalEndpointFields = Object.fromEntries(
  ['id', 'ownerId', 'agentId', 'deviceUuid', 'hostname', 'ipAddress', 'osName', 'architecture',
    'username', 'agentVersion', 'status', 'cpuUsage', 'memoryUsage', 'lastSeenAt', 'createdAt', 'updatedAt']
    .map((field) => [field, true]),
);
const heartbeat = () => ({ cpuUsage: 5, memoryUsage: 10, timestamp: new Date().toISOString() });
const event = () => ({
  eventType: 'PROCESS_STARTED',
  timestamp: new Date().toISOString(),
  payload: {
    processId: 1, processName: 'fixture', executablePath: null,
    parentProcessId: null, parentProcessName: null, commandLine: null, username: null,
  },
});

const request = async (route, { method = 'GET', bearer, secret, json, raw, headers } = {}) => {
  const response = await fetch(base + route, {
    method,
    headers: {
      ...(bearer && { authorization: `Bearer ${bearer}` }),
      ...(secret !== undefined && { 'x-enrollment-token': secret }),
      ...(json !== undefined || raw !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: raw ?? (json === undefined ? undefined : JSON.stringify(json)),
  });
  return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() };
};

const issue = async (user, options = {}) => {
  const response = await request(tokenRoute, { method: 'POST', bearer: user.bearer, json: options });
  assert.equal(response.status, 201);
  assert.equal(response.cache, 'no-store');
  const { data } = response.body;
  knownSecrets.push(data.token);
  return data;
};
const revoke = (user, id) => request(`${tokenRoute}/${id}/revoke`, { method: 'POST', bearer: user.bearer });
const enroll = async (secret, data) => {
  const response = await request(agentRoute, { method: 'POST', secret, json: data });
  assert.equal(response.cache, 'no-store');
  if (response.status === 201) knownSecrets.push(response.body.data.agentToken, response.body.data.renewableCredential);
  else assert.equal(response.body.data, undefined);
  return response;
};
const getToken = (id) => prisma.enrollmentToken.findUniqueOrThrow({ where: { id } });

const signup = async () => {
  const credentials = { email: `${randomUUID()}@example.test`, password: 'Synthetic Test Password 2026' };
  const response = await request('/api/auth/register', { method: 'POST', json: credentials });
  assert.equal(response.status, 201);
  return { credentials, id: response.body.data.user.id, bearer: response.body.data.tokens.accessToken };
};

before(async () => {
  [freshUrl, upgradeUrl] = await openFixtures();
  prismaMigrate('deploy', freshUrl);
  assert.match(prismaMigrate('status', freshUrl), /up to date/i);
  prismaMigrate('deploy', upgradeUrl, previousMigrationSchema());

  upgrade = new PrismaClient({ datasourceUrl: upgradeUrl });
  const owner = await upgrade.user.create({ data: { email: 'legacy@example.test', passwordHash: 'fixture' } });
  const endpoint = await insertHistoricalEndpoint(upgrade, asEndpoint(inventory()));
  const ownedEndpoint = await insertHistoricalEndpoint(upgrade, asEndpoint(inventory(), owner.id));
  const savedEvent = await upgrade.event.create({
    data: { endpointId: endpoint.id, eventType: 'PROCESS_STARTED', payload: { processId: 1 } },
    select: historicalEventFields,
  });
  const alert = await upgrade.alert.create({
    data: { endpointId: endpoint.id, sourceEventId: savedEvent.id, type: 'fixture', title: 'Fixture', severity: 'LOW' },
    select: historicalAlertFields,
  });
  const refresh = await upgrade.refreshToken.create({
    data: { userId: owner.id, tokenHash: 'fixture', expiresAt: new Date(Date.now() + 60000) },
    select: { id: true, userId: true, tokenHash: true, expiresAt: true, revokedAt: true, createdAt: true },
  });
  legacy = { owner, endpoint, ownedEndpoint, savedEvent, alert, refresh: { ...refresh, sessionId: null } };
  prismaMigrate('deploy', upgradeUrl);
  assert.match(prismaMigrate('status', upgradeUrl), /up to date/i);

  Object.assign(process.env, {
    DATABASE_URL: freshUrl,
    NODE_ENV: 'test',
    JWT_ACCESS_SECRET: randomUUID() + randomUUID(),
    JWT_REFRESH_SECRET: randomUUID() + randomUUID(),
    AGENT_JWT_SECRET: randomUUID() + randomUUID(),
    BCRYPT_SALT_ROUNDS: '10',
    ENDPOINT_STATUS_CHECK_INTERVAL_SECONDS: '1',
    ENROLLMENT_ALLOW_LOOPBACK_HTTP: 'true',
  });
  delete process.env.JWT_SECRET;
  delete process.env.ENROLLMENT_TRUSTED_PROXY_IP;
  const logger = require('../src/config/logger');
  logger.clear();
  logger.add(new class extends Transport {
    log(info, callback) {
      logs.push(JSON.stringify(info));
      callback();
    }
  }());
  prisma = require('../src/config/prisma');
  agentTokens = require('../src/utils/agentTokens');
  ({ server: server, base } = await loopbackServer(require('../src/app')));
  sockets = require('../src/websocket').initializeWebSocketServer(server);
  [userA, userB] = await Promise.all([signup(), signup()]);
});

after(async () => {
  sockets?.close();
  await closeHttp(server);
  await Promise.all([prisma?.$disconnect(), upgrade?.$disconnect()]);
});

test('populated upgrade preserves both endpoint identities and related historical records', async () => {
  for (const [model, original] of [
    [upgrade.user, legacy.owner], [upgrade.endpoint, legacy.endpoint], [upgrade.endpoint, legacy.ownedEndpoint],
    [upgrade.event, { ...legacy.savedEvent, producerEventId: null, schemaVersion: null, category: null, source: null }],
    [upgrade.alert, { ...legacy.alert, detectionId: null }], [upgrade.refreshToken, legacy.refresh],
  ]) {
    const select = model === upgrade.endpoint ? historicalEndpointFields : undefined;
    assert.deepEqual(await model.findUniqueOrThrow({ where: { id: original.id }, select }), original);
  }
  assert.equal(await upgrade.enrollmentToken.count(), 0);
});

test('dashboard auth login, refresh rotation, logout and me still work', async () => {
  const login = await request('/api/auth/login', { method: 'POST', json: userA.credentials });
  assert.equal(login.status, 200);
  const { accessToken, refreshToken } = login.body.data.tokens;
  const current = await request('/api/users/me', { bearer: accessToken });
  assert.equal(current.body.data.user.id, userA.id);
  const refresh = () => request('/api/auth/refresh', { method: 'POST', json: { refreshToken } });
  const rotated = await refresh();
  assert.equal(rotated.status, 200);
  assert.equal((await refresh()).status, 401);
  const next = rotated.body.data.tokens.refreshToken;
  assert.equal((await request('/api/auth/logout', { method: 'POST', json: { refreshToken: next } })).status, 200);
  assert.equal((await request('/api/auth/refresh', { method: 'POST', json: { refreshToken: next } })).status, 401);
});

test('token management enforces authentication, owner isolation, bounds and revocation semantics', async () => {
  for (const [route, method] of [[tokenRoute, 'POST'], [tokenRoute, 'GET'], [`${tokenRoute}/${randomUUID()}/revoke`, 'POST']]) {
    assert.equal((await request(route, { method, json: method === 'POST' ? {} : undefined })).status, 401);
  }
  const own = await issue(userA, { expiresInMinutes: 1, label: 'Fixture label' });
  const foreign = await issue(userB, { expiresInMinutes: 1440 });
  const record = await getToken(own.id);
  assert.equal(record.ownerId, userA.id);
  assert.equal(record.tokenHash, digestEnrollmentToken(own.token));
  assert.equal(Object.values(record).includes(own.token), false);
  assert.equal(record.expiresAt - record.createdAt, 60000);
  for (const json of [{ ownerId: userB.id }, { expiresInMinutes: 0 }, { expiresInMinutes: 1441 }]) {
    assert.equal((await request(tokenRoute, { method: 'POST', bearer: userA.bearer, json })).status, 400);
  }
  const list = await request(tokenRoute, { bearer: userA.bearer });
  assert.deepEqual(list.body.data.tokens.map(({ id }) => id), [own.id]);
  assert.equal(list.body.data.tokens[0].status, 'active');
  assert.doesNotMatch(JSON.stringify(list.body), /tokenHash|agentToken|"token"/);
  assert.equal((await revoke(userA, foreign.id)).status, 404);
  assert.equal((await revoke(userA, randomUUID())).status, 404);
  assert.equal((await revoke(userA, 'invalid')).status, 400);
  const revoked = await revoke(userA, own.id);
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.data.status, 'revoked');
  assert.deepEqual(await revoke(userA, own.id), revoked);
  assert.equal((await enroll(own.token, inventory())).status, 401);
});

test('parallel requests cannot bypass the ten-active-token cap', async () => {
  const user = await signup();
  const responses = await Promise.all(Array.from({ length: 12 }, () =>
    request(tokenRoute, { method: 'POST', bearer: user.bearer, json: {} })));
  assert.equal(responses.filter(({ status }) => status === 201).length, 10);
  assert.equal(responses.filter(({ status }) => status === 429).length, 2);
  assert.equal(await prisma.enrollmentToken.count({ where: { ownerId: user.id } }), 10);
});

test('valid enrollment returns compatible credentials and consumes an owner-bound token', async () => {
  const token = await issue(userA);
  const input = inventory();
  const enrolled = await enroll(token.token, input);
  assert.equal(enrolled.status, 201);
  const { agentId, agentToken } = enrolled.body.data;
  const endpoint = await prisma.endpoint.findUniqueOrThrow({ where: { deviceUuid: input.deviceUuid } });
  assert.equal(endpoint.ownerId, userA.id);
  assert.equal(endpoint.agentId, agentId);
  assert.notEqual(agentId, input.deviceUuid);
  const claims = agentTokens.verifyAgentToken(agentToken);
  assert.equal(claims.sub, endpoint.id);
  assert.equal(claims.deviceUuid, endpoint.deviceUuid);
  assert.equal(claims.type, 'agent');
  const record = await getToken(token.id);
  assert.equal(record.endpointId, endpoint.id);
  assert.ok(record.consumedAt instanceof Date);
  const sendHeartbeat = (bearer) => request('/api/agent/heartbeat', { method: 'POST', bearer, json: heartbeat() });
  assert.equal((await sendHeartbeat(agentToken)).status, 200);
  assert.equal((await sendHeartbeat(token.token)).status, 401);
  assert.equal((await sendHeartbeat(userA.bearer)).status, 401);
  const identity = { type: 'agent', agentId, deviceUuid: endpoint.deviceUuid, sid: claims.sid };
  const options = { subject: endpoint.id, audience: 'guardian-edr-agent', issuer: 'guardian-edr' };
  const key = process.env.AGENT_JWT_SECRET;
  for (const invalid of [
    jwt.sign({ ...identity, sid: undefined }, key, { ...options, expiresIn: 60 }),
    jwt.sign(identity, key, options),
    jwt.sign(identity, key, { ...options, expiresIn: -1 }),
    jwt.sign(identity, key, { ...options, audience: 'other', expiresIn: 60 }),
    jwt.sign({ ...identity, agentId: randomUUID() }, key, { ...options, expiresIn: 60 }),
  ]) {
    assert.equal((await sendHeartbeat(invalid)).status, 401);
  }
  assert.equal((await request(tokenRoute, { bearer: token.token })).status, 401);
  assert.equal((await enroll(token.token, input)).status, 401);
  assert.equal((await revoke(userA, token.id)).status, 409);
  assert.equal((await sendHeartbeat(agentToken)).status, 200);
});

test('invalid enrollment requests fail closed and never echo secrets', async () => {
  const token = await issue(userA);
  const expired = await issue(userA);
  await prisma.enrollmentToken.update({ where: { id: expired.id }, data: { expiresAt: new Date(0) } });
  const count = await prisma.endpoint.count();
  for (const [secret, data, status] of [
    [undefined, inventory(), 401], ['malformed-fixture', inventory(), 401],
    [generateEnrollmentToken(), inventory(), 401], [expired.token, inventory(), 401],
    [token.token, inventory({ ownerId: userB.id }), 400],
    [token.token, inventory({ hostname: 'x'.repeat(256) }), 400],
    [token.token, inventory({ [token.token]: 'unexpected field' }), 400],
  ]) {
    const response = await enroll(secret, data);
    assert.equal(response.status, status);
    if (secret) assert.equal(JSON.stringify(response.body).includes(secret), false);
  }
  const badJson = await request(agentRoute, { method: 'POST', secret: token.token, raw: `"${token.token}` });
  assert.equal(badJson.status, 400);
  assert.equal(JSON.stringify(badJson.body).includes(token.token), false);
  assert.equal((await request(`${agentRoute}?test=${token.token}`, { method: 'POST' })).status, 400);
  assert.equal((await request(agentRoute, {
    method: 'POST', secret: token.token, json: inventory(), headers: { 'x-forwarded-proto': 'https' },
  })).status, 403);
  assert.equal((await getToken(token.id)).consumedAt, null);
  assert.equal((await getToken(expired.id)).consumedAt, null);
  assert.equal(await prisma.endpoint.count(), count);
  await revoke(userA, token.id);
});

test('concurrent replay has exactly one committed endpoint and credential', async () => {
  const token = await issue(userA);
  const inputs = Array.from({ length: 6 }, () => inventory());
  const results = await Promise.all(inputs.map((input) => enroll(token.token, input)));
  assert.equal(results.filter(({ status }) => status === 201).length, 1);
  assert.equal(results.filter(({ status }) => status === 401).length, 5);
  const endpoints = await prisma.endpoint.findMany({ where: { deviceUuid: { in: inputs.map(({ deviceUuid }) => deviceUuid) } } });
  assert.equal(endpoints.length, 1);
  const record = await getToken(token.id);
  assert.equal(record.endpointId, endpoints[0].id);
  assert.ok(record.consumedAt);
  assert.equal((await enroll(token.token, inventory())).status, 401);
  assert.deepEqual(await getToken(token.id), record);
});

test('enrollment and revocation commit one valid terminal state', async () => {
  const token = await issue(userA);
  const input = inventory();
  const [registration, revocation] = await Promise.all([enroll(token.token, input), revoke(userA, token.id)]);
  const record = await getToken(token.id);
  const endpoint = await prisma.endpoint.findUnique({ where: { deviceUuid: input.deviceUuid } });
  if (registration.status === 201) {
    assert.equal(revocation.status, 409);
    assert.equal(record.endpointId, endpoint.id);
    assert.ok(record.consumedAt);
    assert.equal(record.revokedAt, null);
  } else {
    assert.equal(registration.status, 401);
    assert.equal(revocation.status, 200);
    assert.equal(endpoint, null);
    assert.ok(record.revokedAt);
    assert.equal(record.consumedAt, null);
  }
  assert.equal((await enroll(token.token, inventory())).status, 401);
});

test('two owners racing the same device produce one endpoint and leave the losing token active', async () => {
  const tokens = await Promise.all([issue(userA), issue(userB)]);
  const input = inventory();
  const results = await Promise.all(tokens.map(({ token }) => enroll(token, input)));
  assert.deepEqual(results.map(({ status }) => status).sort(), [201, 401]);
  const winner = results.findIndex(({ status }) => status === 201);
  const endpoint = await prisma.endpoint.findUniqueOrThrow({ where: { deviceUuid: input.deviceUuid } });
  assert.equal(endpoint.ownerId, [userA.id, userB.id][winner]);
  assert.equal((await getToken(tokens[winner].id)).endpointId, endpoint.id);
  assert.equal((await getToken(tokens[1 - winner].id)).consumedAt, null);
  assert.equal((await enroll(tokens[1 - winner].token, inventory())).status, 201);
});

test('a token expiring while its row is locked cannot commit enrollment', async () => {
  const token = await issue(userA);
  const input = inventory();
  await prisma.$executeRaw`
    UPDATE "EnrollmentToken" SET "expiresAt" = clock_timestamp() + interval '2 seconds'
    WHERE "id" = ${token.id}::uuid
  `;
  let unlock;
  const release = new Promise((resolve) => { unlock = resolve; });
  let locked;
  const ready = new Promise((resolve) => { locked = resolve; });
  const hold = prisma.$transaction(async (transaction) => {
    await transaction.$queryRaw`SELECT "id" FROM "EnrollmentToken" WHERE "id" = ${token.id}::uuid FOR UPDATE`;
    locked();
    await release;
  });
  await ready;
  const attempt = enroll(token.token, input);
  try {
    const deadline = Date.now() + 1500;
    const queryPattern = '%SELECT "id", "ownerId" FROM "EnrollmentToken"%';
    for (;;) {
      const [{ waiting }] = await prisma.$queryRaw`
        SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE ${queryPattern}
        ) AS waiting
      `;
      if (waiting) break;
      assert.ok(Date.now() < deadline, 'enrollment did not wait on the token row lock');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await prisma.$queryRaw`SELECT 1::integer AS waited FROM pg_sleep(2)`;
  } finally {
    unlock();
    await hold;
  }
  assert.equal((await attempt).status, 401);
  assert.equal((await getToken(token.id)).consumedAt, null);
  assert.equal(await prisma.endpoint.findUnique({ where: { deviceUuid: input.deviceUuid } }), null);
});

test('credential signing failure rolls back the endpoint and does not consume the token', async (context) => {
  const token = await issue(userA);
  const input = inventory();
  const signing = context.mock.method(agentTokens, 'signAgentToken', () => {
    throw new Error(`Synthetic signing exception containing ${token.token}`);
  });
  const failed = await enroll(token.token, input);
  assert.equal(failed.status, 500);
  assert.equal(await prisma.endpoint.findUnique({ where: { deviceUuid: input.deviceUuid } }), null);
  assert.equal((await getToken(token.id)).consumedAt, null);
  signing.mock.restore();
  assert.equal((await enroll(token.token, input)).status, 201);
});

test('existing owned identities and telemetry survive same-owner and cross-owner conflicts', async () => {
  const data = inventory();
  const endpoint = await prisma.endpoint.create({ data: asEndpoint(data, userA.id) });
  const signed = (await issueAgentFixture(prisma, endpoint)).agentToken;
  const telemetry = await request('/api/agent/events', { method: 'POST', bearer: signed, json: event() });
  assert.equal(telemetry.status, 201);
  const saved = await prisma.event.findUniqueOrThrow({ where: { id: telemetry.body.data.event.id } });
  const conflicting = { ...data, hostname: inventory().hostname };
  assert.equal((await enroll(undefined, conflicting)).status, 401);
  for (const owner of [userA, userB]) {
    const token = await issue(owner);
    assert.equal((await enroll(token.token, conflicting)).status, 401);
    assert.equal((await getToken(token.id)).consumedAt, null);
    await revoke(owner, token.id);
  }
  assert.deepEqual(await prisma.endpoint.findUnique({ where: { id: endpoint.id } }), endpoint);
  assert.deepEqual(await prisma.event.findUnique({ where: { id: saved.id } }), saved);
  assert.equal((await request('/api/agent/heartbeat', { method: 'POST', bearer: signed, json: heartbeat() })).status, 200);
  assert.equal((await request(`/api/endpoints/${endpoint.id}`, { bearer: userB.bearer })).status, 404);
});

test('legacy ownerless endpoints cannot enroll, send data, or appear in authenticated dashboard views', async () => {
  const user = await signup();
  const data = inventory();
  const endpoint = await prisma.endpoint.create({ data: asEndpoint(data) });
  await prisma.event.create({ data: { endpointId: endpoint.id, eventType: 'PROCESS_STARTED', payload: {} } });
  await prisma.alert.create({ data: { endpointId: endpoint.id, type: 'fixture', title: 'Fixture', severity: 'LOW' } });
  const signed = agentTokens.signAgentToken({ ...endpoint, endpointId: endpoint.id });
  const token = await issue(user);
  assert.equal((await enroll(token.token, data)).status, 401);
  assert.equal((await getToken(token.id)).consumedAt, null);
  assert.equal((await request('/api/agent/heartbeat', { method: 'POST', bearer: signed, json: heartbeat() })).status, 401);
  assert.equal((await request('/api/agent/events', { method: 'POST', bearer: signed, json: event() })).status, 401);
  assert.equal((await request(`/api/endpoints/${endpoint.id}`, { bearer: user.bearer })).status, 404);
  assert.equal((await request(`/api/endpoints/${endpoint.id}/events`, { bearer: user.bearer })).status, 404);
  assert.deepEqual((await request('/api/endpoints', { bearer: user.bearer })).body.data.endpoints, []);
  assert.deepEqual((await request(`/api/events?endpointId=${endpoint.id}`, { bearer: user.bearer })).body.data.events, []);
  assert.deepEqual((await request('/api/dashboard/summary', { bearer: user.bearer })).body.data.summary, {
    totalEndpoints: 0, onlineEndpoints: 0, offlineEndpoints: 0, unknownEndpoints: 0, isolatedEndpoints: 0, totalAlerts: 0,
  });
  assert.deepEqual(await prisma.endpoint.findUnique({ where: { id: endpoint.id } }), endpoint);
  assert.equal(await prisma.event.count({ where: { endpointId: endpoint.id } }), 1);
  assert.equal(await prisma.alert.count({ where: { endpointId: endpoint.id } }), 1);
});

test('dashboard sockets reject bootstrap secrets in URLs and offline monitoring still runs', { timeout: 10000 }, async () => {
  const token = await issue(userB);
  const wsUrl = base.replace('http:', 'ws:') + '/ws?token=';
  const rejected = new WebSocket(wsUrl + token.token);
  await assert.rejects(once(rejected, 'open'), /404/);
    const input = inventory();
    const response = await enroll(token.token, input);
    assert.equal(response.status, 201);
    const endpoint = await prisma.endpoint.findUniqueOrThrow({ where: { deviceUuid: input.deviceUuid } });
    const signed = response.body.data.agentToken;
    assert.equal((await request('/api/agent/heartbeat', { method: 'POST', bearer: signed, json: heartbeat() })).status, 200);
    await prisma.alert.create({ data: { endpointId: endpoint.id, type: 'fixture', title: 'Fixture', severity: 'LOW' } });
    await prisma.endpoint.update({ where: { id: endpoint.id }, data: { heartbeatReceivedAt: new Date(0) } });
    const timeout = Date.now() + 5000;
    while ((await prisma.endpoint.findUnique({ where: { id: endpoint.id } })).connectivity !== 'OFFLINE') {
      assert.ok(Date.now() < timeout, 'offline monitor did not transition the fixture');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
});

test('captured application logs omit issued enrollment and agent secrets', () => {
  assert.ok(logs.some((entry) => entry.includes('Enrollment token created')));
  assert.ok(logs.some((entry) => entry.includes('Enrollment request failed')));
  assert.ok(logs.some((entry) => entry.includes('Endpoint enrolled')));
  const output = logs.join('\n');
  for (const secret of knownSecrets) {
    assert.ok(!output.includes(secret), 'application logs leaked a fixture credential');
  }
});

const exchange = (operation, json) => request(`/api/agent/credentials/${operation}`, { method: 'POST', json });
const renew = ({ endpointId, agentId, renewableCredential }) => exchange('refresh', { endpointId, agentId, renewableCredential });
const manage = (user, endpointId, operation) => request(`/api/endpoints/${endpointId}/credentials/${operation}`, {
  method: 'POST', bearer: user.bearer,
});
const sendHeartbeat = (bearer) => request('/api/agent/heartbeat', { method: 'POST', bearer, json: heartbeat() });

const postHeartbeat = (bearer, json, raw) => request('/api/agent/heartbeat', { method: 'POST', bearer, json, raw });
const openStream = (bearer) => request('/api/agent/heartbeat/stream', { method: 'POST', bearer, json: {} });
const newAgent = async () => (await enroll((await issue(userA)).token, inventory())).body.data;
const readEndpoint = (id) => prisma.endpoint.findUniqueOrThrow({ where: { id } });

test('file events persist immutably through both ingestion routes and owner-scoped mixed reads', async () => {
  const fixtures = require('./fixtures/telemetry-v1.json');
  const file = { ...fixtures.file, eventId: randomUUID() };
  const process = { ...fixtures.process, eventId: randomUUID() };
  const agent = await newAgent();
  const post = (suffix, json, bearer = agent.agentToken) =>
    request('/api/agent/events' + suffix, { method: 'POST', bearer, json });
  assert.equal((await post('', file, userA.bearer)).status, 401);
  const endpoint = await readEndpoint(agent.endpointId);
  const expired = agentTokens.signAgentToken({ ...endpoint, endpointId: endpoint.id,
    sessionId: agent.credentialSessionId, expiresIn: -1 });
  assert.equal((await post('', file, expired)).status, 401);
  const batch = await post('/batch', { events: [
    file, process,
    { ...file, eventId: randomUUID(), payload: { ...file.payload, previousPath: null } },
    { ...file, eventId: randomUUID(), category: 'NETWORK' },
    { ...file, eventId: randomUUID(), category: 'WINDOWS_SECURITY' },
  ] });
  assert.equal(batch.status, 200);
  assert.deepEqual(batch.body.data.results.map(({ status }) => status),
    ['accepted', 'accepted', 'rejected', 'rejected', 'rejected']);
  const create = { ...file, eventId: randomUUID(), eventType: 'FILE_CREATED', payload: { ...file.payload, previousPath: null } };
  const concurrent = await Promise.all(Array.from({ length: 5 }, () => post('', create)));
  assert.deepEqual(concurrent.map(({ status }) => status).sort(), [200, 200, 200, 200, 201]);
  const [saved] = await prisma.event.findMany({ where: { endpointId: agent.endpointId, producerEventId: file.eventId } });
  assert.equal(saved.category, 'FILE');
  assert.deepEqual(saved.payload, file.payload);
  assert.ok(+saved.createdAt > +saved.occurredAt);
  assert.equal((await post('', { ...file, payload: { ...file.payload, path: 'C:/fixture/conflict.txt' } })).status, 409);
  assert.deepEqual(await prisma.event.findUniqueOrThrow({ where: { id: saved.id } }), saved);
  assert.equal(await prisma.event.count({ where: { endpointId: agent.endpointId } }), 3);
  const query = `/api/events?endpointId=${agent.endpointId}`;
  const own = await request(query + '&category=FILE&limit=1', { bearer: userA.bearer });
  assert.equal(own.body.data.pagination.total, 2);
  assert.equal(own.body.data.events[0].category, 'FILE');
  assert.ok(own.body.data.events[0].payload.path);
  const renameQuery = query + '&category=FILE&eventType=FILE_RENAMED';
  const interval = '&from=2025-01-02T03%3A04%3A05.123Z&to=2025-01-02T03%3A04%3A06Z';
  const filtered = await request(renameQuery + interval, { bearer: userA.bearer });
  assert.equal(filtered.body.data.pagination.total, 1);
  assert.equal(filtered.body.data.events[0].id, saved.id);
  const foreignFiltered = await request(renameQuery + interval, { bearer: userB.bearer });
  assert.equal(foreignFiltered.body.data.pagination.total, 0);
  assert.deepEqual(foreignFiltered.body.data.events, []);
  const excluded = await request(renameQuery + '&to=2025-01-02T03%3A04%3A05.123Z', { bearer: userA.bearer });
  assert.equal(excluded.body.data.pagination.total, 0);
  for (const suffix of ['&from=2025-01-01', '&limit=101', '&page=10001',
    '&from=2025-01-03T00%3A00%3A00Z&to=2025-01-01T00%3A00%3A00Z']) {
    assert.equal((await request(renameQuery + suffix, { bearer: userA.bearer })).status, 400);
  }
  assert.equal((await request(query + '&category=PROCESS', { bearer: userA.bearer })).body.data.pagination.total, 1);
  assert.deepEqual((await request(query, { bearer: userB.bearer })).body.data.events, []);
  assert.equal((await request(`/api/endpoints/${agent.endpointId}/events`, { bearer: userB.bearer })).status, 404);
  assert.equal((await manage(userA, agent.endpointId, 'revoke')).status, 200);
  assert.equal((await post('', file)).status, 401);
});

test('network batch and single ingestion preserve immutable identities and owner isolation', async () => {
  const fixtures = require('./fixtures/telemetry-v1.json');
  const event = { ...fixtures.network, eventId: randomUUID() };
  const agent = await newAgent();
  const other = await newAgent();
  const post = (json, bearer = agent.agentToken, suffix = '') =>
    request('/api/agent/events' + suffix, { method: 'POST', bearer, json });
  const endpoint = await readEndpoint(agent.endpointId);
  const expired = agentTokens.signAgentToken({ ...endpoint, endpointId: endpoint.id,
    sessionId: agent.credentialSessionId, expiresIn: -1 });
  assert.equal((await post(event, expired)).status, 401);
  assert.equal((await post(event, userA.bearer)).status, 401);
  assert.equal((await post({ ...event, endpointId: other.endpointId })).status, 400);
  const concurrent = await Promise.all(Array.from({ length: 5 }, () => post(event)));
  assert.deepEqual(concurrent.map(({ status }) => status).sort(), [200, 200, 200, 200, 201]);
  const [saved] = await prisma.event.findMany({ where: { endpointId: agent.endpointId, producerEventId: event.eventId } });
  assert.deepEqual(saved.payload, event.payload);
  assert.equal(saved.category, 'NETWORK');
  assert.ok(+saved.createdAt > +saved.occurredAt);
  assert.equal((await post({ ...event, payload: { ...event.payload, localPort: 1234 } })).status, 409);
  assert.deepEqual(await prisma.event.findUniqueOrThrow({ where: { id: saved.id } }), saved);
  assert.equal((await post(event, other.agentToken)).status, 201);
  const batch = await post({ events: [
    event, { ...fixtures.process, eventId: randomUUID() }, { ...fixtures.file, eventId: randomUUID() },
    { ...event, eventId: randomUUID() },
    { ...event, eventId: randomUUID(), payload: { ...event.payload, remotePort: 1234 } },
    { ...event, eventId: randomUUID(), category: 'WINDOWS_SECURITY', source: 'windows.eventlog.security',
      eventType: 'SECURITY_EVENT_OBSERVED', payload: { channel: 'Security', provider: 'Fixture',
        eventId: 4624, recordId: null, computerName: null } },
  ] }, agent.agentToken, '/batch');
  assert.equal(batch.status, 200);
  assert.deepEqual(batch.body.data.results.map(({ status }) => status),
    ['duplicate', 'accepted', 'accepted', 'accepted', 'rejected', 'rejected']);
  const query = `/api/events?category=NETWORK&endpointId=${agent.endpointId}`;
  assert.equal((await request(query, { bearer: userA.bearer })).body.data.pagination.total, 2);
  const ownerless = await prisma.endpoint.create({ data: asEndpoint(inventory()) });
  await prisma.event.create({ data: {
    endpointId: ownerless.id, producerEventId: randomUUID(), schemaVersion: 1, category: 'NETWORK',
    eventType: event.eventType, source: event.source, occurredAt: new Date(event.occurredAt), payload: event.payload,
  } });
  const read = async (suffix) => (await request(query + suffix, { bearer: userA.bearer })).body.data;
  const filters = '&protocol=UDP&observationKind=UDP_ENDPOINT&from=2025-01-02T03:04:05.123Z&to=2025-01-02T03:04:06Z';
  const first = await read(filters + '&limit=1');
  const second = await read(filters + '&limit=1&page=2');
  assert.equal(first.pagination.total, 2);
  assert.equal(first.pagination.totalPages, 2);
  assert.equal(second.pagination.total, 2);
  assert.notEqual(first.events[0].id, second.events[0].id);
  assert.equal(first.events[0].payload.protocol, 'UDP');
  assert.equal((await read('&protocol=TCP')).pagination.total, 0);
  assert.equal((await read('&observationKind=TCP_LISTENER')).pagination.total, 0);
  assert.equal((await read('&to=2025-01-02T03:04:05.123Z')).pagination.total, 0);
  for (const suffix of ['&protocol=udp', '&protocol=TCP&protocol=UDP', '&observationKind=unknown', '&limit=101', '&page=0', '&from=bad'])
    assert.equal((await request(query + suffix, { bearer: userA.bearer })).status, 400);
  assert.equal((await request('/api/events?category=FILE&protocol=TCP', { bearer: userA.bearer })).status, 400);
  assert.equal((await request('/api/events?category=NETWORK&endpointId=' + ownerless.id, { bearer: userA.bearer })).body.data.pagination.total, 0);
  for (const category of ['PROCESS', 'FILE']) {
    const response = await request(`/api/events?category=${category}&endpointId=${agent.endpointId}`, { bearer: userA.bearer });
    assert.equal(response.body.data.pagination.total, 1);
    assert.equal(response.body.data.events[0].category, category);
  }
  assert.equal((await request(query, { bearer: userB.bearer })).body.data.pagination.total, 0);
  assert.equal((await request(query, { bearer: agent.agentToken })).status, 401);
  assert.equal((await manage(userA, agent.endpointId, 'revoke')).status, 200);
  assert.equal((await post(event)).status, 401);
});

test('Security events support all versions, immutable replay and owner-scoped four-family delivery', async () => {
  const fixtures = require('./fixtures/telemetry-v1.json');
  const agent = await newAgent();
  const other = await newAgent();
  const event = { ...fixtures.security, eventId: randomUUID() };
  const send = (json, bearer = agent.agentToken, suffix = '') =>
    request('/api/agent/events' + suffix, { method: 'POST', bearer, json });
  const endpoint = await readEndpoint(agent.endpointId);
  const expired = agentTokens.signAgentToken({ ...endpoint, endpointId: endpoint.id,
    sessionId: agent.credentialSessionId, expiresIn: -1 });
  assert.equal((await send(event, expired)).status, 401);
  assert.equal((await send(event, userA.bearer)).status, 401);
  assert.equal((await send(event, (await issue(userA)).token)).status, 401);
  assert.equal((await send({ ...event, endpointId: other.endpointId })).status, 400);
  const race = await Promise.all(Array.from({ length: 4 }, () => send(event)));
  assert.deepEqual(race.map(({ status }) => status).sort(), [200, 200, 200, 201]);
  const saved = await prisma.event.findFirstOrThrow({ where: { endpointId: agent.endpointId, producerEventId: event.eventId } });
  assert.deepEqual(saved.payload, event.payload);
  assert.equal(saved.category, 'WINDOWS_SECURITY');
  assert.ok(saved.createdAt > saved.occurredAt);
  assert.equal((await send({ ...event, payload: { ...event.payload, processId: 43 } })).status, 409);
  assert.deepEqual(await prisma.event.findUniqueOrThrow({ where: { id: saved.id } }), saved);
  assert.equal((await send(event, other.agentToken)).status, 201);
  for (const payload of [
    { eventId: 4624 }, { eventVersion: 3 }, { processId: 0 }, { processId: '42' }, { recordId: 123 },
    { processName: undefined }, { processName: 'x'.repeat(256) }, { observedAt: '2025-01-02T03:04:05+01:00' },
    { parentProcessId: -1 }, { rawXml: '<Event/>' }, { commandLine: 'synthetic' }, { accountName: 'synthetic' },
  ]) assert.equal((await send({ ...event, payload: { ...event.payload, ...payload } })).status, 400);
  for (const override of [{ schemaVersion: 2 }, { source: 'windows.wmi' }, { category: 'PROCESS' }, { occurredAt: 'bad' }])
    assert.equal((await send({ ...event, ...override })).status, 400);
  const versions = [0, 1].map((eventVersion) => ({ ...event, eventId: randomUUID(),
    payload: { ...event.payload, eventVersion, parentProcessName: null, recordId: '18446744073709551615' } }));
  const mixed = [...Object.entries(fixtures).filter(([key]) => key !== 'security')
    .map(([, value]) => ({ ...value, eventId: randomUUID() })), ...versions, event,
    { ...event, eventId: randomUUID(), payload: { ...event.payload, eventId: 4625 } }];
  const batch = await send({ events: mixed }, agent.agentToken, '/batch');
  assert.equal(batch.status, 200);
  assert.deepEqual(batch.body.data.results.map(({ status }) => status),
    ['accepted', 'accepted', 'accepted', 'accepted', 'accepted', 'duplicate', 'rejected']);
  assert.deepEqual(batch.body.data.results.map(({ eventId }) => eventId), mixed.map(({ eventId }) => eventId));
  const rows = await prisma.event.findMany({ where: { endpointId: agent.endpointId } });
  assert.deepEqual(new Set(rows.map(({ category }) => category)), new Set(['PROCESS', 'FILE', 'NETWORK', 'WINDOWS_SECURITY']));
  for (const version of versions) assert.deepEqual(rows.find(({ producerEventId }) => producerEventId === version.eventId).payload, version.payload);
  const query = `/api/events?category=WINDOWS_SECURITY&eventType=SECURITY_EVENT_OBSERVED&endpointId=${agent.endpointId}`;
  const owned = await request(query, { bearer: userA.bearer });
  assert.equal(owned.body.data.pagination.total, 3);
  assert.deepEqual(owned.body.data.events.find(({ id }) => id === saved.id).payload, event.payload);
  const filtered = (queryString, bearer = userA.bearer) => request(queryString, { bearer });
  const versionQuery = query + '&eventVersion=0&from=2025-01-02T03:04:05.123Z&to=2025-01-02T03:04:06Z';
  const selected = (await filtered(versionQuery)).body.data;
  assert.equal(selected.pagination.total, 1);
  assert.equal(selected.events[0].payload.recordId, '18446744073709551615');
  assert.equal((await filtered(versionQuery, userB.bearer)).body.data.pagination.total, 0);
  assert.equal((await filtered(query + '&eventVersion=0&to=2025-01-02T03:04:05.123Z')).body.data.pagination.total, 0);
  const page1 = (await filtered(query + '&limit=1&page=1')).body.data;
  const page2 = (await filtered(query + '&limit=1&page=2')).body.data;
  assert.equal(page1.pagination.totalPages, 3);
  assert.equal(page2.pagination.total, 3);
  assert.notEqual(page1.events[0].id, page2.events[0].id);
  assert.equal((await filtered(query + '&limit=1&page=1')).body.data.events[0].id, page1.events[0].id);
  for (const args of ['&eventVersion=3', '&eventVersion=00', '&eventVersion=0&eventVersion=1', '&limit=101', '&page=0', '&from=bad'])
    assert.equal((await filtered(query + args)).status, 400);
  assert.equal((await filtered('/api/events?category=PROCESS&eventVersion=0')).status, 400);
  assert.equal((await request(query, { bearer: userB.bearer })).body.data.pagination.total, 0);
  const ownerless = await prisma.endpoint.create({ data: asEndpoint(inventory()) });
  await prisma.event.create({ data: { endpointId: ownerless.id, schemaVersion: 1, producerEventId: event.eventId,
    category: event.category, eventType: event.eventType, source: event.source, occurredAt: saved.occurredAt, payload: event.payload } });
  assert.equal((await request(query.replace(agent.endpointId, ownerless.id), { bearer: userA.bearer })).body.data.pagination.total, 0);
  assert.equal((await manage(userA, agent.endpointId, 'revoke')).status, 200);
  assert.equal((await send(event)).status, 401);
});

test('cross-family persistence and REST projections preserve identity and canonical content', async () => {
  const agent = await newAgent();
  const foreign = (await enroll((await issue(userB)).token, inventory())).body.data;
  const fixtures = require('./fixtures/telemetry-v1.json');
  const send = (json, bearer = agent.agentToken, suffix = '') =>
    request('/api/agent/events' + suffix, { method: 'POST', bearer, json });
  const originals = Object.values(fixtures).map((fixture) => ({ ...fixture, eventId: randomUUID() }));
  originals.find(({ category }) => category === 'WINDOWS_SECURITY').payload = {
    ...fixtures.security.payload, observedAt: '2025-01-02T03:04:06.100Z',
  };
  for (const original of originals) {
    const first = await send(original);
    assert.equal(first.status, 201);
    const replay = { ...original, eventId: original.eventId.toUpperCase(),
      payload: Object.fromEntries(Object.entries(original.payload).reverse()) };
    if (original.category === 'WINDOWS_SECURITY') replay.payload.observedAt = '2025-01-02T03:04:06.1Z';
    const results = await Promise.all(Array.from({ length: 4 }, () => send(replay)));
    assert.deepEqual(results.map(({ status }) => status), [200, 200, 200, 200]);
    assert.equal((await send({ ...original, occurredAt: '2025-01-02T03:04:05.124Z' })).status, 409);
    assert.equal((await send(original, foreign.agentToken)).status, 201);
    const stored = await prisma.event.findMany({ where: { producerEventId: original.eventId, endpointId: agent.endpointId } });
    assert.equal(stored.length, 1);
    assert.deepEqual(stored[0].payload, original.payload);
    const query = `/api/events?category=${original.category}&endpointId=${agent.endpointId}&limit=1`;
    const owned = (await request(query, { bearer: userA.bearer })).body.data;
    assert.equal(owned.pagination.total, 1);
    assert.deepEqual(owned.events[0].payload ?? owned.events[0].process, original.category === 'PROCESS' ? {
      id: original.payload.processId, name: original.payload.processName, parentId: original.payload.parentProcessId,
      parentName: original.payload.parentProcessName, executablePath: original.payload.executablePath,
      commandLine: original.payload.commandLine, username: original.payload.username,
    } : original.payload);
    assert.equal(owned.events[0].producerEventId, original.eventId);
    assert.equal(owned.events[0].id, stored[0].id);
    assert.equal((await request(query, { bearer: userB.bearer })).body.data.pagination.total, 0);
    assert.equal((await request(query, { bearer: agent.agentToken })).status, 401);
    const endpointPath = `/api/endpoints/${agent.endpointId}/events`;
    const endpointRead = (await request(endpointPath, { bearer: userA.bearer })).body.data.events;
    assert.deepEqual(endpointRead.find(({ id }) => id === stored[0].id).payload, original.payload);
    assert.equal((await request(endpointPath, { bearer: userB.bearer })).status, 404);
  }
  const crossFamily = { ...originals[1], eventId: originals[0].eventId };
  const conflict = await send({ events: [crossFamily] }, agent.agentToken, '/batch');
  assert.equal(conflict.body.data.results[0].reason, 'IDENTITY_CONFLICT');
  const batch = await send({ events: [...originals, crossFamily] }, agent.agentToken, '/batch');
  assert.equal(batch.status, 200);
  assert.deepEqual(batch.body.data.results.map(({ status, reason }) => reason ?? status),
    ['duplicate', 'duplicate', 'duplicate', 'duplicate', 'REPEATED_BATCH_ID']);
});

test('batch ingestion acknowledges committed items, rejects conflicts and preserves endpoint isolation', async () => {
  const sample = { ...require('./fixtures/telemetry-v1.json').process, eventId: randomUUID() };
  const agent = await newAgent();
  const second = (await enroll((await issue(userB)).token, inventory())).body.data;
  const post = (json, bearer = agent.agentToken, raw) =>
    request('/api/agent/events/batch', { method: 'POST', bearer, json, raw });
  for (const body of [{ events: [] }, { events: Array(101).fill(sample) }, { events: [sample], ownerId: userA.id }])
    assert.equal((await post(body)).status, 400);
  assert.equal((await post(undefined, agent.agentToken, JSON.stringify({ events: ['x'.repeat(786432)] }))).status, 413);
  for (const bearer of [userA.bearer, (await issue(userA)).token, 'invalid-agent-credential'])
    assert.equal((await post({ events: [sample] }, bearer)).status, 401);
  const endpoint = await readEndpoint(agent.endpointId);
  const expired = agentTokens.signAgentToken({
    ...endpoint, endpointId: endpoint.id, sessionId: agent.credentialSessionId, expiresIn: -1,
  });
  assert.equal((await post({ events: [sample] }, expired)).status, 401);
  const ownerless = await prisma.endpoint.create({ data: asEndpoint(inventory()) });
  const ownerlessToken = agentTokens.signAgentToken({ ...ownerless, endpointId: ownerless.id, sessionId: randomUUID() });
  assert.equal((await post({ events: [sample] }, ownerlessToken)).status, 401);

  const mixed = await post({ events: [
    sample, { ...sample, eventId: randomUUID(), schemaVersion: 99 },
    { ...sample, eventId: randomUUID(), category: 'NETWORK' }, sample,
    { ...sample, eventId: randomUUID(), payload: { ...sample.payload, ownerId: userB.id } },
  ] });
  assert.equal(mixed.status, 200);
  assert.deepEqual(mixed.body.data.results.map(({ status, reason }) => reason ?? status),
    ['accepted', 'INVALID_EVENT', 'INVALID_EVENT', 'REPEATED_BATCH_ID', 'INVALID_EVENT']);
  const saved = await prisma.event.findUniqueOrThrow({
    where: { endpointId_producerEventId: { endpointId: agent.endpointId, producerEventId: sample.eventId } },
  });
  assert.deepEqual(saved.payload, sample.payload);

  const replay = await Promise.all(Array.from({ length: 5 }, () => post({ events: [sample] })));
  assert.ok(replay.every(({ body }) => body.data.results[0].status === 'duplicate'));
  const conflict = await post({ events: [{ ...sample, payload: { ...sample.payload, processId: 99 } }] });
  assert.equal(conflict.body.data.results[0].reason, 'IDENTITY_CONFLICT');
  assert.deepEqual(await prisma.event.findUniqueOrThrow({ where: { id: saved.id } }), saved);
  assert.equal(await prisma.event.count({ where: { endpointId: agent.endpointId } }), 1);
  assert.equal((await post({ events: [sample] }, second.agentToken)).body.data.results[0].status, 'accepted');
  assert.equal(await prisma.event.count({ where: { producerEventId: sample.eventId } }), 2);
  assert.deepEqual((await request(`/api/events?endpointId=${agent.endpointId}`, { bearer: userB.bearer })).body.data.events, []);
  const beforeFailure = { ...sample, eventId: randomUUID() };
  const triggerFailure = { ...sample, eventId: randomUUID(), payload: { ...sample.payload, processName: 'fixture-batch-rollback' } };
  await prisma.$executeRaw`
    CREATE FUNCTION fixture_reject_batch_event() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.payload->>'processName' = 'fixture-batch-rollback' THEN
        RAISE EXCEPTION 'synthetic batch persistence failure';
      END IF;
      RETURN NEW;
    END $$
  `;
  try {
    await prisma.$executeRaw`
      CREATE TRIGGER fixture_reject_batch_event BEFORE INSERT ON "Event"
      FOR EACH ROW EXECUTE FUNCTION fixture_reject_batch_event()
    `;
    const failed = await post({ events: [beforeFailure, triggerFailure] });
    assert.equal(failed.status, 500);
    assert.equal(failed.body.data, undefined);
    assert.equal(await prisma.event.count({
      where: { producerEventId: { in: [beforeFailure.eventId, triggerFailure.eventId] } },
    }), 0);
  } finally {
    await prisma.$executeRaw`DROP TRIGGER IF EXISTS fixture_reject_batch_event ON "Event"`;
    await prisma.$executeRaw`DROP FUNCTION fixture_reject_batch_event()`;
  }
  assert.equal((await manage(userA, agent.endpointId, 'revoke')).status, 200);
  assert.equal((await post({ events: [sample] })).status, 401);
});

test('normalized ingestion is immutable and idempotent per authenticated endpoint', async () => {
  const sample = require('./fixtures/telemetry-v1.json').process;
  const agent = await newAgent();
  const second = (await enroll((await issue(userB)).token, inventory())).body.data;
  const send = (credential, json) => request('/api/agent/events', {
    method: 'POST', bearer: credential.agentToken, json,
  });
  const first = await send(agent, sample);
  assert.equal(first.status, 201);
  assert.equal(first.body.data.duplicate, false);
  const original = first.body.data.event;
  assert.equal(original.endpointId, agent.endpointId);
  assert.equal(original.producerEventId, sample.eventId);
  assert.equal(original.occurredAt, sample.occurredAt);
  assert.ok(Date.now() - Date.parse(original.ingestedAt) < 30_000);
  const reversed = { ...sample, payload: Object.fromEntries(Object.entries(sample.payload).reverse()) };
  const replay = await send(agent, reversed);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body.data, { event: original, duplicate: true });
  const conflict = await send(agent, { ...sample, payload: { ...sample.payload, processId: 99 } });
  assert.equal(conflict.status, 409);
  assert.equal((await send(agent, { ...sample, eventId: randomUUID(), category: 'NETWORK' })).status, 400);
  assert.deepEqual((await prisma.event.findUniqueOrThrow({ where: { id: original.id } })).payload, sample.payload);
  assert.equal(await prisma.event.count({ where: { endpointId: agent.endpointId, producerEventId: sample.eventId } }), 1);

  const concurrent = { ...sample, eventId: randomUUID() };
  const responses = await Promise.all(Array.from({ length: 6 }, () => send(agent, concurrent)));
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 200, 200, 200, 200, 201]);
  assert.equal(new Set(responses.map(({ body }) => body.data.event.id)).size, 1);
  assert.equal(await prisma.event.count({ where: { endpointId: agent.endpointId, producerEventId: concurrent.eventId } }), 1);

  const independent = await send(second, { ...sample, payload: { ...sample.payload, processId: 100 } });
  assert.equal(independent.status, 201);
  assert.notEqual(independent.body.data.event.id, original.id);
  assert.equal(await prisma.event.count({ where: { producerEventId: sample.eventId } }), 2);
  const own = await request(`/api/events?endpointId=${agent.endpointId}`, { bearer: userA.bearer });
  const listed = own.body.data.events.find(({ id }) => id === original.id);
  assert.equal(listed.process.id, 42);
  assert.equal(listed.ingestedAt, original.ingestedAt);
  assert.equal(listed.source, sample.source);
  assert.deepEqual((await request(`/api/events?endpointId=${agent.endpointId}`, { bearer: userB.bearer })).body.data.events, []);
  assert.equal((await request(`/api/endpoints/${agent.endpointId}/events`, { bearer: userB.bearer })).status, 404);
  assert.equal((await manage(userA, agent.endpointId, 'revoke')).status, 200);
  assert.equal((await send(agent, sample)).status, 401);
});

test('a committed batch can be replayed after a real backend process restart', async () => {
  const { spawn } = require('node:child_process');
  const path = require('node:path');
  const agent = await newAgent();
  const event = { ...require('./fixtures/telemetry-v1.json').process, eventId: randomUUID() };
  const script = `
    const server = require('node:http').createServer(require('./src/app'));
    server.listen(0, '127.0.0.1', () => process.send(server.address().port));
    process.on('message', () => {
      server.close(() => process.exit(0));
      server.closeAllConnections();
    });
  `;
  const submit = async (expected) => {
    const child = spawn(process.execPath, ['-e', script], {
      cwd: path.join(__dirname, '..'), stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const closed = once(child, 'exit');
    try {
      const [port] = await Promise.race([
        once(child, 'message', { signal: AbortSignal.timeout(10000) }),
        closed.then(() => { throw new Error('Fixture backend exited before listening'); }),
      ]);
      const response = await fetch(`http://127.0.0.1:${port}/api/agent/events/batch`, {
        method: 'POST',
        signal: AbortSignal.timeout(10000),
        headers: { authorization: `Bearer ${agent.agentToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ events: [event] }),
      });
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).data.results, [{ index: 0, eventId: event.eventId, status: expected }]);
    } finally {
      if (child.connected) child.send('stop');
      assert.equal((await closed)[0], 0);
    }
  };
  await submit('accepted');
  await submit('duplicate');
  assert.equal(await prisma.event.count({ where: { endpointId: agent.endpointId, producerEventId: event.eventId } }), 1);
});

test('heartbeat authenticates only current R5 agent sessions and validates the strict contract', async () => {
  const agent = await newAgent();
  const { agentToken, endpointId } = agent;
  const initial = await readEndpoint(endpointId);
  assert.equal(initial.connectivity, 'UNKNOWN');
  assert.equal(initial.heartbeatReceivedAt, null);
  const expired = agentTokens.signAgentToken({
    ...initial, endpointId, sessionId: agent.credentialSessionId, expiresIn: -1,
  });
  for (const token of [expired, userA.bearer, (await issue(userA)).token]) {
    assert.equal((await postHeartbeat(token, {})).status, 401);
    assert.equal((await openStream(token)).status, 401);
  }
  for (const json of [
    { cpuUsage: -1 }, { memoryUsage: 101 }, { cpuUsage: '50' },
    { timestamp: '2026-12-10T00:00:00' }, { timestamp: 100 }, { timestamp: null },
    { endpointId }, { agentId: agent.agentId }, { ownerId: userB.id },
    { connectivity: 'OFFLINE' }, { containment: 'ISOLATED' },
    { streamId: randomUUID() }, { streamId: randomUUID(), sequence: 2147483648 },
  ]) assert.equal((await postHeartbeat(agentToken, json)).status, 400);
  assert.equal((await postHeartbeat(agentToken, undefined, '{"cpuUsage":1e3000}')).status, 400);
  assert.deepEqual(await readEndpoint(endpointId), initial);
  assert.equal((await postHeartbeat(agentToken, {})).status, 200);
  assert.equal((await manage(userA, endpointId, 'revoke')).status, 200);
  const revoked = await readEndpoint(endpointId);
  assert.equal((await postHeartbeat(agentToken, {})).status, 401);
  assert.equal((await openStream(agentToken)).status, 401);
  assert.deepEqual(await readEndpoint(endpointId), revoked);
});

test('server liveness ignores agent clocks and preserves ownership and recorded containment', async () => {
  const { endpointId, agentToken } = await newAgent();
  await prisma.endpoint.update({ where: { id: endpointId }, data: { connectivity: 'OFFLINE', containment: 'ISOLATED' } });
  const [{ before }] = await prisma.$queryRaw`SELECT clock_timestamp() AS before`;
  const future = await postHeartbeat(agentToken, { timestamp: '2099-01-01T00:00:00Z' });
  const stale = await postHeartbeat(agentToken, { timestamp: '2000-01-01T00:00:00-05:00' });
  const [{ after }] = await prisma.$queryRaw`SELECT clock_timestamp() AS after`;
  assert.equal(future.status, 200);
  assert.equal(stale.status, 200);
  const first = Date.parse(future.body.data.endpoint.lastSeenAt);
  const last = Date.parse(stale.body.data.endpoint.lastSeenAt);
  assert.ok(first >= +before - 1 && last >= first && last <= +after + 1);
  assert.equal(stale.body.data.endpoint.connectivity, 'ONLINE');
  assert.equal(stale.body.data.endpoint.containment, 'ISOLATED');
  const current = await readEndpoint(endpointId);
  assert.equal(current.ownerId, userA.id);
  assert.equal(current.lastSeenAt, null);
  assert.equal(+current.heartbeatReceivedAt, last);
});

test('metric streams order concurrent updates, survive renewal and reset after agent restart', async () => {
  const agent = await newAgent();
  const { endpointId, agentToken } = agent;
  const opened = await openStream(agentToken);
  assert.equal(opened.status, 201);
  const { streamId } = opened.body.data;
  const send = (sequence, cpuUsage) => postHeartbeat(agentToken, { streamId, sequence, cpuUsage, memoryUsage: 30 });
  const responses = await Promise.all([send(3, 33), send(2, 22), send(1, 11)]);
  assert.ok(responses.every(({ status }) => status === 200));
  await send(3, 99);
  await postHeartbeat(agentToken, { cpuUsage: 88, memoryUsage: 88 });
  assert.equal((await readEndpoint(endpointId)).cpuUsage, 33);
  const renewed = await renew(agent);
  assert.equal(renewed.status, 200);
  const rotated = renewed.body.data.agentToken;
  assert.equal((await postHeartbeat(rotated, { streamId, sequence: 2147483647, cpuUsage: 0 })).status, 200);
  const sample = await readEndpoint(endpointId);
  assert.equal(sample.cpuUsage, 0);
  assert.equal(sample.memoryUsage, null);
  const restarted = (await openStream(rotated)).body.data.streamId;
  assert.notEqual(restarted, streamId);
  assert.equal((await postHeartbeat(rotated, { streamId, sequence: 2147483647, cpuUsage: 88 })).body.data.streamCurrent, false);
  assert.equal((await postHeartbeat(rotated, { streamId: restarted, sequence: 1, memoryUsage: 44 })).body.data.streamCurrent, true);
  const current = await readEndpoint(endpointId);
  assert.deepEqual([current.heartbeatSequence, current.cpuUsage, current.memoryUsage], [1, null, 44]);
});

test('PostgreSQL offline scans skip in-flight rows, are idempotent and preserve containment', async () => {
  const { markInactiveEndpointsOffline } = require('../src/services/endpointStatus.service');
  const { endpointId, agentToken } = await newAgent();
  const stale = { heartbeatReceivedAt: new Date(Date.now() - 60_000), connectivity: 'ONLINE', containment: 'ISOLATED' };
  const ownerless = await prisma.endpoint.create({ data: { ...asEndpoint(inventory()), ...stale } });
  await prisma.endpoint.update({ where: { id: endpointId }, data: stale });
  let delivery;
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Endpoint" WHERE "id" = ${endpointId}::uuid FOR UPDATE`;
    delivery = postHeartbeat(agentToken, {});
    const skipped = await markInactiveEndpointsOffline(30);
    assert.ok(skipped.every(({ id }) => id !== endpointId));
  });
  assert.equal((await delivery).status, 200);
  assert.ok((await markInactiveEndpointsOffline(30)).every(({ id }) => id !== endpointId));
  await prisma.endpoint.update({ where: { id: endpointId }, data: stale });
  const scans = await Promise.all(Array.from({ length: 4 }, () => markInactiveEndpointsOffline(30)));
  assert.equal(scans.flat().filter(({ id }) => id === endpointId).length, 1);
  assert.equal((await readEndpoint(ownerless.id)).connectivity, 'ONLINE');
  const offline = await readEndpoint(endpointId);
  assert.equal(offline.connectivity, 'OFFLINE');
  assert.equal(offline.containment, 'ISOLATED');
  assert.equal((await postHeartbeat(agentToken, {})).body.data.endpoint.connectivity, 'ONLINE');
});

test('renewals are digested, rotate atomically, and concurrent replay revokes the family', async () => {
  const enrollment = await issue(userA);
  const { body: { data: initial } } = await enroll(enrollment.token, inventory());
  const key = digestEnrollmentToken(`renewal:${initial.renewableCredential}`);
  const stored = await prisma.agentRenewal.findUniqueOrThrow({ where: { digest: key } });
  assert.equal(stored.sessionId, initial.credentialSessionId);
  assert.ok(!JSON.stringify(stored).includes(initial.renewableCredential));
  assert.ok(Date.parse(initial.accessExpiresAt) - Date.now() <= 900000);
  assert.equal((await sendHeartbeat(initial.renewableCredential)).status, 401);
  assert.equal((await renew({ ...initial, renewableCredential: enrollment.token })).status, 401);
  assert.equal((await renew({ ...initial, endpointId: randomUUID() })).status, 401);
  assert.equal((await renew({ ...initial, agentId: randomUUID() })).status, 401);
  const expired = await prisma.endpoint.create({ data: asEndpoint(inventory(), userA.id) });
  const expiredCredentials = await issueAgentFixture(prisma, expired);
  await prisma.agentSession.update({
    where: { id: expiredCredentials.credentialSessionId }, data: { expiresAt: new Date(0) },
  });
  assert.equal((await renew(expiredCredentials)).status, 401);

  const pair = await Promise.all([renew(initial), renew(initial)]);
  assert.deepEqual(pair.map(({ status }) => status).sort(), [200, 401]);
  const accepted = pair.find(({ status }) => status === 200);
  assert.equal(accepted.cache, 'no-store');
  assert.notEqual(accepted.body.data.renewableCredential, initial.renewableCredential);
  assert.notEqual(accepted.body.data.agentToken, initial.agentToken);
  assert.equal(accepted.body.data.credentialSessionId, initial.credentialSessionId);
  assert.equal((await sendHeartbeat(accepted.body.data.agentToken)).status, 401);
  assert.equal((await renew(accepted.body.data)).status, 401);
  for (const value of [...Object.values(accepted.body.data), initial.renewableCredential]) {
    if (typeof value === 'string' && value.length > 42) assert.ok(!logs.join('\n').includes(value));
  }
});

test('signing rollback preserves renewal and revocation wins against refresh', async (context) => {
  const endpoint = await prisma.endpoint.create({ data: asEndpoint(inventory(), userA.id) });
  const initial = await issueAgentFixture(prisma, endpoint);
  const mock = context.mock.method(agentTokens, 'signAgentToken', () => { throw new Error('Synthetic signing failure'); });
  assert.equal((await renew(initial)).status, 500);
  mock.mock.restore();
  const successful = await renew(initial);
  assert.equal(successful.status, 200);
  assert.equal((await sendHeartbeat(successful.body.data.agentToken)).status, 200);
  const missing = await manage(userB, randomUUID(), 'revoke');
  assert.deepEqual(await manage(userB, endpoint.id, 'revoke'), missing);
  const [rotated, revoked] = await Promise.all([renew(successful.body.data), manage(userA, endpoint.id, 'revoke')]);
  assert.equal(revoked.status, 200);
  assert.ok([200, 401].includes(rotated.status));
  assert.equal((await sendHeartbeat(initial.agentToken)).status, 401);
  assert.equal((await renew(successful.body.data)).status, 401);
  if (rotated.status === 200) assert.equal((await renew(rotated.body.data)).status, 401);
});

test('owner-authorized recovery preserves identity and history and consumes the secret once', async () => {
  const endpoint = await prisma.endpoint.create({ data: asEndpoint(inventory(), userA.id) });
  const initial = await issueAgentFixture(prisma, endpoint);
  const historical = await prisma.event.create({ data: { endpointId: endpoint.id, eventType: 'PROCESS_STARTED', payload: {} } });
  const alert = await prisma.alert.create({
    data: { endpointId: endpoint.id, sourceEventId: historical.id, type: 'fixture', title: 'history', severity: 'LOW' },
  });
  const foreign = await manage(userB, endpoint.id, 'recovery');
  assert.deepEqual(foreign, await manage(userB, randomUUID(), 'recovery'));
  assert.equal(foreign.status, 404);
  const legacy = await prisma.endpoint.create({ data: asEndpoint(inventory()) });
  assert.equal((await manage(userA, legacy.id, 'recovery')).status, 404);
  const authorize = async () => {
    const response = await manage(userA, endpoint.id, 'recovery');
    assert.equal(response.status, 200);
    assert.equal(response.cache, 'no-store');
    knownSecrets.push(response.body.data.recoveryCredential);
    return response.body.data.recoveryCredential;
  };
  const recover = (recoveryCredential, deviceUuid = endpoint.deviceUuid) =>
    exchange('recover', { recoveryCredential, endpointId: endpoint.id, deviceUuid });
  const cancelled = await authorize();
  assert.equal((await manage(userA, endpoint.id, 'recovery/revoke')).status, 200);
  assert.equal((await recover(cancelled)).status, 401);
  const expired = await authorize();
  await prisma.agentRecovery.updateMany({ where: { endpointId: endpoint.id, revokedAt: null }, data: { expiresAt: new Date(0) } });
  assert.equal((await recover(expired)).status, 401);
  const secret = await authorize();
  assert.equal((await recover(secret, randomUUID())).status, 401);
  const generic = await issue(userA);
  assert.equal((await recover(generic.token)).status, 401);
  assert.equal((await sendHeartbeat(initial.agentToken)).status, 200);
  const results = await Promise.all([recover(secret), recover(secret)]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 401]);
  const replacement = results.find(({ status }) => status === 200).body.data;
  assert.equal(replacement.endpointId, endpoint.id);
  assert.equal(replacement.agentId, endpoint.agentId);
  assert.notEqual(replacement.credentialSessionId, initial.credentialSessionId);
  assert.equal((await sendHeartbeat(initial.agentToken)).status, 401);
  assert.equal((await renew(initial)).status, 401);
  assert.equal((await sendHeartbeat(replacement.agentToken)).status, 200);
  assert.deepEqual(await prisma.event.findUnique({ where: { id: historical.id } }), historical);
  assert.deepEqual(await prisma.alert.findUnique({ where: { id: alert.id } }), alert);
  assert.equal((await prisma.endpoint.findUnique({ where: { id: endpoint.id } })).ownerId, userA.id);
  assert.ok(!logs.join('\n').includes(secret));
});
