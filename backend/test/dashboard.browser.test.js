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
  frontend.get(['/login', '/events'], (req, res) => res.sendFile(path.resolve(__dirname, '../../frontend/dist/index.html')));
  let backend;
  const { server, base } = await loopbackServer((req, res) => {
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
  configureFixture(url, { WS_ALLOWED_ORIGINS: base, ENDPOINT_STATUS_CHECK_INTERVAL_SECONDS: '1' });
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
      const Native = window.WebSocket;
      window.WebSocket = class extends Native {
        constructor(...args) { super(...args); window.fixtureSockets.push(this); }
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
  await pa.getByRole('button', { name: 'Sign out' }).click();
  await pa.getByRole('button', { name: 'Sign in' }).waitFor();
  await pa.waitForFunction(() => window.fixtureSockets.every(({ readyState }) => readyState === WebSocket.CLOSED));
  assert.equal(await pa.getByText('fixture-host-a', { exact: true }).count(), 0);
  await enroll(b, 'fixture-after-logout-b');
  await verifyInventory(pb, 'fixture-after-logout-b', 'fixture-host-a', 4);
  await login(pa, b);
  await verifyInventory(pa, 'fixture-host-b', 'fixture-host-a', 4);
});
