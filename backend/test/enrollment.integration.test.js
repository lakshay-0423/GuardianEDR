const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const http = require('node:http');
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
  if (response.status === 201) knownSecrets.push(response.body.data.agentToken);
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
  assert.match(prismaMigrate('status', freshUrl), /6 migrations found/);
  prismaMigrate('deploy', upgradeUrl, previousMigrationSchema());

  upgrade = new PrismaClient({ datasourceUrl: upgradeUrl });
  const owner = await upgrade.user.create({ data: { email: 'legacy@example.test', passwordHash: 'fixture' } });
  const endpoint = await upgrade.endpoint.create({ data: asEndpoint(inventory()) });
  const ownedEndpoint = await upgrade.endpoint.create({ data: asEndpoint(inventory(), owner.id) });
  const savedEvent = await upgrade.event.create({
    data: { endpointId: endpoint.id, eventType: 'PROCESS_STARTED', payload: { processId: 1 } },
  });
  const alert = await upgrade.alert.create({
    data: { endpointId: endpoint.id, sourceEventId: savedEvent.id, type: 'fixture', title: 'Fixture', severity: 'LOW' },
  });
  const refresh = await upgrade.refreshToken.create({
    data: { userId: owner.id, tokenHash: 'fixture', expiresAt: new Date(Date.now() + 60000) },
  });
  legacy = { owner, endpoint, ownedEndpoint, savedEvent, alert, refresh };
  prismaMigrate('deploy', upgradeUrl);
  assert.match(prismaMigrate('status', upgradeUrl), /6 migrations found/);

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
  server = http.createServer(require('../src/app'));
  sockets = require('../src/websocket').initializeWebSocketServer(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
  [userA, userB] = await Promise.all([signup(), signup()]);
});

after(async () => {
  sockets?.close();
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  await Promise.all([prisma?.$disconnect(), upgrade?.$disconnect()]);
});

test('populated upgrade preserves both endpoint identities and related historical records', async () => {
  for (const [model, original] of [
    [upgrade.user, legacy.owner], [upgrade.endpoint, legacy.endpoint], [upgrade.endpoint, legacy.ownedEndpoint],
    [upgrade.event, legacy.savedEvent], [upgrade.alert, legacy.alert], [upgrade.refreshToken, legacy.refresh],
  ]) {
    assert.deepEqual(await model.findUniqueOrThrow({ where: { id: original.id } }), original);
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
  const identity = { type: 'agent', agentId, deviceUuid: endpoint.deviceUuid };
  const options = { subject: endpoint.id, audience: 'guardian-edr-agent', issuer: 'guardian-edr' };
  const key = process.env.AGENT_JWT_SECRET;
  for (const invalid of [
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
  const signed = agentTokens.signAgentToken({ ...endpoint, endpointId: endpoint.id });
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
    totalEndpoints: 0, onlineEndpoints: 0, offlineEndpoints: 0, totalAlerts: 0,
  });
  assert.deepEqual(await prisma.endpoint.findUnique({ where: { id: endpoint.id } }), endpoint);
  assert.equal(await prisma.event.count({ where: { endpointId: endpoint.id } }), 1);
  assert.equal(await prisma.alert.count({ where: { endpointId: endpoint.id } }), 1);
});

test('dashboard sockets reject the bootstrap secret and emit no endpoint or alert broadcasts', { timeout: 10000 }, async () => {
  const token = await issue(userB);
  const wsUrl = base.replace('http:', 'ws:') + '/ws?token=';
  const rejected = new WebSocket(wsUrl + token.token);
  await assert.rejects(once(rejected, 'open'), /401/);
  const clients = [userA, userB].map(({ bearer }) => new WebSocket(wsUrl + bearer));
  const messages = [];
  for (const client of clients) client.on('message', (message) => messages.push(String(message)));
  try {
    await Promise.all(clients.map((client) => once(client, 'open')));
    const input = inventory();
    const response = await enroll(token.token, input);
    assert.equal(response.status, 201);
    const endpoint = await prisma.endpoint.findUniqueOrThrow({ where: { deviceUuid: input.deviceUuid } });
    const signed = response.body.data.agentToken;
    assert.equal((await request('/api/agent/heartbeat', { method: 'POST', bearer: signed, json: heartbeat() })).status, 200);
    await prisma.alert.create({ data: { endpointId: endpoint.id, type: 'fixture', title: 'Fixture', severity: 'LOW' } });
    await prisma.endpoint.update({ where: { id: endpoint.id }, data: { lastSeenAt: new Date(0) } });
    const timeout = Date.now() + 5000;
    while ((await prisma.endpoint.findUnique({ where: { id: endpoint.id } })).status !== 'OFFLINE') {
      assert.ok(Date.now() < timeout, 'offline monitor did not transition the fixture');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await Promise.all(clients.map((client) => {
      const pong = once(client, 'pong');
      client.ping('fixture');
      return pong;
    }));
    assert.deepEqual(messages, []);
  } finally {
    for (const client of clients) client.terminate();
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
