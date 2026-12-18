const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { closeHttp, historicalAlertFields, historicalEventFields, insertHistoricalEndpoint, issueAgentFixture, loopbackServer } = require('./httpFixture');
const { after, afterEach, before, test: runTest } = require('node:test');
const { PrismaClient } = require('@prisma/client');
const jwt = require('jsonwebtoken');
const { Transport } = require('winston');
const { WebSocket } = require('ws');
const { setTimeout: delay } = require('node:timers/promises');
const { openFixtures, previousMigrationSchema, prismaMigrate } = require('./disposableDatabase');

const origin = 'http://localhost:5173';
const socketClients = new Set();
const logs = [];
const secrets = [];
const test = (name, run) => runTest(name, { timeout: 60000 }, run);
let database, server, sockets, base, websocket, fixtures, a, a2, b, c, owned, foreign, legacy, agentJwt, enrollment;

const request = async (path, { body, token, method = 'POST', headers } = {}) => {
  const response = await fetch(base + path, {
    method,
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, headers: response.headers, data: (await response.json()).data };
};
const tokens = (user) => user.tokens;
const ticketRequest = (token, body) => request('/api/websocket/ticket', { token, body });
const issue = async (user) => {
  const result = await ticketRequest(tokens(user).accessToken);
  assert.equal(result.status, 201);
  secrets.push(result.data.ticket);
  return result.data.ticket;
};
const credentials = (letter) => ({ email: `socket-${letter}-${randomUUID()}@example.test`, password: 'Synthetic R3 socket test password' });
const signup = async (creds) => {
  const response = await request('/api/auth/register', { body: creds });
  assert.equal(response.status, 201);
  return response.data;
};
const client = (options = {}, suffix = '/ws') => {
  const socket = new WebSocket(websocket + suffix, { origin, ...options });
  socketClients.add(socket);
  socket.on('close', () => socketClients.delete(socket));
  socket.on('error', () => {});
  socket.inbox = [];
  socket.on('message', (value) => socket.inbox.push(JSON.parse(value.toString())));
  return socket;
};
const waitFor = async (predicate, message = 'fixture condition did not become true') => {
  for (let i = 0; i < 150; i++) {
    if (await predicate()) return;
    await delay(20);
  }
  assert.fail(message);
};
const sendTicket = (socket, ticket) => socket.send(JSON.stringify({ type: 'authenticate', ticket }));
const authenticate = async (ticket, options) => {
  const socket = client(options);
  await once(socket, 'open');
  const ack = Promise.race([
    once(socket, 'message'),
    once(socket, 'close').then(([code]) => assert.fail(`Socket closed before authentication (${code})`)),
  ]);
  sendTicket(socket, ticket);
  assert.deepEqual(JSON.parse((await ack)[0].toString()), { type: 'authenticated' });
  return socket;
};
const rejected = async (message, status = 1008) => {
  const socket = client();
  await once(socket, 'open');
  const closed = once(socket, 'close');
  socket.send(message);
  assert.equal((await closed)[0], status);
  assert.deepEqual(socket.inbox, []);
};
const close = async (...clients) => {
  await Promise.all(clients.map(async (socket) => {
    if (socket.readyState === WebSocket.CLOSED) return;
    const closed = once(socket, 'close');
    socket.close();
    await closed;
  }));
  await waitFor(() => sockets.connectionCount() === 0);
};
const inbox = (socket) => socket.inbox.filter(({ type }) => type !== 'authenticated');
const endpoint = (ownerId, hostname) => ({
  ownerId, hostname, agentId: randomUUID(), deviceUuid: randomUUID(),
  osName: 'Synthetic Windows', username: 'fixture', architecture: 'X64', agentVersion: '1.0',
});

before(async () => {
  const [fresh, upgrade] = await openFixtures(['GUARDIAN_SOCKET_TEST_DATABASE_URL', 'GUARDIAN_SOCKET_UPGRADE_DATABASE_URL']);
  prismaMigrate('deploy', fresh);
  prismaMigrate('deploy', upgrade, previousMigrationSchema('20261209090000_dashboard_sessions'));
  const historical = new PrismaClient({ datasourceUrl: upgrade });
  try {
    const user = await historical.user.create({ data: { email: 'history@example.test', passwordHash: 'synthetic' } });
    const device = await insertHistoricalEndpoint(historical, endpoint(user.id, 'historic-device'));
    const event = await historical.event.create({
      data: { endpointId: device.id, eventType: 'PROCESS_STARTED', payload: {} }, select: historicalEventFields,
    });
    const alert = await historical.alert.create({
      data: { endpointId: device.id, type: 'fixture', title: 'Historic alert', severity: 'LOW' },
      select: historicalAlertFields,
    });
    const enrollment = await historical.enrollmentToken.create({
      data: { ownerId: user.id, tokenHash: 'fixture-enrollment-digest', expiresAt: new Date() },
    });
    const refresh = await historical.refreshToken.create({
      data: { userId: user.id, tokenHash: 'fixture-refresh-digest', expiresAt: new Date() },
      select: { id: true, userId: true, tokenHash: true, expiresAt: true, revokedAt: true, createdAt: true },
    });
    prismaMigrate('deploy', upgrade, previousMigrationSchema('20261210090000_agent_credentials'));
    assert.equal(await historical.dashboardSession.count(), 0);
    const dashboardSession = await historical.dashboardSession.create({
      data: { userId: user.id, expiresAt: new Date(Date.now() + 60_000) },
    });
    const linkedRefresh = await historical.refreshToken.create({
      data: { userId: user.id, sessionId: dashboardSession.id, tokenHash: 'fixture-r4-linked', expiresAt: dashboardSession.expiresAt },
    });
    prismaMigrate('deploy', upgrade, previousMigrationSchema('20261210100000_heartbeat_state'));
    const legacySeen = new Date('2099-01-01T00:00:00Z');
    const mappings = await Promise.all([
      ['ONLINE', legacySeen, user.id, 'UNKNOWN', 'NOT_ISOLATED'],
      ['OFFLINE', legacySeen, user.id, 'OFFLINE', 'NOT_ISOLATED'],
      ['ISOLATED', legacySeen, user.id, 'UNKNOWN', 'ISOLATED'],
      ['OFFLINE', null, user.id, 'UNKNOWN', 'NOT_ISOLATED'],
      ['ISOLATED', null, null, 'UNKNOWN', 'ISOLATED'],
    ].map(async ([status, lastSeenAt, ownerId, connectivity, containment]) => {
      const created = await insertHistoricalEndpoint(historical, {
        ...endpoint(ownerId, randomUUID()), status, lastSeenAt, cpuUsage: 42,
      });
      const select = Object.fromEntries(Object.keys(created).map((field) => [field, true]));
      return { select, expected: { ...created, connectivity, containment, heartbeatReceivedAt: null } };
    }));
    const agentSession = await historical.agentSession.create({
      data: { endpointId: device.id, ownerId: user.id, expiresAt: new Date(Date.now() + 60_000) },
    });
    prismaMigrate('deploy', upgrade);
    assert.match(prismaMigrate('status', upgrade), /up to date/i);
    assert.match(prismaMigrate('status', fresh), /up to date/i);
    for (const [model, record] of [[historical.user, user],
      [historical.event, { ...event, producerEventId: null, schemaVersion: null, category: null, source: null }],
      [historical.alert, { ...alert, detectionId: null }], [historical.enrollmentToken, enrollment], [historical.refreshToken, { ...refresh, sessionId: null }],
      [historical.dashboardSession, dashboardSession], [historical.refreshToken, linkedRefresh]]) {
      assert.deepEqual(await model.findUnique({ where: { id: record.id } }), record);
    }
    assert.deepEqual(await historical.endpoint.findUnique({
      where: { id: device.id }, select: Object.fromEntries(Object.keys(device).map((field) => [field, true])),
    }), device);
    assert.deepEqual(await historical.agentSession.findUnique({ where: { id: agentSession.id } }), agentSession);
    for (const { select, expected } of mappings) {
      assert.deepEqual(await historical.endpoint.findUnique({
        where: { id: expected.id }, select: { ...select, connectivity: true, containment: true, heartbeatReceivedAt: true },
      }), expected);
    }
  } finally { await historical.$disconnect(); }

  Object.assign(process.env, {
    DATABASE_URL: fresh, NODE_ENV: 'test', ENROLLMENT_ALLOW_LOOPBACK_HTTP: 'true',
    JWT_ACCESS_SECRET: randomUUID() + randomUUID(), JWT_REFRESH_SECRET: randomUUID() + randomUUID(),
    AGENT_JWT_SECRET: randomUUID() + randomUUID(), BCRYPT_SALT_ROUNDS: '10',
    WS_ALLOWED_ORIGINS: origin, WS_TICKET_SECONDS: '1', WS_AUTH_TIMEOUT_MS: '800',
    WS_CONNECTION_LIMIT: '6', WS_USER_CONNECTIONS: '2', WS_PENDING_LIMIT: '2',
    WS_MAX_PAYLOAD_BYTES: '512', WS_PING_INTERVAL_MS: '300', WS_TICKETS_PER_MINUTE: '120',
    ENDPOINT_STATUS_CHECK_INTERVAL_SECONDS: '1',
  });
  delete process.env.ENROLLMENT_TRUSTED_PROXY_IP;
  const logger = require('../src/config/logger');
  logger.clear();
  logger.add(new class extends Transport {
    log(info, callback) { logs.push(JSON.stringify(info)); callback(); }
  }());
  database = require('../src/config/prisma');
  ({ server: server, base } = await loopbackServer(require('../src/app')));
  sockets = require('../src/websocket').initializeWebSocketServer(server);
  websocket = base.replace('http:', 'ws:');
  fixtures = { a: credentials('a'), b: credentials('b'), c: credentials('c') };
  [a, b, c] = await Promise.all(Object.values(fixtures).map(signup));
  a2 = (await request('/api/auth/login', { body: fixtures.a })).data;
  [owned, foreign, legacy] = await Promise.all([
    database.endpoint.create({ data: endpoint(a.user.id, 'fixture-a') }),
    database.endpoint.create({ data: endpoint(b.user.id, 'fixture-b') }),
    database.endpoint.create({ data: endpoint(null, 'fixture-ownerless') }),
  ]);
  agentJwt = (await issueAgentFixture(database, owned)).agentToken;
  enrollment = (await request('/api/enrollment-tokens', { token: tokens(a).accessToken, body: {} })).data.token;
});

after(async () => {
  sockets?.close();
  for (const client of socketClients) client.terminate();
  await closeHttp(server);
  await database?.$disconnect();
});
afterEach(async () => {
  for (const socket of socketClients) socket.terminate();
  if (sockets) await waitFor(() => sockets.connectionCount() === 0);
});

test('ticket issuance uses only active dashboard sessions and rejects credentials from other domains', async () => {
  const access = tokens(a).accessToken;
  const { sub, sid } = jwt.decode(access);
  const options = { subject: sub, audience: 'guardian-edr-dashboard', issuer: 'guardian-edr', expiresIn: -1 };
  const expired = jwt.sign({ type: 'access', sid }, process.env.JWT_ACCESS_SECRET, options);
  const legacy = jwt.sign({ type: 'access' }, process.env.JWT_ACCESS_SECRET, { ...options, expiresIn: 60 });
  for (const token of [undefined, 'invalid', expired, legacy, agentJwt, enrollment, tokens(a).refreshToken]) {
    assert.equal((await ticketRequest(token)).status, 401);
  }
  assert.equal((await ticketRequest(access, { ownerId: b.user.id, sessionId: sid })).status, 400);
  const accepted = await ticketRequest(access);
  secrets.push(accepted.data.ticket);
  assert.equal(accepted.status, 201);
  assert.equal(accepted.headers.get('cache-control'), 'no-store');
  assert.ok(Date.parse(accepted.data.expiresAt) <= Date.now() + 1000);
  assert.equal((await request('/api/websocket/ticket', { token: access, headers: { 'x-forwarded-proto': 'https' } })).status, 403);
});

test('path, credential queries, origin and spoofed transport are rejected before upgrade', async () => {
  for (const [options, path, status] of [
    [{}, '/other', 404], [{}, `/ws?token=${tokens(a).accessToken}`, 404],
    [{ origin: 'http://localhost:5174' }, '/ws', 403], [{ origin: undefined }, '/ws', 403],
    [{ headers: { 'x-forwarded-proto': 'https' } }, '/ws', 403],
  ]) {
    await assert.rejects(once(client(options, path), 'open'), new RegExp(String(status)));
  }
});

test('pending authentication times out and malformed, binary, expired and oversized messages close safely', async () => {
  const pending = client();
  await once(pending, 'open');
  assert.equal((await once(pending, 'close'))[0], 1008);
  assert.deepEqual(pending.inbox, []);
  for (const message of ['{broken', '{"type":"authenticate"}', '{"type":"subscribe"}', Buffer.from('{}'),
    JSON.stringify({ type: 'authenticate', ticket: 'A'.repeat(43) })]) await rejected(message);
  await rejected('x'.repeat(513), 1009);
  const expired = await issue(a);
  await delay(1050);
  await rejected(JSON.stringify({ type: 'authenticate', ticket: expired }));
});

test('two concurrent socket authentications consume a ticket only once and a replay fails', async () => {
  const shared = await issue(a);
  const clients = [client(), client()];
  await Promise.all(clients.map((socket) => once(socket, 'open')));
  const attempts = clients.map((socket) => Promise.race([
    once(socket, 'message').then(() => 1), once(socket, 'close').then(() => 0),
  ]));
  clients.forEach((socket) => sendTicket(socket, shared));
  assert.equal((await Promise.all(attempts)).reduce((sum, count) => sum + count), 1);
  await close(...clients);
  await rejected(JSON.stringify({ type: 'authenticate', ticket: shared }));
});

test('real publications are post-commit, owner-scoped, and minimal across users and sessions', async () => {
  const clients = [];
  for (const user of [a, a2, b, c]) clients.push(await authenticate(await issue(user)));
  const [sa, sa2, sb, sc] = clients;
  const pending = client();
  await once(pending, 'open');
  try {
    const enrollmentResult = await request('/api/agent/register', { body: {
      hostname: 'new-fixture', deviceUuid: randomUUID(), operatingSystem: 'Synthetic Windows',
      username: 'fixture', agentVersion: '1', architecture: 'X64',
    }, headers: { 'x-enrollment-token': enrollment } });
    assert.equal(enrollmentResult.status, 201);
    const registered = await database.endpoint.findUnique({ where: { agentId: enrollmentResult.data.agentId } });
    const heartbeat = await request('/api/agent/heartbeat', {
      token: agentJwt, body: { cpuUsage: 1, memoryUsage: 2, timestamp: new Date().toISOString() },
    });
    assert.equal(heartbeat.status, 200);
    const source = await database.event.create({
      data: { eventType: 'PROCESS_STARTED', endpointId: owned.id, payload: { commandLine: 'fixture-private-source' } },
    });
    const { createAlert } = require('../src/services/alert.service');
    const alert = (endpointId) => ({ endpointId, type: 'fixture', severity: 'LOW', title: 'private fixture title' });
    await assert.rejects(database.$transaction(async (transaction) => {
      await transaction.alert.create({ data: alert(owned.id) });
      throw new Error('fixture rollback');
    }), /fixture rollback/);
    await assert.rejects(createAlert({ ...alert(foreign.id), sourceEventId: source.id }), { code: 'P2003' });
    await createAlert({ ...alert(owned.id), sourceEventId: source.id });
    await createAlert(alert(foreign.id));
    await createAlert(alert(legacy.id));
    require('../src/websocket/publications').publish('unsupported', owned.id);
    await database.endpoint.update({
      where: { id: foreign.id },
      data: { heartbeatReceivedAt: new Date(0), connectivity: 'ONLINE', containment: 'ISOLATED' },
    });
    await waitFor(() => [sa, sa2].every((socket) => inbox(socket).length >= 3) && inbox(sb).length >= 2);
    await Promise.all(Array.from({ length: 3 }, () =>
      require('../src/services/endpointStatus.service').markInactiveEndpointsOffline(900)));
    await delay(120);
    const offline = await database.endpoint.findUnique({ where: { id: foreign.id } });
    assert.equal(offline.connectivity, 'OFFLINE');
    assert.equal(offline.containment, 'ISOLATED');
    for (const socket of [sa, sa2]) {
      assert.deepEqual(inbox(socket).map(({ type, endpointId }) => [type, endpointId]).sort(), [
        ['alert.created', owned.id], ['endpoint.registered', registered.id], ['heartbeat.update', owned.id],
      ]);
    }
    assert.deepEqual(inbox(sb).map(({ type, endpointId }) => [type, endpointId]).sort(), [
      ['alert.created', foreign.id], ['endpoint.offline', foreign.id],
    ]);
    for (const message of [...inbox(sa), ...inbox(sb)]) assert.deepEqual(Object.keys(message).sort(), ['endpointId', 'occurredAt', 'type']);
    assert.deepEqual(inbox(sc), []);
    assert.deepEqual(pending.inbox, []);
    assert.equal(await database.alert.count({ where: { endpointId: owned.id } }), 1);
    const invalid = once(sb, 'close');
    sb.send(JSON.stringify({ type: 'subscribe', endpointId: owned.id }));
    assert.equal((await invalid)[0], 1008);
  } finally { await close(sa, sa2, sb, sc, pending); }
});

test('refresh preserves session identity, logout invalidates its socket and tickets, and another login survives', async () => {
  const [ta, sibling] = await Promise.all([issue(a), issue(a2)]);
  const [sa, other] = await Promise.all([authenticate(ta), authenticate(sibling)]);
  try {
    const old = tokens(a);
    const rotated = await request('/api/auth/refresh', { body: { refreshToken: old.refreshToken } });
    assert.equal(rotated.status, 200);
    assert.equal(jwt.decode(rotated.data.tokens.accessToken).sid, jwt.decode(old.accessToken).sid);
    const outstanding = await issue({ tokens: rotated.data.tokens });
    const revoked = once(sa, 'close');
    assert.equal((await request('/api/auth/logout', { body: { refreshToken: old.refreshToken } })).status, 200);
    assert.equal((await revoked)[0], 4003);
    await rejected(JSON.stringify({ type: 'authenticate', ticket: outstanding }));
    assert.equal((await ticketRequest(rotated.data.tokens.accessToken)).status, 401);
    assert.equal((await request('/api/auth/refresh', { body: { refreshToken: rotated.data.tokens.refreshToken } })).status, 401);
    const { createAlert } = require('../src/services/alert.service');
    await createAlert({ endpointId: owned.id, severity: 'LOW', type: 'fixture', title: 'after logout' });
    await waitFor(() => inbox(other).length === 1);
    assert.deepEqual(inbox(sa), []);
  } finally { await close(sa, other); }
});

test('a refresh and ticket claim raced against logout cannot keep the session active', async () => {
  const user = (await request('/api/auth/login', { body: fixtures.b })).data;
  const outstanding = await issue(user);
  const pending = client();
  await once(pending, 'open');
  const closed = once(pending, 'close');
  const body = { refreshToken: tokens(user).refreshToken };
  const logout = request('/api/auth/logout', { body });
  sendTicket(pending, outstanding);
  const [revocation, rotation] = await Promise.all([logout, request('/api/auth/refresh', { body })]);
  assert.equal(revocation.status, 200);
  assert.ok([1008, 4003].includes((await closed)[0]));
  assert.equal((await ticketRequest(tokens(user).accessToken)).status, 401);
  if (rotation.status === 200) assert.equal((await ticketRequest(rotation.data.tokens.accessToken)).status, 401);
  else assert.equal(rotation.status, 401);
});

test('authorization is capped by access expiry, unresponsive clients are removed, and reconnect requires a fresh ticket', async () => {
  const { sub, sid } = jwt.decode(tokens(a2).accessToken);
  const short = jwt.sign({ type: 'access', sid }, process.env.JWT_ACCESS_SECRET,
    { subject: sub, audience: 'guardian-edr-dashboard', issuer: 'guardian-edr', expiresIn: 2 });
  const response = await ticketRequest(short);
  assert.equal(response.status, 201);
  assert.ok(Date.parse(response.data.expiresAt) <= jwt.decode(short).exp * 1000);
  const expiring = await authenticate(response.data.ticket);
  const sibling = await authenticate(await issue(a2));
  const expired = once(expiring, 'close');
  assert.equal((await expired)[0], 4001);
  const { createAlert } = require('../src/services/alert.service');
  await createAlert({ endpointId: owned.id, severity: 'LOW', type: 'fixture', title: 'after expiry' });
  await waitFor(() => inbox(sibling).length === 1);
  assert.deepEqual(inbox(expiring), []);
  await close(sibling);
  const silent = await authenticate(await issue(a2), { autoPong: false });
  assert.equal((await once(silent, 'close'))[0], 1006);
  await waitFor(() => sockets.connectionCount() === 0);
});

test('pending, per-user and global connection caps bound the registry', async () => {
  const pending = [client(), client()];
  await Promise.all(pending.map((socket) => once(socket, 'open')));
  await assert.rejects(once(client(), 'open'), /429/);
  await close(...pending);
  const established = [];
  try {
    for (const user of [a2, a2]) established.push(await authenticate(await issue(user)));
    const excess = client();
    await once(excess, 'open');
    const closed = once(excess, 'close');
    sendTicket(excess, await issue(a2));
    assert.equal((await closed)[0], 1013);
    for (const user of [b, b, c]) established.push(await authenticate(await issue(user)));
    const last = client();
    await once(last, 'open');
    established.push(last);
    await assert.rejects(once(client(), 'open'), /429/);
  } finally { await close(...established); }
});

test('delivery errors preserve database commits and shutdown clears pending and authenticated connections', async (context) => {
  const watcher = await authenticate(await issue(b));
  const lookup = context.mock.method(require('../src/services/dashboardSession.service'), 'getActiveSessions', () => {
    throw new Error('fixture lookup failure');
  });
  const { createAlert } = require('../src/services/alert.service');
  const alert = await createAlert({ endpointId: foreign.id, severity: 'LOW', type: 'fixture', title: 'committed' });
  await waitFor(() => logs.some((line) => line.includes('notification delivery failed')));
  assert.ok(await database.alert.findUnique({ where: { id: alert.id } }));
  lookup.mock.restore();
  await createAlert({ endpointId: foreign.id, severity: 'LOW', type: 'fixture', title: 'later' });
  await waitFor(() => inbox(watcher).length === 1);
  const pending = client();
  await once(pending, 'open');
  const closed = [watcher, pending].map((socket) => once(socket, 'close'));
  sockets.close();
  await Promise.all(closed);
  assert.equal(sockets.connectionCount(), 0);
  for (const secret of [...secrets, tokens(a).accessToken, enrollment, agentJwt]) {
    assert.ok(!logs.some((line) => line.includes(secret)), 'application log leaked a fixture secret');
  }
});
