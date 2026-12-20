const http = require('node:http');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { Prisma } = require('@prisma/client');

const loopbackServer = async (handler) => {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, base: `http://127.0.0.1:${server.address().port}` };
};

const closeHttp = async (server) => {
  if (!server?.listening) return;
  const closed = new Promise((resolve) => server.close(resolve));
  server.closeAllConnections();
  await closed;
};

const configureFixture = (url, settings = {}) => {
  delete process.env.ENROLLMENT_TRUSTED_PROXY_IP;
  Object.assign(process.env, {
    DATABASE_URL: url, NODE_ENV: 'test', ENROLLMENT_ALLOW_LOOPBACK_HTTP: 'true',
    JWT_ACCESS_SECRET: randomUUID() + randomUUID(), JWT_REFRESH_SECRET: randomUUID() + randomUUID(),
    AGENT_JWT_SECRET: randomUUID() + randomUUID(), BCRYPT_SALT_ROUNDS: '10', ...settings,
  });
};

const issueAgentFixture = (database, endpoint) => database.$transaction((tx) =>
  require('../src/services/agentCredentials.service').createSession(tx, endpoint));

// Use the columns available to the historical schema before deploying R6.
const insertHistoricalEndpoint = async (db, {
  ownerId, agentId, deviceUuid, hostname, osName, architecture, username, agentVersion,
  status = 'OFFLINE', lastSeenAt = null, cpuUsage = null,
}) => {
  const [row] = await db.$queryRaw`
    INSERT INTO "Endpoint" ("id", "ownerId", "agentId", "deviceUuid", "hostname", "osName",
      "architecture", "username", "agentVersion", "status", "lastSeenAt", "cpuUsage", "updatedAt")
    VALUES (${randomUUID()}::uuid, ${ownerId ?? null}::uuid, ${agentId}, ${deviceUuid}::uuid,
      ${hostname}, ${osName}, ${architecture}, ${username}, ${agentVersion},
      ${status}::"EndpointStatus", ${lastSeenAt}::timestamptz, ${cpuUsage}::real, now())
    RETURNING *
  `;
  return row;
};

const historicalEventFields = {
  id: true, endpointId: true, eventType: true, payload: true, occurredAt: true, createdAt: true,
};

const historicalAlertFields = Object.fromEntries([
  'id', 'endpointId', 'sourceEventId', 'type', 'title', 'description', 'severity', 'status',
  'detectedAt', 'resolvedAt', 'createdAt', 'updatedAt',
].map((key) => [key, true]));

const insertHistoricalAlert = async (db, {
  endpointId, sourceEventId, type, title, severity, status = 'OPEN', resolvedAt = null, detectionId,
}) => {
  const id = randomUUID();
  const detectionColumn = detectionId ? Prisma.sql`, "detectionId"` : Prisma.empty;
  const detectionValue = detectionId ? Prisma.sql`, ${detectionId}::uuid` : Prisma.empty;
  await db.$executeRaw`
    INSERT INTO "Alert" ("id", "endpointId", "sourceEventId", "type", "title", "severity", "status", "resolvedAt", "updatedAt"${detectionColumn})
    VALUES (${id}::uuid, ${endpointId}::uuid, ${sourceEventId}::uuid, ${type}, ${title},
      ${severity}::"AlertSeverity", ${status}::"AlertStatus", ${resolvedAt}::timestamptz, now()${detectionValue})
  `;
  return db.alert.findUniqueOrThrow({
    where: { id }, select: { ...historicalAlertFields, ...(detectionId && { detectionId: true }) },
  });
};

module.exports = { closeHttp, configureFixture, historicalAlertFields, historicalEventFields, insertHistoricalAlert, insertHistoricalEndpoint, issueAgentFixture, loopbackServer };
