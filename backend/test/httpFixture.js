const http = require('node:http');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');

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

module.exports = { closeHttp, configureFixture, issueAgentFixture, loopbackServer };
