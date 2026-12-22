const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { performance } = require('node:perf_hooks');
const { appendFile, copyFile, mkdtemp, readFile, readdir, rename, rm, stat, unlink, writeFile } = require('node:fs/promises');
const { createInterface } = require('node:readline');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const express = require('express');
const { chromium } = require('../../frontend/node_modules/playwright');
const { closeHttp, configureFixture, loopbackServer } = require('./httpFixture');
const { openFixtures, prismaMigrate } = require('./disposableDatabase');
const { assessObservationPair } = require('../src/services/observationIdentity.service');

test('real Windows agent, PostgreSQL and Chromium connectivity', { timeout: 420000 }, async (t) => {
  assert.equal(process.platform, 'win32');
  const exe = path.resolve(__dirname, '../../agent/bin/Debug/net8.0-windows/Guardian.Agent.exe');
  assert.ok((await stat(exe)).isFile());
  const [url] = await openFixtures(['GUARDIAN_CONNECTIVITY_TEST_DATABASE_URL']);
  const detectionFixture = process.env.GUARDIAN_DETECTION_NATIVE_FIXTURE === '1';
  const correlationFixture = process.env.GUARDIAN_CORRELATION_NATIVE_FIXTURE === '1';
  const acceptance = process.env.GUARDIAN_PHASE6_ACCEPTANCE === '1';
  const investigation = process.env.GUARDIAN_PHASE7_ACCEPTANCE === '1';
  if (investigation) assert.ok(acceptance && correlationFixture && process.env.GUARDIAN_COLLECTOR_FIXTURE === '1');
  if (acceptance) assert.ok(detectionFixture && process.env.GUARDIAN_SECURITY_FIXTURE === '1' && process.env.GUARDIAN_NETWORK_FIXTURE === '1');
  prismaMigrate('deploy', url);
  const storage = await mkdtemp(path.join(tmpdir(), 'guardian-r7-'));
  const agentStorage = path.join(storage, 'agent-state');
  const credentialFile = path.join(agentStorage, 'agent-credentials.dat');
  const frontend = express();
  frontend.use(express.static(path.resolve(__dirname, '../../frontend/dist')));
  frontend.get(['/cases/:id', '/cases/:id/timeline', '/correlation-findings/:id',
    '/login', '/events', '/events/files', '/events/network', '/events/security', '/detections/:id', '/alerts', '/alerts/:id', '/investigation/events/:id'],
    (_, res) => res.sendFile(path.resolve(__dirname, '../../frontend/dist/index.html')));
  let app, browser, prisma, ws, server, agent, latestAgentBearer, detectionWorker, processIndicator, fileIndicator, remoteIndicator, securityIndicator;
  let securityPair, policyRevisionId;
  const fixtureCreator = path.win32.basename(process.execPath);
  let unavailable = false;
  let loseNextBatch = false;
  let lostBatch;
  const replayed = new Set();
  const batchRejections = new Map();
  const requests = [];
  const stop = async () => {
    if (!agent) return;
    const running = agent;
    agent = undefined;
    if (running.bridge) await writeFile(path.join(running.bridge, 'stop'), '');
    else running.child.stdin.end();
    const state = await Promise.race([running.done, delay(running.bridge ? 12000 : 6000, null, { ref: false })]);
    if (!state) {
      running.child.kill();
      await running.done;
      throw new Error('Agent did not stop gracefully');
    }
    return state;
  };
  t.after(async () => {
    try { await stop(); } finally {
      try { await browser?.close(); } finally {
        ws?.close();
        await closeHttp(server);
        await detectionWorker?.stop();
        await prisma?.$disconnect();
        await rm(storage, { recursive: true, force: true });
      }
    }
  });
  const listener = await loopbackServer((req, res) => {
    if (req.url.startsWith('/api/agent/')) {
      if (unavailable) { req.socket.destroy(); return; }
      const route = req.url;
      if (route === '/api/agent/events/batch') {
        const end = res.end;
        res.end = function (body, ...args) {
          if (res.statusCode === 200 && body) {
            const { data } = JSON.parse(body.toString());
            for (const result of data.results) if (result.status === 'duplicate') replayed.add(result.eventId);
            for (const result of data.results) if (result.status === 'rejected')
              batchRejections.set(result.reason, (batchRejections.get(result.reason) ?? 0) + 1);
            if (loseNextBatch && data.results.some(({ status }) => status === 'accepted')) {
              loseNextBatch = false;
              lostBatch = data.results.filter(({ status }) => status === 'accepted').map(({ eventId }) => eventId);
              unavailable = true;
              req.socket.destroy();
              return this;
            }
          }
          return end.call(this, body, ...args);
        };
      }
      res.once('finish', () => {
        requests.push({ route, status: res.statusCode });
        if (route === '/api/agent/heartbeat' && res.statusCode === 200)
          latestAgentBearer = req.headers.authorization?.slice('Bearer '.length);
      });
    }
    (req.url.startsWith('/api/') ? app : frontend)(req, res);
  });
  ({ server } = listener);
  const { base } = listener;
  configureFixture(url, {
    WS_ALLOWED_ORIGINS: base, ENDPOINT_STATUS_CHECK_INTERVAL_SECONDS: '1',
    ENDPOINT_OFFLINE_THRESHOLD_SECONDS: '61', AGENT_HEARTBEAT_INTERVAL_SECONDS: '30',
    AGENT_ACCESS_SECONDS: '30',
    DETECTION_SCHEDULING_ENABLED: String(detectionFixture),
  });
  app = require('../src/app');
  prisma = require('../src/config/prisma');
  await prisma.$queryRaw`SELECT 1`;
  const initialize = () => require('../src/websocket').initializeWebSocketServer(server);
  ws = initialize();
  const call = async (route, { bearer, body, status = 200 } = {}) => {
    const response = await fetch(base + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...(bearer && { authorization: `Bearer ${bearer}` }), 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, status, route);
    return (await response.json()).data;
  };
  // Keep direct browser pagination rows out of native Event reconciliation.
  const browserOnlyIds = [];
  const insertBrowserEvents = async (data) => {
    const rows = await prisma.event.createManyAndReturn({ data, select: { id: true } });
    browserOnlyIds.push(...rows.map(({ id }) => id));
  };
  const wait = async (label, predicate, timeout = 40000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const value = await predicate();
      if (value) {
        t.diagnostic(`${label}: ${Date.now() - start}ms`);
        return value;
      }
      await delay(200);
    }
    assert.fail(`Timed out waiting for ${label}`);
  };
  const start = async (authorization = {}) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|SystemDrive|PATH|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|USERNAME|COMPUTERNAME|WINDIR)$/i.test(key)));
    Object.assign(env, {
      DOTNET_ENVIRONMENT: 'Development',
      GUARDIAN_AGENT_Agent__StopOnInputClosed: 'true',
      GUARDIAN_AGENT_Registration__BackendBaseUrl: base,
      GUARDIAN_AGENT_Registration__AllowLoopbackHttp: 'true',
      GUARDIAN_AGENT_Registration__CredentialDirectory: agentStorage,
      GUARDIAN_AGENT_ProcessMonitoring__Enabled: 'false',
      GUARDIAN_AGENT_FileMonitoring__Enabled: 'false',
      ...authorization,
    });
    let bridge;
    if (authorization.GUARDIAN_AGENT_SecurityMonitoring__Enabled && process.env.GUARDIAN_SECURITY_AGENT_UAC === '1') {
      // File collection watches storage in this fixture. Keep launcher artifacts outside that boundary.
      bridge = await mkdtemp(path.join(tmpdir(), 'guardian-security-agent-'));
      t.after(() => rm(bridge, { recursive: true, force: true }));
      const settings = Object.fromEntries(Object.entries(env).filter(([key]) => key === 'DOTNET_ENVIRONMENT'
        || key.startsWith('GUARDIAN_AGENT_')));
      await writeFile(path.join(bridge, 'environment.json'), JSON.stringify(settings));
    }
    const quotePowerShell = (value) => "'" + value.replaceAll("'", "''") + "'";
    const encodedPowerShell = (code) => Buffer.from(code, 'utf16le').toString('base64');
    const bridgeScript = bridge && await readFile(path.join(__dirname, 'securityFixtureAgent.ps1'), 'utf8');
    const elevatedFixture = bridge && encodedPowerShell(`& { ${bridgeScript}\n } -Elevated -Directory ${quotePowerShell(bridge)} -FixtureRoot ${quotePowerShell(__dirname)}`);
    const elevate = bridge && encodedPowerShell(`
      $ErrorActionPreference = 'Stop'
      $worker = Start-Process -FilePath powershell.exe -Verb RunAs -WindowStyle Hidden -PassThru -ArgumentList @(
        '-NoProfile', '-EncodedCommand', '${elevatedFixture}'
      )
      $worker.WaitForExit()
      exit $worker.ExitCode
    `);
    const child = bridge
      ? spawn('powershell.exe', ['-NoProfile', '-EncodedCommand', elevate],
        { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
      : spawn(exe, { cwd: path.dirname(exe), env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    child.stdin.on('error', () => {});
    const done = once(child, 'exit');
    const running = { child, done, bridge, spoolReady: false };
    const inspect = (line) => {
      try {
        const { Message } = JSON.parse(line);
        if (Message === 'Telemetry spool ready.') running.spoolReady = true;
        if (Message?.startsWith('Windows Security subscription active for event 4688.')) running.securityReady = true;
      }
      catch { /* Non-JSON console output is ignored. */ }
    };
    if (bridge) {
      const diagnostics = setInterval(async () => {
        try {
          const lines = (await readFile(path.join(bridge, 'stdout.log'), 'utf8')).split(/\r?\n/);
          for (const line of lines) inspect(line);
        } catch (error) {
          if (!['ENOENT', 'EBUSY', 'EPERM', 'EACCES'].includes(error.code)) {
            running.bridgeLogFailure = error.code ?? 'UNKNOWN';
            clearInterval(diagnostics);
          }
        }
      }, 250);
      done.finally(() => clearInterval(diagnostics));
    } else createInterface({ input: child.stdout }).on('line', inspect);
    agent = running;
    await once(child, 'spawn');
    if (bridge) await wait('UAC-approved fixture agent spawned', async () => {
      assert.equal(child.exitCode, null, 'Elevated fixture launcher exited before starting the agent');
      assert.equal(running.bridgeLogFailure, undefined, 'Could not read fixture readiness');
      try {
        return /^\d+$/.test((await readFile(path.join(bridge, 'pid'), 'utf8')).trim());
      } catch (error) {
        if (['ENOENT', 'EBUSY', 'EPERM', 'EACCES'].includes(error.code)) return false;
        throw error;
      }
    }, 75000);
  };
  browser = await chromium.launch(process.env.GUARDIAN_CHROMIUM_CHANNEL ? { channel: process.env.GUARDIAN_CHROMIUM_CHANNEL } : {});
  const user = async () => {
    const body = { email: `${randomUUID()}@example.test`, password: 'Synthetic R7 password 2026' };
    const { user: account, tokens } = await call('/api/auth/register', { body, status: 201 });
    const page = await browser.newPage();
    const messages = [];
    const urls = [];
    page.on('websocket', (socket) => {
      urls.push(socket.url());
      socket.on('framereceived', ({ payload }) => {
        if (typeof payload === 'string') messages.push(JSON.parse(payload));
      });
    });
    await page.goto(base + '/login');
    await page.getByLabel('Email address').fill(body.email);
    await page.getByLabel('Password').fill(body.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByText('Realtime connected', { exact: true }).waitFor();
    await page.getByText('No endpoints yet', { exact: true }).waitFor();
    return { id: account.id, bearer: tokens.accessToken, page, messages, urls, fixtureLogin: body };
  };
  const [owner, foreign] = await Promise.all([user(), user()]);
  const enrollment = await call('/api/enrollment-tokens', { bearer: owner.bearer, body: {}, status: 201 });
  await start({ GUARDIAN_AGENT_Enrollment__Token: enrollment.token });
  const endpoint = await wait('agent enrollment and first heartbeat', () =>
    prisma.endpoint.findFirst({ where: { ownerId: owner.id, connectivity: 'ONLINE' } }));
  const read = () => prisma.endpoint.findUniqueOrThrow({ where: { id: endpoint.id } });
  const seen = (type) => owner.messages.some((message) => message.type === type && message.endpointId === endpoint.id);
  const row = owner.page.getByRole('row').filter({ hasText: endpoint.hostname });
  await row.getByRole('cell', { name: 'online', exact: true }).waitFor();
  await wait('owner WebSocket enrollment and heartbeat', () => seen('endpoint.registered') && seen('heartbeat.update'));
  assert.equal(foreign.messages.some((message) => message.endpointId === endpoint.id), false);
  assert.equal((await call('/api/endpoints', { bearer: foreign.bearer })).endpoints.length, 0);
  await call(`/api/endpoints/${endpoint.id}`, { bearer: foreign.bearer, status: 404 });
  assert.equal((await call('/api/dashboard/summary', { bearer: foreign.bearer })).summary.totalEndpoints, 0);
  const detail = (await call(`/api/endpoints/${endpoint.id}`, { bearer: owner.bearer })).endpoint;
  assert.ok(Date.parse(detail.lastSeenAt) >= +endpoint.heartbeatReceivedAt);
  assert.equal(detail.containment, endpoint.containment);
  for (const metric of [detail.cpuUsage, detail.memoryUsage])
    assert.ok(metric === null || (Number.isFinite(metric) && metric >= 0 && metric <= 100));
  assert.ok((await prisma.enrollmentToken.findUniqueOrThrow({ where: { id: enrollment.id } })).consumedAt);
  for (const token of [null, enrollment.token]) {
    const denied = await fetch(base + '/api/agent/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token && { 'x-enrollment-token': token }) },
      body: JSON.stringify({ hostname: 'fixture-replay', deviceUuid: randomUUID(), operatingSystem: 'Synthetic Windows',
        architecture: 'X64', username: 'fixture', agentVersion: '1' }),
    });
    assert.equal(denied.status, 401);
  }
  await call('/api/agent/heartbeat', { bearer: owner.bearer, body: {}, status: 401 });
  await call('/api/endpoints', { bearer: latestAgentBearer, status: 401 });
  const session = await prisma.agentSession.findFirstOrThrow({ where: { endpointId: endpoint.id, revokedAt: null } });
  const sealed = await readFile(credentialFile);
  assert.ok(sealed.length > 0 && !sealed.includes(Buffer.from('renewableCredential')));
  await wait('credential rotation and continued heartbeat', async () =>
    await prisma.agentRenewal.count({ where: { sessionId: session.id, consumedAt: { not: null } } }) > 0
    && +(await read()).heartbeatReceivedAt > +endpoint.heartbeatReceivedAt);
  assert.ok(!sealed.equals(await readFile(credentialFile)));

  const restart = async () => {
    const before = await read();
    await start();
    await wait('heartbeat after credential reuse', async () =>
      +(await read()).heartbeatReceivedAt > +before.heartbeatReceivedAt);
  };
  assert.equal((await stop())[0], 0);
  await restart();
  assert.equal(requests.filter(({ route, status }) => route === '/api/agent/register' && status === 201).length, 1);

  const preOutage = await read();
  unavailable = true;
  ws.close();
  await owner.page.getByText('Reconnecting realtime', { exact: true }).waitFor();
  await delay(35000);
  assert.equal(agent.child.exitCode, null);
  assert.equal(+(await read()).heartbeatReceivedAt, +preOutage.heartbeatReceivedAt);
  ws = initialize();
  unavailable = false;
  await wait('heartbeat after transport recovery', async () =>
    +(await read()).heartbeatReceivedAt > +preOutage.heartbeatReceivedAt);
  await owner.page.getByText('Realtime connected', { exact: true }).waitFor();
  assert.ok(owner.urls.length >= 2 && [...owner.urls, ...foreign.urls].every((uri) =>
    new URL(uri).pathname === '/ws' && !new URL(uri).search));

  assert.equal((await stop())[0], 0);
  await wait('natural offline transition', async () => (await read()).connectivity === 'OFFLINE', 65000);
  await row.getByRole('cell', { name: 'offline', exact: true }).waitFor();
  assert.ok(seen('endpoint.offline'));
  assert.equal((await read()).containment, endpoint.containment);
  await restart();
  await row.getByRole('cell', { name: 'online', exact: true }).waitFor();
  const manage = (operation, bearer, status = 200) =>
    call(`/api/endpoints/${endpoint.id}/credentials/${operation}`, { bearer, body: {}, status });
  await manage('revoke', foreign.bearer, 404);
  const priorBearer = latestAgentBearer;
  await manage('revoke', owner.bearer);
  assert.ok((await prisma.agentSession.findUniqueOrThrow({ where: { id: session.id } })).revokedAt);
  const revokedAt = +(await read()).heartbeatReceivedAt;
  await wait('revoked agent stops following authorization rejection', () => agent.child.exitCode !== null);
  await stop();
  assert.equal(+(await read()).heartbeatReceivedAt, revokedAt);
  assert.ok(requests.some(({ route, status }) => route === '/api/agent/credentials/refresh' && status === 401));
  const recovery = await manage('recovery', owner.bearer);
  await start({
    GUARDIAN_AGENT_Recovery__Token: recovery.recoveryCredential,
    GUARDIAN_AGENT_Recovery__EndpointId: endpoint.id,
  });
  await wait('owner-authorized recovery heartbeat', async () => +(await read()).heartbeatReceivedAt > revokedAt);
  assert.equal(await prisma.endpoint.count(), 1);
  assert.equal((await read()).agentId, endpoint.agentId);
  assert.equal((await read()).ownerId, owner.id);
  assert.equal(await prisma.agentSession.count({ where: { endpointId: endpoint.id, revokedAt: null } }), 1);
  await call('/api/agent/heartbeat', { bearer: priorBearer, body: {}, status: 401 });
  assert.equal(foreign.messages.some((message) => message.endpointId === endpoint.id), false);
  if (process.env.GUARDIAN_COLLECTOR_FIXTURE === '1') {
    assert.equal((await stop())[0], 0);
    const securityFixture = process.env.GUARDIAN_SECURITY_FIXTURE === '1';
    const networkFixture = process.env.GUARDIAN_NETWORK_FIXTURE === '1' && spawn(process.execPath, ['-e', `
      const { createServer, createConnection } = require('node:net');
      const { createSocket } = require('node:dgram');
      const held = [];
      process.on('message', (host) => {
        if (host.kind === 'traffic') {
          const client = createConnection({host: '127.0.0.1', port: host.port});
          const udp = createSocket('udp4');
          held.push(client, udp);
          client.once('connect', () => udp.bind(0, '127.0.0.1', () =>
            process.send({clientPort: client.localPort, udpPort: udp.address().port})));
          return;
        }
        const socket = createServer((client) => held.push(client));
        socket.listen(0, host, () => process.send(socket.address().port));
      });
    `], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
    if (networkFixture) {
      const exited = once(networkFixture, 'exit');
      t.after(async () => {
        if (networkFixture.exitCode === null) networkFixture.kill();
        await exited;
      });
    }
    const listen = async (host) => {
      const port = once(networkFixture, 'message');
      networkFixture.send(host);
      return (await port)[0];
    };
    const marker = `guardianfixture${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const createdPath = path.join(storage, 'fixture-created.txt');
    const renamedPath = path.join(storage, 'fixture-renamed.txt');
    if (detectionFixture) {
      const { startDetectionWorker } = require('../src/services/detectionWorker.service');
      const { registerProcessRule } = require('../src/services/processDetectionRules');
      const { registerFileRule } = require('../src/services/fileDetectionRules');
      const { registerNetworkRule } = require('../src/services/networkDetectionRules');
      const { registerSecurityRule } = require('../src/services/securityDetectionRules');
      const legacyPolicy = acceptance ? null : await prisma.detectionPolicyRevision.create({ data: { revision: 1 } });
      const membership = [];
      const configure = async (category, register, config) => {
        const { name, version, pattern, ...indicators } = config;
        if (acceptance) {
          const { versions: [rule] } = await call('/api/detection/rules', {
            bearer: owner.bearer, status: 201,
            body: { label: name, template: category + ':' + pattern, indicators },
          });
          membership.push({ ruleVersionId: rule.id, enabled: true, createAlert: true });
          return rule;
        }
        const rule = await register(prisma, config);
        await prisma.detectionPolicyRule.create({ data: {
          policyRevisionId: legacyPolicy.id, ruleId: rule.ruleId, ruleVersionId: rule.id,
        } });
        return rule;
      };
      processIndicator = await configure('PROCESS', registerProcessRule, {
        pattern: 'basename', name: 'fixture-native-process', version: 1, basenames: [marker, `${marker}.exe`],
      });
      if (securityFixture) {
        securityIndicator = await configure('WINDOWS_SECURITY', registerSecurityRule, {
          pattern: 'basename', name: 'fixture-native-security', version: 2, basenames: [`${marker}.exe`],
        });
        securityPair = await configure('WINDOWS_SECURITY', registerSecurityRule, {
          pattern: 'creator-child', name: 'fixture-native-creator', version: 2, creator: fixtureCreator, child: `${marker}.exe`,
        });
        await configure('WINDOWS_SECURITY', registerSecurityRule, {
          pattern: 'creator-child', name: 'fixture-unrelated', version: 2, creator: `${marker}-unrelated.exe`, child: `${marker}.exe`,
        });
      }
      fileIndicator = await configure('FILE', registerFileRule, { pattern: 'rename-pair', name: 'fixture-native-file', version: 1,
        previousPath: createdPath, path: renamedPath });
      const provenance = 'Disposable native loopback fixture';
      for (const [name, pattern, address] of [
        ['fixture-ipv4', 'listener', '127.0.0.1'], ['fixture-ipv6', 'listener', '::1'], ['fixture-remote', 'remote-ip', '127.0.0.1'],
      ]) {
        const version = await configure('NETWORK', registerNetworkRule, { name, pattern, address, provenance, version: 1 });
        if (pattern === 'remote-ip') remoteIndicator = version;
      }
      if (acceptance) {
        const seed = require('./fixtures/telemetry-v1.json').process;
        const body = { ruleVersionId: processIndicator.id, event: { ...seed, payload: { ...seed.payload, processName: marker } } };
        assert.equal((await call('/api/detection/preview', { bearer: owner.bearer, body })).outcome, 'MATCH');
        await call('/api/detection/preview', { bearer: foreign.bearer, body, status: 404 });
        assert.equal(await prisma.detection.count(), 0);
        assert.equal(await prisma.alert.count(), 0);
        const activation = { expectedRevisionId: null, requestId: randomUUID(), enabled: true, rules: membership };
        await call('/api/detection/policy', { bearer: foreign.bearer, body: activation, status: 404 });
        policyRevisionId = (await call('/api/detection/policy', { bearer: owner.bearer, body: activation })).id;
        const { versions: [other] } = await call('/api/detection/rules', {
          bearer: foreign.bearer, status: 201, body: { label: 'Independent fixture rule', template: 'PROCESS:basename',
            indicators: { basenames: ['unrelated-fixture.exe'] } },
        });
        await call('/api/detection/policy', { bearer: foreign.bearer, body: { ...activation, requestId: randomUUID(),
          rules: [{ ruleVersionId: other.id, enabled: true, createAlert: false }] } });
        assert.equal(await prisma.detectionPolicyActivation.count(), 0);
        await owner.page.goto(base + '/alerts');
        await owner.page.getByText('Realtime connected', { exact: true }).waitFor();
      } else {
        policyRevisionId = legacyPolicy.id;
        await prisma.detectionPolicyRevision.update({ where: { id: policyRevisionId }, data: { sealedAt: new Date() } });
        await prisma.detectionPolicyActivation.create({ data: { key: 'global', policyRevisionId } });
      }
      detectionWorker = startDetectionWorker({ db: prisma, logger: require('../src/config/logger'),
        config: { enabled: true, pollMs: 100, concurrency: 2, batch: 4, leaseMs: 30000, backoffBaseMs: 100, backoffMaxMs: 1000 } });
    }
    const image = path.join(storage, `${marker}.exe`);
    await copyFile(path.join(process.env.SystemRoot, 'System32', 'cmd.exe'), image);
    const processOptions = {
      GUARDIAN_AGENT_ProcessMonitoring__Enabled: 'true',
      GUARDIAN_AGENT_ProcessMonitoring__ProcessNameFilter: marker,
      GUARDIAN_AGENT_FileMonitoring__Enabled: 'true',
      GUARDIAN_AGENT_FileMonitoring__MonitorDesktop: 'false',
      GUARDIAN_AGENT_FileMonitoring__MonitorDownloads: 'false',
      GUARDIAN_AGENT_FileMonitoring__MonitorTemporaryDirectory: 'false',
      GUARDIAN_AGENT_FileMonitoring__IncludeSubdirectories: 'true',
      GUARDIAN_AGENT_FileMonitoring__AdditionalPaths__0: storage,
      ...(securityFixture && {
        GUARDIAN_AGENT_SecurityMonitoring__Enabled: 'true',
        GUARDIAN_AGENT_SecurityMonitoring__FixtureProcessName: `${marker}.exe`,
      }),
      ...(networkFixture && {
        GUARDIAN_AGENT_NetworkMonitoring__Enabled: 'true',
        GUARDIAN_AGENT_NetworkMonitoring__IntervalSeconds: '1',
        GUARDIAN_AGENT_NetworkMonitoring__LoopbackFixtureProcessId: String(networkFixture.pid),
      }),
    };
    await start(processOptions);
    const before = await read();
    await wait('collector worker heartbeat', async () => +(await read()).heartbeatReceivedAt > +before.heartbeatReceivedAt);
    if (securityFixture) await wait('real Windows Security subscription ready', () => agent.securityReady, 10000);
    const child = spawn(image, ['/d', '/c', 'pause'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    child.stdin.on('error', () => {});
    const exited = once(child, 'exit');
    await once(child, 'spawn');
    const find = async (eventType) => (await prisma.event.findMany({ where: { endpointId: endpoint.id, eventType } }))
      .find((event) => event.payload.processId === child.pid);
    const checkSecurity = (record, pid) => {
      assert.equal(record.endpointId, endpoint.id);
      assert.equal(record.category, 'WINDOWS_SECURITY');
      assert.equal(record.eventType, 'SECURITY_EVENT_OBSERVED');
      assert.equal(record.source, 'windows.eventlog.security');
      assert.equal(record.payload.eventId, 4688);
      assert.equal(record.payload.processId, pid);
      assert.match(record.payload.processName, new RegExp(`^${marker}\\.exe$`, 'i'));
      assert.match(record.payload.recordId, /^\d+$/);
      assert.ok(+record.occurredAt <= Date.parse(record.payload.observedAt) && Date.parse(record.payload.observedAt) <= +record.createdAt);
    };
    let heldProcessStart;
    try {
      const startEvent = await wait('fixture process start persisted', () => find('PROCESS_STARTED'));
      heldProcessStart = startEvent;
      assert.match(startEvent.payload.processName, new RegExp(`^${marker}(?:\\.exe)?$`, 'i'));
      if (startEvent.payload.parentProcessId !== null) assert.equal(startEvent.payload.parentProcessId, process.pid);
      assert.ok(startEvent.occurredAt <= new Date());
      assert.equal(startEvent.category, 'PROCESS');
      assert.equal(startEvent.schemaVersion, 1);
      assert.match(startEvent.producerEventId, /^[0-9a-f-]{36}$/);
      assert.ok(['windows.wmi', 'windows.process_snapshot'].includes(startEvent.source));
      child.stdin.end('\r\n');
      assert.equal((await exited)[0], 0);
      const endEvent = await wait('fixture process termination persisted', () => find('PROCESS_TERMINATED'));
      assert.notEqual(endEvent.producerEventId, startEvent.producerEventId);
      assert.equal(endEvent.source, startEvent.source);
      if (detectionFixture) {
        const outcome = assessObservationPair(endEvent, startEvent);
        assert.ok(['POSSIBLY_SAME_PROCESS_INSTANCE', 'UNRESOLVED_IDENTITY'].includes(outcome.relationship));
        t.diagnostic(JSON.stringify({ identityFixture: 'held-process', source: startEvent.source,
          startPid: startEvent.payload.processId !== null, startBasename: Boolean(startEvent.payload.processName),
          startPath: Boolean(startEvent.payload.executablePath), startParentPid: startEvent.payload.parentProcessId !== null,
          stopBasename: Boolean(endEvent.payload.processName), ...{ relationship: outcome.relationship, code: outcome.explanationCode } }));
      }
      if (securityFixture) {
        const record = await wait('actual Security 4688 persisted', () => find('SECURITY_EVENT_OBSERVED'));
        checkSecurity(record, child.pid);
        if (correlationFixture) {
          const { registerCrossFamilyRule } = require('../src/services/crossFamilyCorrelationRules');
          const { evaluateOwnedCorrelation } = require('../src/services/correlationCandidates.service');
          const version = await registerCrossFamilyRule(prisma, 'process-security-start');
          const input = { ownerId: endpoint.ownerId, endpointId: endpoint.id, anchorEventId: startEvent.id, ruleVersionId: version.id };
          const assessment = await evaluateOwnedCorrelation(prisma, input);
          assert.ok(['MATCH', 'INDETERMINATE'].includes(assessment.outcome));
          assert.notEqual(startEvent.id, record.id);
          assert.notEqual(startEvent.producerEventId, record.producerEventId);
          const match = assessment.evidence.find(({ outcome }) => outcome === 'MATCH');
          if (assessment.outcome === 'MATCH') {
            assert.equal(match.eventId, record.id);
            assert.equal(match.strength, 'LIMITED');
            assert.equal(match.identity, 'POSSIBLY_SAME_PROCESS_INSTANCE');
          }
          assert.equal((await evaluateOwnedCorrelation(prisma, { ...input, ownerId: foreign.id })).code, 'ANCHOR_UNAVAILABLE');
          t.diagnostic(JSON.stringify({ nativeCorrelation: 'process-security-start', outcome: assessment.outcome,
            eventVersion: record.payload.eventVersion, processSource: startEvent.source,
            deltaMs: +record.occurredAt - +startEvent.occurredAt, code: match?.code ?? assessment.code,
            strength: match?.strength ?? null, confidence: version.confidence }));
        }
        if (detectionFixture) {
          const outcome = assessObservationPair(startEvent, record);
          assert.ok(['POSSIBLY_SAME_PROCESS_INSTANCE', 'UNRESOLVED_IDENTITY'].includes(outcome.relationship));
          t.diagnostic(JSON.stringify({ identityFixture: 'security-start', version: record.payload.eventVersion,
            recordIdAvailable: record.payload.recordId !== null, creatorNameAvailable: Boolean(record.payload.parentProcessName),
            relationship: outcome.relationship, code: outcome.explanationCode }));
        }
      }
      assert.equal(await prisma.event.count(), securityFixture ? 3 : 2);
      await owner.page.getByRole('link', { name: /Event logs/ }).click();
      await owner.page.getByRole('combobox').filter({
        has: owner.page.getByRole('option', { name: 'All endpoints', exact: true }),
      }).selectOption(endpoint.id);
      for (const eventType of ['PROCESS_STARTED', 'PROCESS_TERMINATED']) {
        await owner.page.getByLabel('Event type').selectOption(eventType);
        await owner.page.getByText(new RegExp(marker, 'i')).first().waitFor();
      }
      await foreign.page.getByRole('link', { name: /Event logs/ }).click();
      await foreign.page.getByText('No matching events').waitFor();
      assert.equal((await call('/api/events', { bearer: foreign.bearer })).events.length, 0);
    } finally {
      if (child.exitCode === null) child.kill();
      await exited;
    }

    const spool = path.join(agentStorage, 'telemetry');
    const records = async () => (await readdir(spool)).filter((name) => name.endsWith('.evt')).sort();
    const checkNetwork = (event, address, port) => {
      assert.equal(event.source, 'windows.network');
      assert.equal(event.endpointId, endpoint.id);
      assert.equal(event.payload.localAddress, address);
      assert.equal(event.payload.localPort, port);
      assert.equal(event.payload.processId, networkFixture.pid);
      assert.equal(event.payload.observationKind, 'TCP_LISTENER');
      assert.equal(event.payload.remoteAddress, null);
      assert.equal(event.payload.remotePort, null);
      assert.equal(event.payload.direction, null);
    };
    let ipv4Port;
    if (networkFixture) {
      ipv4Port = await listen('127.0.0.1');
      const observed = await wait('native IPv4 listener persisted through shared delivery', () =>
        prisma.event.findFirst({ where: { endpointId: endpoint.id, category: 'NETWORK' } }));
      checkNetwork(observed, '127.0.0.1', ipv4Port);
      if (detectionFixture) {
        const outcome = assessObservationPair(heldProcessStart, observed);
        assert.equal(outcome.explanationCode, 'DIFFERENT_PROCESS_IDS');
        t.diagnostic(JSON.stringify({ identityFixture: 'network-listener', source: observed.source,
          pid: observed.payload.processId !== null, basename: Boolean(observed.payload.processName),
          state: observed.payload.state, protocol: observed.payload.protocol, remotePair: observed.payload.remoteAddress !== null,
          relationship: outcome.relationship, code: outcome.explanationCode }));
      }
    }
    const initialCount = 2 + Number(Boolean(networkFixture)) + Number(securityFixture);
    await wait('initial collector records acknowledged locally', async () => (await records()).length === 0);
    unavailable = true;
    loseNextBatch = true;
    const duringOutage = spawn(image, ['/d', '/c', 'pause'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    duringOutage.stdin.on('error', () => {});
    const outageExit = once(duringOutage, 'exit');
    let pending;
    try {
      await once(duringOutage, 'spawn');
      await wait('outage start durably queued', async () => (await records()).length >= (securityFixture ? 2 : 1));
      duringOutage.stdin.end('\r\n');
      assert.equal((await outageExit)[0], 0);
      pending = await wait('outage termination durably queued', async () => {
        const queued = await records();
        return queued.length === (securityFixture ? 3 : 2) && queued;
      });
    } finally {
      if (duringOutage.exitCode === null) duringOutage.kill();
      await outageExit;
    }
    const fileStep = async (label, operation) => {
      const prior = (await records()).length;
      await operation();
      await wait(label, async () => (await records()).length > prior);
    };
    await fileStep('file creation durably queued', () => writeFile(createdPath, 'synthetic fixture'));
    await delay(1000);
    await fileStep('file modification durably queued', () => appendFile(createdPath, '\nfixture update'));
    await fileStep('file rename durably queued', () => rename(createdPath, renamedPath));
    await fileStep('file deletion durably queued', () => unlink(renamedPath));
    let outageNetworkPort;
    if (networkFixture) {
      await fileStep('native IPv6 listener durably queued during outage', async () => {
        outageNetworkPort = await listen('::1');
      });
    }
    await delay(800);
    pending = await records();
    assert.equal(await prisma.event.count(), initialCount);
    const pendingBytes = (await Promise.all(pending.map(async (name) => (await stat(path.join(spool, name))).size)))
      .reduce((sum, size) => sum + size, 0);
    t.diagnostic(`outage spool: ${pending.length} records, ${pendingBytes} protected bytes`);
    const sampledPid = agent.bridge ? Number((await readFile(path.join(agent.bridge, 'pid'), 'utf8')).trim()) : agent.child.pid;
    const resources = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `Get-Process -Id ${sampledPid} | Select-Object CPU,WorkingSet64,PrivateMemorySize64 | ConvertTo-Json -Compress`],
    { encoding: 'utf8', timeout: 10000, windowsHide: true });
    t.diagnostic(`outage agent process sample: ${resources.trim()}`);
    assert.equal((await stop())[0], 0);
    await start(processOptions);
    await wait('restarted agent holds its spool lease during outage', async () => {
      if (agent.child.exitCode !== null) assert.fail('Agent exited during outage restart');
      return agent.spoolReady;
    });
    assert.deepEqual(await records(), pending);
    unavailable = false;
    await wait('committed batch response interrupted', () => lostBatch?.length);
    assert.equal(await prisma.event.count({ where: { endpointId: endpoint.id, producerEventId: { in: lostBatch } } }), lostBatch.length);
    for (const id of lostBatch) assert.equal((await records()).includes(id.replaceAll('-', '') + '.evt'), true);
    assert.equal((await stop())[0], 0);
    await start(processOptions);
    assert.ok((await records()).length >= lostBatch.length);
    unavailable = false;
    await wait('restarted agent ready for duplicate replay', () => {
      assert.equal(agent.child.exitCode, null, 'Fixture agent exited before replay');
      return agent.spoolReady;
    });
    await wait('duplicates acknowledged and restarted spool drained', async () =>
      lostBatch.every((id) => replayed.has(id)) && (await records()).length === 0).catch(async (error) => {
      t.diagnostic(`Replay progress: ${lostBatch.filter((id) => replayed.has(id)).length}/${lostBatch.length} acknowledged, `
        + `${(await records()).length} records pending, ${JSON.stringify(Object.fromEntries(batchRejections))} rejection counts.`);
      throw error;
    });
    const recovered = await prisma.event.findMany({ where: { endpointId: endpoint.id } });
    assert.equal(recovered.length, initialCount + pending.length);
    assert.equal(new Set(recovered.map(({ producerEventId }) => producerEventId)).size, recovered.length);
    const files = recovered.filter(({ category }) => category === 'FILE');
    assert.ok(files.length >= 4);
    const categories = ['PROCESS', 'FILE', ...(networkFixture ? ['NETWORK'] : []), ...(securityFixture ? ['WINDOWS_SECURITY'] : [])];
    assert.deepEqual(new Set(recovered.filter(({ producerEventId }) => lostBatch.includes(producerEventId))
      .map(({ category }) => category)), new Set(categories));
    if (detectionFixture) {
      const scoped = recovered.filter(({ category }) => category !== 'WINDOWS_SECURITY');
      const eventIds = scoped.map(({ id }) => id);
      const processStarts = scoped.filter(({ category, eventType }) => category === 'PROCESS' && eventType === 'PROCESS_STARTED');
      const matched = scoped.filter(({ eventType }) => ['PROCESS_STARTED', 'FILE_RENAMED', 'NETWORK_CONNECTION_OBSERVED'].includes(eventType));
      const selected = { endpointId: endpoint.id, eventId: { in: eventIds } };
      await wait('native detections persisted after replay', async () =>
        await prisma.detectionJob.count({ where: { ...selected, status: 'COMPLETED' } }) === eventIds.length);
      assert.equal(await prisma.detection.count({ where: selected }), matched.length);
      assert.equal(processStarts.length, 2);
      assert.ok(processStarts.some(({ producerEventId }) => lostBatch.includes(producerEventId) && replayed.has(producerEventId)));
      for (const row of processStarts) {
        const [found, extra] = await prisma.detection.findMany({
          where: { endpointId: endpoint.id, eventId: row.id, ruleVersionId: processIndicator.id },
        });
        assert.ok(found);
        assert.equal(extra, undefined);
        assert.equal(found.severity, 'LOW');
        assert.equal(found.confidence, 'LOW');
        assert.equal(found.evidence.conditions[0].observed, row.payload.processName);
      }
      assert.equal(await prisma.detection.count({ where: { endpointId: endpoint.id, ruleVersionId: processIndicator.id } }), 2);
      const [renameEvent] = files.filter(({ eventType }) => eventType === 'FILE_RENAMED');
      assert.ok(lostBatch.includes(renameEvent.producerEventId) && replayed.has(renameEvent.producerEventId));
      const [fileMatch] = await prisma.detection.findMany({ where: { endpointId: endpoint.id, ruleVersionId: fileIndicator.id } });
      assert.equal(fileMatch?.eventId, renameEvent.id);
      assert.equal(await prisma.detection.count({ where: { ruleVersionId: fileIndicator.id } }), 1);
      assert.deepEqual(fileMatch.evidence.conditions.map(({ observed }) => observed), [createdPath, renamedPath, '.txt']);
      assert.equal(await prisma.detection.count({ where: { eventId: { in: files.filter((row) => row.id !== renameEvent.id).map(({ id }) => id) } } }), 0);
      t.diagnostic('Native FileSystemWatcher rename matched once after replay. Creation, modification and deletion did not match.');
      if (!acceptance) assert.equal(await prisma.alert.count(), 0);
      t.diagnostic(`Native process indicator matched 2 distinct process starts via ${[...new Set(processStarts.map(({ source }) => source))].join(', ')}. ${eventIds.length} jobs completed, ${matched.length} detections.`);
    }
    if (securityFixture) {
      const audit = recovered.filter(({ category }) => category === 'WINDOWS_SECURITY');
      assert.equal(audit.length, 2);
      const restored = audit.find(({ payload }) => payload.processId === duringOutage.pid);
      assert.ok(restored);
      checkSecurity(restored, duringOutage.pid);
      assert.ok(lostBatch.includes(restored.producerEventId) && replayed.has(restored.producerEventId));
      assert.ok(pending.includes(restored.producerEventId.replaceAll('-', '') + '.evt'));
      const query = `/api/events?category=WINDOWS_SECURITY&endpointId=${endpoint.id}`;
      const owned = await call(query, { bearer: owner.bearer });
      assert.equal(owned.pagination.total, 2);
      assert.deepEqual(owned.events.find(({ producerEventId }) => producerEventId === restored.producerEventId).payload, restored.payload);
      assert.equal((await call(query, { bearer: foreign.bearer })).pagination.total, 0);
      if (securityIndicator) {
        for (const row of audit) {
          assert.equal(row.payload.eventVersion, 2, 'Native creator-child verification requires 4688 version 2');
          assert.equal(row.payload.parentProcessName, fixtureCreator, 'Native 4688 did not report the expected creator basename');
          assert.notEqual(row.payload.recordId, null);
        }
        const where = { endpointId: endpoint.id, eventId: { in: audit.map(({ id }) => id) } };
        const matches = await wait('native 4688 detections persisted', async () => {
          if (await prisma.detectionJob.count({ where: { ...where, status: 'COMPLETED' } }) !== audit.length) return false;
          const rows = await prisma.detection.findMany({ where });
          return rows;
        });
        assert.equal(matches.length, 4);
        for (const source of audit) {
          for (const rule of [securityIndicator, securityPair]) {
            assert.equal(rule.version, 2);
            const [match, duplicate] = matches.filter(({ eventId, ruleVersionId }) => eventId === source.id && ruleVersionId === rule.id);
            assert.ok(match);
            assert.equal(duplicate, undefined);
            assert.equal(match.severity, 'LOW');
            assert.equal(match.confidence, 'LOW');
            assert.equal(match.evidence.evaluation.ruleVersion, 2);
            assert.equal(match.evidence.evaluation.ruleVersionId, rule.id);
            assert.equal(match.evidence.explanation.templateVersion, 1);
            assert.ok(match.evidence.explanation.guidance);
            assert.deepEqual(match.evidence.source, { category: 'WINDOWS_SECURITY', eventType: 'SECURITY_EVENT_OBSERVED',
              provider: 'windows.eventlog.security', eventId: 4688, eventVersion: 2, recordId: source.payload.recordId });
            assert.equal(match.evidence.conditions.find(({ field }) => field === 'processName').observed, source.payload.processName);
            if (rule === securityPair) {
              assert.equal(match.evidence.conditions.find(({ field }) => field === 'parentProcessName').observed, fixtureCreator);
            }
          }
        }
        if (!acceptance) assert.equal(await prisma.alert.count(), 0);
        t.diagnostic('Native 4688 v2 verified both rule versions at LOW severity and LOW confidence: 2 Events, 4 Detections, exact record IDs, unrelated creator excluded, and no replay duplicates.');
      }
      t.diagnostic('Actual Security event drained after restart and was deduplicated after a lost acknowledgment.');
    }
    if (networkFixture) {
      const network = recovered.filter(({ category }) => category === 'NETWORK');
      assert.equal(network.length, 2);
      const outage = network.find(({ payload }) => payload.localAddress === '::1');
      checkNetwork(outage, '::1', outageNetworkPort);
      assert.ok(pending.includes(outage.producerEventId.replaceAll('-', '') + '.evt'));
      const query = '/api/events?category=NETWORK&eventType=NETWORK_CONNECTION_OBSERVED';
      const owned = await call(query, { bearer: owner.bearer });
      assert.equal(owned.pagination.total, 2);
      assert.deepEqual(owned.events.find(({ producerEventId }) => producerEventId === outage.producerEventId).payload, outage.payload);
      assert.equal((await call(query + '&endpointId=' + endpoint.id, { bearer: foreign.bearer })).pagination.total, 0);
      const endpointEvents = await call(`/api/endpoints/${endpoint.id}/events`, { bearer: owner.bearer });
      assert.ok(endpointEvents.events.some(({ producerEventId }) => producerEventId === outage.producerEventId));
    }
    for (const file of files) {
      assert.equal(file.source, 'windows.filesystemwatcher');
      assert.ok([createdPath, renamedPath].includes(file.payload.path), 'Unexpected observation, possibly an internal-storage feedback event');
    }
    assert.ok(files.some(({ eventType, payload }) => eventType === 'FILE_CREATED' && payload.path === createdPath));
    assert.ok(files.some(({ eventType, payload }) => eventType === 'FILE_MODIFIED' && payload.path === createdPath));
    assert.ok(files.some(({ eventType, payload }) => eventType === 'FILE_RENAMED' &&
      payload.path === renamedPath && payload.previousPath === createdPath));
    assert.ok(files.some(({ eventType, payload }) => eventType === 'FILE_DELETED' &&
      payload.path === renamedPath && payload.fileSizeBytes === null));
    if (detectionFixture) {
      const { buildFileRule } = require('../src/services/fileDetectionRules');
      const { evaluateRule } = require('../src/services/detectionRuleEvaluator');
      const designs = [
        [{ pattern: 'created-name', fileName: path.basename(createdPath) }, ['FILE_CREATED'], createdPath],
        [{ pattern: 'protected-path', path: createdPath }, ['FILE_MODIFIED'], createdPath],
        [{ pattern: 'protected-path', path: renamedPath }, ['FILE_DELETED'], renamedPath],
        [{ pattern: 'rename-pair', previousPath: createdPath, path: renamedPath }, ['FILE_RENAMED'], renamedPath],
      ];
      for (const [config, types, expectedPath] of designs) {
        const rule = buildFileRule({ ...config, name: 'fixture-quality', version: 2 });
        for (const file of files) {
          const expected = types.includes(file.eventType) && file.payload.path === expectedPath;
          assert.equal(evaluateRule(file, rule).outcome === 'MATCH', expected);
        }
      }
      const byType = (rows) => Object.fromEntries([...new Set(rows.map((row) => row.eventType))].map((type) =>
        [type, rows.filter(({ eventType }) => eventType === type).length]));
      const starts = recovered.filter(({ eventType }) => eventType === 'PROCESS_STARTED');
      t.diagnostic('Quality coverage persisted ' + JSON.stringify(byType(recovered)) + '; ' +
        files.length + ' file observations replayed against all three v2 file patterns.');
      t.diagnostic('Process enrichment among ' + starts.length + ' persisted starts: image path ' +
        starts.filter(({ payload }) => payload.executablePath != null).length + ', parent name ' +
        starts.filter(({ payload }) => payload.parentProcessName != null).length + '.');
    }
    const ownerFiles = await call('/api/events?category=FILE', { bearer: owner.bearer });
    assert.equal(ownerFiles.events.length, files.length);
    assert.ok(ownerFiles.events.every((item) => item.endpointId === endpoint.id && item.payload.path && item.ingestedAt));
    const endpointFiles = await call(`/api/endpoints/${endpoint.id}/events`, { bearer: owner.bearer });
    assert.equal(endpointFiles.events.filter(({ category }) => category === 'FILE').length, files.length);
    assert.equal((await call('/api/events?category=FILE', { bearer: foreign.bearer })).events.length, 0);
    for (const name of pending) assert.ok(recovered.some(({ producerEventId }) =>
      producerEventId.replaceAll('-', '') + '.evt' === name));
    await owner.page.reload();
    await owner.page.getByText('4 events', { exact: true }).waitFor();
    await delay(2500);
    assert.deepEqual(await records(), []);
    assert.equal(await prisma.event.count(), recovered.length);
    assert.equal((await call('/api/events', { bearer: foreign.bearer })).events.length, 0);

    await owner.page.getByRole('link', { name: 'File events' }).click();
    await owner.page.getByText(`${files.length} events`, { exact: true }).waitFor();
    await owner.page.route('**/api/events?category=FILE**', (route) =>
      route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ message: 'Fixture temporarily unavailable' }) }),
    { times: 1 });
    await owner.page.getByRole('button', { name: 'Refresh' }).click();
    await owner.page.getByRole('alert').getByText(/Unable to load event logs/).waitFor();
    await owner.page.getByRole('button', { name: 'Try again' }).click();
    await owner.page.getByText(`${files.length} events`, { exact: true }).waitFor();
    const table = owner.page.getByRole('table');
    for (const label of ['Created', 'Modified', 'Deleted', 'Renamed'])
      await table.getByText(label, { exact: true }).first().waitFor();
    await owner.page.getByRole('combobox').filter({
      has: owner.page.getByRole('option', { name: 'All endpoints', exact: true }),
    }).selectOption(endpoint.id);
    await owner.page.getByLabel('Event type').selectOption('FILE_RENAMED');
    const renamedRow = table.getByRole('row').filter({ hasText: `Previous path ${createdPath}` });
    await renamedRow.getByText(`New path ${renamedPath}`, { exact: true }).waitFor();
    await renamedRow.getByText('Details', { exact: true }).click();
    await renamedRow.getByText('Ingested (UTC)', { exact: true }).waitFor();
    const renameRecord = files.find(({ eventType }) => eventType === 'FILE_RENAMED');
    await renamedRow.getByText(renameRecord.producerEventId, { exact: true }).waitFor();
    await owner.page.getByLabel('Event type').selectOption('FILE_DELETED');
    await table.getByText('Unavailable', { exact: true }).first().waitFor();
    await owner.page.getByLabel('Event type').selectOption('');
    await owner.page.getByLabel(/^From /).fill('2099-01-01T00:00');
    await owner.page.getByText('No matching events', { exact: true }).waitFor();
    await owner.page.getByLabel(/^Before /).fill('2098-01-01T00:00');
    await owner.page.getByRole('alert').getByText(/end after the start/i).waitFor();
    await owner.page.getByLabel(/^Before /).fill('');
    await owner.page.getByLabel(/^From /).fill('');
    await owner.page.getByText(`${files.length} events`, { exact: true }).waitFor();
    const markup = '<em data-file-fixture>fixture</em>';
    await insertBrowserEvents(Array.from({ length: 25 }, () => ({
      endpointId: endpoint.id, category: 'FILE', schemaVersion: 1, producerEventId: randomUUID(),
      eventType: 'FILE_CREATED', source: 'windows.filesystemwatcher',
      payload: { path: `C:/fixture/${markup}`, fileName: markup, extension: '', fileSizeBytes: 0, previousPath: null },
    })));
    await owner.page.getByRole('button', { name: 'Refresh' }).click();
    await owner.page.getByText(`${files.length + 25} events`, { exact: true }).waitFor();
    await table.getByText(markup, { exact: true }).first().waitFor();
    await table.getByText('0 bytes', { exact: true }).first().waitFor();
    assert.equal(await owner.page.locator('[data-file-fixture]').count(), 0);
    await owner.page.getByRole('button', { name: 'Next' }).click();
    await owner.page.getByText('Page 2 of 2', { exact: true }).waitFor();
    await owner.page.getByRole('button', { name: 'Previous' }).click();
    await owner.page.getByText('Page 1 of 2', { exact: true }).waitFor();
    await foreign.page.getByRole('link', { name: 'File events' }).click();
    await foreign.page.getByText('No file events received', { exact: true }).waitFor();
    if (networkFixture) {
      const page = owner.page;
      await page.getByRole('link', { name: 'Network events' }).click();
      const networkTable = page.getByRole('table');
      const realNetwork = recovered.filter(({ category }) => category === 'NETWORK');
      for (const record of realNetwork) {
        const { localAddress, localPort } = record.payload;
        const socket = localAddress.includes(':') ? `[${localAddress}]:${localPort}` : `${localAddress}:${localPort}`;
        const row = networkTable.getByRole('row').filter({ hasText: socket });
        await row.getByRole('cell', { name: socket, exact: true }).waitFor();
        await row.locator('td > strong').filter({ hasText: /^TCP listener observed$/ }).waitFor();
        await row.getByRole('cell', { name: 'Unavailable', exact: true }).first().waitFor();
      }
      await networkTable.locator('summary').first().click();
      const details = networkTable.locator('details[open]');
      await details.getByText('Ingested (UTC)', { exact: true }).waitFor();
      await details.getByText('Unknown', { exact: true }).waitFor();
      await page.getByLabel('Transport').selectOption('UDP');
      await page.getByText('No matching events', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Reset filters' }).click();
      await page.getByText('2 events', { exact: true }).waitFor();
      await page.route('**/api/events?category=NETWORK**', (route) =>
        route.fulfill({ status: 503, contentType: 'application/json', body: '{}' }), { times: 1 });
      await page.getByRole('button', { name: 'Refresh' }).click();
      await page.getByRole('alert').getByText(/Unable to load event logs/).waitFor();
      await page.getByRole('button', { name: 'Try again' }).click();
      await page.getByText('2 events', { exact: true }).waitFor();
      await insertBrowserEvents(Array.from({ length: 24 }, () => ({
        endpointId: endpoint.id, category: 'NETWORK', schemaVersion: 1, producerEventId: randomUUID(),
        eventType: 'NETWORK_CONNECTION_OBSERVED', source: 'windows.network',
        payload: { ...require('./fixtures/telemetry-v1.json').network.payload, localPort: 0, processId: null },
      })));
      await page.getByRole('button', { name: 'Refresh' }).click();
      await page.getByText('26 events', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Next' }).click();
      await page.getByText('Page 2 of 2', { exact: true }).waitFor();
      await page.getByLabel('Observation type').selectOption('UDP_ENDPOINT');
      await page.getByText('24 events', { exact: true }).waitFor();
      await page.getByText('Page 1 of 1', { exact: true }).waitFor();
      await networkTable.getByRole('cell', { name: '[fe80::1%12]:0', exact: true }).first().waitFor();
      await networkTable.locator('td > strong').filter({ hasText: /^UDP endpoint observed$/ }).first().waitFor();
      await foreign.page.getByRole('link', { name: 'Network events' }).click();
      await foreign.page.getByText('No network events received', { exact: true }).waitFor();
      await page.getByRole('link', { name: 'Event logs' }).click();
      await page.getByText('4 events', { exact: true }).waitFor();
      await page.getByRole('link', { name: 'File events' }).click();
      await page.getByText(`${files.length + 25} events`, { exact: true }).waitFor();
      await page.getByRole('link', { name: 'Network events' }).click();
      await page.getByText('26 events', { exact: true }).waitFor();
      await networkTable.locator('summary').first().click();
      await details.getByText('Ingested (UTC)', { exact: true }).waitFor();
      t.diagnostic('Chromium verified real IPv4 and IPv6 listeners, synthetic UDP, filters, pagination, and cross-category navigation');
    }
    if (securityFixture) {
      const page = owner.page;
      const dashboardStarted = performance.now();
      await page.getByRole('link', { name: 'Security events' }).click();
      await page.getByText('2 events', { exact: true }).waitFor();
      const table = page.getByRole('table');
      const audit = recovered.find(({ category }) => category === 'WINDOWS_SECURITY');
      const row = table.getByRole('row').filter({ hasText: `PID ${audit.payload.processId}` });
      await row.getByRole('cell', { name: 'Process creation audit', exact: true }).waitFor();
      await row.locator('td > strong').filter({ hasText: /^4688$/ }).waitFor();
      await row.locator('td > strong').filter({ hasText: new RegExp(`^${marker}\\.exe$`, 'i') }).waitFor();
      const firstRowMs = performance.now() - dashboardStarted;
      const detailsStarted = performance.now();
      await row.locator('summary').click();
      const details = row.locator('details[open]');
      for (const value of [audit.producerEventId, audit.payload.recordId, 'Occurred (UTC)', 'Observed by agent (UTC)', 'Ingested (UTC)'])
        await details.getByText(value, { exact: true }).first().waitFor();
      const detailsMs = performance.now() - detailsStarted;
      await page.getByRole('combobox').filter({
        has: page.getByRole('option', { name: 'All endpoints', exact: true }),
      }).selectOption(endpoint.id);
      await page.getByLabel('Event type').selectOption('SECURITY_EVENT_OBSERVED');
      await page.getByLabel('Windows event version').selectOption('0');
      await page.getByText('No matching events', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Reset filters' }).click();
      await page.getByText('2 events', { exact: true }).waitFor();
      await page.route('**/api/events?category=WINDOWS_SECURITY**', (route) =>
        route.fulfill({ status: 503, contentType: 'application/json', body: '{}' }), { times: 1 });
      await page.getByRole('button', { name: 'Refresh' }).click();
      await page.getByRole('alert').getByText(/Unable to load event logs/).waitFor();
      const inertName = '<fixture data-security-fixture>';
      await insertBrowserEvents(Array.from({ length: 24 }, () => ({
        endpointId: endpoint.id, category: audit.category, schemaVersion: 1, producerEventId: randomUUID(),
        eventType: audit.eventType, source: audit.source,
        payload: { ...audit.payload, eventVersion: 0, processName: inertName, parentProcessId: null,
          parentProcessName: null, recordId: '18446744073709551615' },
      })));
      await page.getByRole('button', { name: 'Try again' }).click();
      await page.getByText('26 events', { exact: true }).waitFor();
      const nextStarted = performance.now();
      await page.getByRole('button', { name: 'Next' }).click();
      await page.getByText('Page 2 of 2', { exact: true }).waitFor();
      const nextMs = performance.now() - nextStarted;
      await page.getByLabel('Windows event version').selectOption('0');
      await page.getByText('24 events', { exact: true }).waitFor();
      await page.getByText('Page 1 of 1', { exact: true }).waitFor();
      await table.locator('td > strong').filter({ hasText: inertName }).first().waitFor();
      assert.equal(await page.locator('[data-security-fixture]').count(), 0);
      await table.locator('summary').first().click();
      await table.locator('details[open]').getByText('18446744073709551615', { exact: true }).waitFor();
      await foreign.page.getByRole('link', { name: 'Security events' }).click();
      await foreign.page.getByText('No Security events received', { exact: true }).waitFor();
      t.diagnostic('Chromium verified native 4688, Security details and filters, synthetic pagination and record precision, and foreign isolation');
      t.diagnostic(`Browser timings (single sample): first native row ${firstRowMs.toFixed(1)} ms, details ${detailsMs.toFixed(1)} ms, next page ${nextMs.toFixed(1)} ms.`);
    }
    if (detectionFixture) {
      const matches = await prisma.detection.findMany({
        where: { endpointId: endpoint.id }, select: { id: true, eventId: true, evidence: true },
      });
      const displayCategories = ['PROCESS', 'FILE', ...(networkFixture ? ['NETWORK'] : []),
        ...(securityFixture ? ['WINDOWS_SECURITY'] : [])];
      for (const category of displayCategories) {
        const sourceEvents = recovered.filter((record) => record.category === category);
        const match = matches.find((finding) => sourceEvents.some(({ id }) => finding.eventId === id));
        assert.ok(match, 'Missing a native Detection for ' + category);
        const source = sourceEvents.find(({ id }) => id === match.eventId);
        await owner.page.goto(base + '/detections/' + match.id);
        const detail = owner.page.getByRole('region', { name: 'Detection details' });
        await detail.getByText(source.source, { exact: true }).waitFor();
        const evidence = detail.getByRole('table', { name: 'Condition evidence' });
        await evidence.waitFor();
        assert.equal(await evidence.locator('tbody tr').count(), match.evidence.conditions.length);
        if (category === 'WINDOWS_SECURITY') await detail.getByText(source.payload.recordId, { exact: true }).waitFor();
        await detail.getByRole('link', { name: 'Open source Event' }).click();
        await owner.page.getByRole('region', { name: 'Source Event' }).getByText(source.producerEventId, { exact: true }).waitFor();
      }
      t.diagnostic('Investigation details and source navigation displayed native ' + displayCategories.join(', ') + ' evidence.');
    }
    if (detectionFixture && networkFixture) {
      const ports = once(networkFixture, 'message', { signal: AbortSignal.timeout(10000) });
      networkFixture.send({ kind: 'traffic', port: ipv4Port });
      const [{ clientPort, udpPort }] = await ports;
      const observed = (kind, port) => prisma.event.findFirst({ where: {
        endpointId: endpoint.id, category: 'NETWORK', AND: [
          { payload: { path: ['observationKind'], equals: kind } },
          { payload: { path: ['localPort'], equals: port } },
        ],
      } });
      const tcp = await wait('held native TCP connection persisted', () => observed('TCP_CONNECTION', clientPort));
      const udp = await wait('native UDP binding persisted', () => observed('UDP_ENDPOINT', udpPort));
      const where = { endpointId: endpoint.id, eventId: { in: [tcp.id, udp.id] }, status: 'COMPLETED' };
      await wait('network rule jobs completed', async () => await prisma.detectionJob.count({ where }) === 2);
      const detection = await prisma.detection.findUniqueOrThrow({ where: {
        eventId_ruleVersionId_policyRevisionId: { eventId: tcp.id, ruleVersionId: remoteIndicator.id,
          policyRevisionId },
      } });
      assert.equal(detection.endpointId, endpoint.id);
      assert.equal(detection.evidence.conditions.find(({ field }) => field === 'remoteAddress').observed, '127.0.0.1');
      assert.equal(await prisma.detection.count({ where: { eventId: udp.id } }), 0);
      if (udp.payload.processName) {
        const { buildNetworkRule } = require('../src/services/networkDetectionRules');
        const { evaluateRule } = require('../src/services/detectionRuleEvaluator');
        const { localAddress: address, localPort, processName } = udp.payload;
        const config = { name: 'fixture-quality', version: 2, pattern: 'process-binding',
          address, localPort, processName, protocol: 'UDP', provenance: 'Disposable loopback fixture' };
        assert.equal(evaluateRule(udp, buildNetworkRule(config)).outcome, 'MATCH');
        assert.equal(evaluateRule(udp, buildNetworkRule({ ...config, processName: 'unrelated-fixture.exe' })).outcome, 'NO_MATCH');
        t.diagnostic('Native UDP process binding matched its v2 indicator and rejected an unrelated name.');
      } else t.diagnostic('Native UDP process name was unavailable for a positive process-binding check.');
      if (acceptance) {
        const events = await prisma.event.findMany({
          where: { endpointId: endpoint.id, id: { notIn: browserOnlyIds } }, select: { id: true },
        });
        const filter = { endpointId: endpoint.id };
        await wait('native jobs fully reconciled', async () =>
          await prisma.detectionJob.count({ where: { ...filter, status: 'COMPLETED' } }) === events.length);
        const jobs = await prisma.detectionJob.findMany({ where: filter });
        assert.deepEqual(jobs.map(({ eventId }) => eventId).sort(), events.map(({ id }) => id).sort());
        assert.equal(jobs.length, events.length);
        assert.ok(jobs.every((job) => job.status === 'COMPLETED' && job.policyRevisionId === policyRevisionId));
        const findings = await prisma.detection.findMany({ where: { endpointId: endpoint.id }, include: { alerts: true } });
        assert.equal(findings.length, jobs.reduce((sum, job) => sum + job.matchCount, 0));
        assert.ok(findings.every((match) => match.alerts.length === 1 && match.evidence.evaluation.policyRevisionId === policyRevisionId));
        const byFamily = {};
        for (const finding of findings) byFamily[finding.evidence.observation.category] = finding;
        assert.deepEqual(Object.keys(byFamily).sort(), ['FILE', 'NETWORK', 'PROCESS', 'WINDOWS_SECURITY']);
        for (const finding of Object.values(byFamily)) {
          const [alert] = finding.alerts;
          await call('/api/alerts/' + alert.id, { bearer: foreign.bearer, status: 404 });
          await call('/api/detections/' + finding.id, { bearer: foreign.bearer, status: 404 });
          await call('/api/events/' + finding.eventId, { bearer: foreign.bearer, status: 404 });
          await owner.page.goto(base + '/alerts/' + alert.id);
          const detail = owner.page.getByRole('region', { name: 'Alert details' });
          await detail.getByRole('table', { name: 'Condition evidence' }).waitFor();
          await detail.getByText(finding.ruleVersionId, { exact: true }).waitFor();
          await detail.getByText(policyRevisionId, { exact: true }).waitFor();
          await detail.getByRole('link', { name: 'Open source Event' }).click();
          await owner.page.getByRole('region', { name: 'Source Event' }).getByText(finding.eventId, { exact: true }).waitFor();
        }
        const hints = (session) => session.messages.filter((hint) => hint.type === 'alert.created' && hint.endpointId === endpoint.id).length;
        assert.ok(hints(owner) > 0);
        assert.equal(hints(foreign), 0);
        t.diagnostic(JSON.stringify({ phase: 'native-acceptance', persistedEvents: events.length, completedJobs: jobs.length,
          detections: findings.length, alerts: findings.length, ownerHints: hints(owner), foreignHints: hints(foreign) }));
      } else assert.equal(await prisma.alert.count(), 0);
      t.diagnostic('Native loopback rule verification covered IPv4 and IPv6 listeners, held TCP remote match, and UDP nonmatch.');
    }
    if (correlationFixture) {
      const dll = path.resolve(__dirname, '../../agent.tests/bin/Debug/net8.0-windows/Guardian.Agent.EnrollmentTests.dll');
      const observations = JSON.parse(execFileSync('dotnet', [dll, '--emit-native-correlation', process.execPath], {
        encoding: 'utf8', timeout: 45000, windowsHide: true,
      }));
      const [started, tcp, udp] = observations;
      assert.equal(observations.length, 3);
      assert.equal(started.eventType, 'PROCESS_STARTED');
      assert.equal(tcp.payload.observationKind, 'TCP_CONNECTION');
      assert.equal(tcp.payload.state, 'Established');
      assert.equal(tcp.payload.direction, null);
      assert.equal(udp.payload.observationKind, 'UDP_ENDPOINT');
      assert.equal(udp.payload.remoteAddress, null);
      assert.equal(udp.payload.remotePort, null);
      assert.ok([tcp, udp].every((sample) => sample.payload.processId === started.payload.processId && sample.payload.processName));
      const response = await wait('native correlation observations ingested', async () => {
        const reply = await fetch(base + '/api/agent/events/batch', {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + latestAgentBearer },
          body: JSON.stringify({ events: observations }), signal: AbortSignal.timeout(5000),
        });
        const body = await reply.json();
        if (reply.status === 401) return undefined;
        assert.equal(reply.status, 200);
        return body.data.results;
      }, 40000);
      assert.deepEqual(response.map(({ status }) => status), ['accepted', 'accepted', 'accepted']);
      const stored = await prisma.event.findMany({ where: {
        endpointId: endpoint.id, producerEventId: { in: observations.map(({ eventId }) => eventId) },
      } });
      assert.equal(new Set(stored.map(({ id }) => id)).size, 3);
      const source = stored.find(({ producerEventId }) => producerEventId === started.eventId);
      const { registerCrossFamilyRule } = require('../src/services/crossFamilyCorrelationRules');
      const { evaluateOwnedCorrelation } = require('../src/services/correlationCandidates.service');
      const version = await registerCrossFamilyRule(prisma, 'process-network-sample');
      const input = { ownerId: endpoint.ownerId, endpointId: endpoint.id, anchorEventId: source.id, ruleVersionId: version.id };
      const evaluation = await evaluateOwnedCorrelation(prisma, input);
      assert.equal(evaluation.outcome, 'MATCH');
      assert.equal(evaluation.matches, 2);
      const matches = evaluation.evidence.filter(({ outcome }) => outcome === 'MATCH');
      assert.ok(matches.every(({ code, strength, identity }) => code === 'SAMPLED_NETWORK_OWNER_CANDIDATE'
        && strength === 'LIMITED' && identity === 'POSSIBLY_SAME_PROCESS_INSTANCE'));
      assert.deepEqual(matches.map(({ eventId }) => eventId).sort(), stored.filter(({ category }) => category === 'NETWORK')
        .map(({ id }) => id).sort());
      assert.equal((await evaluateOwnedCorrelation(prisma, { ...input, ownerId: foreign.id })).code, 'ANCHOR_UNAVAILABLE');
      assert.equal(await prisma.correlationJob.count(), 0);
      if (investigation) await require('./phase7Native.fixture')({
        prisma, owner, foreign, endpoint, source, version, matches, browserOnlyIds, call, base, wait, t,
        agentBearer: () => latestAgentBearer,
      });
      t.diagnostic(JSON.stringify({ nativeCorrelation: 'process-network-sample', processSource: started.source,
        matched: evaluation.matches, samples: [tcp.payload.observationKind, udp.payload.observationKind],
        deltaMs: matches.map(({ deltaMs }) => deltaMs), confidence: version.confidence }));
    }
  }
  await owner.page.getByRole('button', { name: 'Sign out' }).click();
  await owner.page.getByRole('button', { name: 'Sign in' }).waitFor();
  if (process.env.GUARDIAN_COLLECTOR_FIXTURE === '1') {
    await owner.page.getByLabel('Email address').fill(foreign.fixtureLogin.email);
    await owner.page.getByLabel('Password').fill(foreign.fixtureLogin.password);
    await owner.page.getByRole('button', { name: 'Sign in' }).click();
    await owner.page.getByRole('link', { name: 'File events' }).click();
    await owner.page.getByText('No file events received', { exact: true }).waitFor();
    assert.equal(await owner.page.getByRole('table').count(), 0);
    if (process.env.GUARDIAN_NETWORK_FIXTURE === '1') {
      await owner.page.getByRole('link', { name: 'Network events' }).click();
      await owner.page.getByText('No network events received', { exact: true }).waitFor();
      assert.equal(await owner.page.locator('details[open], table').count(), 0);
    }
    if (process.env.GUARDIAN_SECURITY_FIXTURE === '1') {
      await owner.page.getByRole('link', { name: 'Security events' }).click();
      await owner.page.getByText('No Security events received', { exact: true }).waitFor();
      assert.equal(await owner.page.locator('details[open], table').count(), 0);
    }
  }
  await foreign.page.getByText('Realtime connected', { exact: true }).waitFor();
  assert.equal((await stop())[0], 0);
});
