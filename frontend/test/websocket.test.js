import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { connectDashboardSocket, createRefreshQueue, socketUrl } from '../src/websocket/dashboardSocket.js';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const fixture = (overrides = {}) => {
  let session = 'fixture-a';
  let loseSession;
  let tickets = 0;
  const sockets = [];
  const statuses = [];
  const events = [];
  const timers = new Map();
  let nextTimer = 0;
  let reconciliations = 0;
  const stop = connectDashboardSocket({
    sessionId: session, currentSession: () => session, url: 'ws://localhost:5173/ws',
    requestTicket: async () => `ticket-fixture-${++tickets}`,
    subscribe: (listener) => { loseSession = listener; return () => { loseSession = undefined; }; },
    openSocket(url) {
      const socket = { url, sent: [], closed: false };
      socket.send = (value) => socket.sent.push(JSON.parse(value));
      socket.close = () => { socket.closed = true; socket.onclose?.(); };
      socket.message = (message) => socket.onmessage?.({ data: JSON.stringify(message) });
      sockets.push(socket);
      return socket;
    },
    onStatus: (status) => statuses.push(status),
    onEvent: (event) => events.push(event),
    onReady: () => { reconciliations++; },
    schedule: (callback, time) => { timers.set(++nextTimer, { callback, time }); return nextTimer; },
    cancel: (timer) => timers.delete(timer),
    random: () => 0.5,
    ...overrides,
  });
  const advance = () => {
    const [id, item] = timers.entries().next().value;
    timers.delete(id);
    item.callback();
    return item.time;
  };
  return { sockets, statuses, events, timers, advance, stop,
    lose: () => { session = undefined; loseSession?.(); },
    switchAccount: () => { session = 'fixture-b'; },
    reconciliations: () => reconciliations,
  };
};

test('socket URLs contain no credentials and only permit remote WSS', () => {
  const production = { protocol: 'https:', host: 'dashboard.example.test' };
  assert.equal(socketUrl(production), 'wss://dashboard.example.test/ws');
  assert.equal(socketUrl({ protocol: 'http:', host: 'localhost:5173' }), 'ws://localhost:5173/ws');
  for (const bad of ['ws://remote.example.test', 'wss://user@example.test', 'wss://example.test/?secret=value']) {
    assert.throws(() => socketUrl(production, bad));
  }
});

test('open sends one ticket, acknowledgment enables notifications, and reconnect reconciles with a fresh ticket', async () => {
  const runner = fixture();
  await flush();
  const [first] = runner.sockets;
  const update = { type: 'heartbeat.update', endpointId: 'fixture' };
  assert.deepEqual(first.sent, []);
  first.onopen();
  assert.deepEqual(first.sent, [{ type: 'authenticate', ticket: 'ticket-fixture-1' }]);
  first.message(update);
  assert.deepEqual(runner.events, []);
  assert.ok(!runner.statuses.includes('connected'));
  first.message({ type: 'authenticated' });
  first.message(update);
  assert.equal(runner.statuses.at(-1), 'connected');
  assert.equal(runner.reconciliations(), 1);
  assert.deepEqual(runner.events, [update]);
  first.close();
  assert.equal(runner.advance(), 750);
  await flush();
  const second = runner.sockets[1];
  second.onopen();
  assert.equal(second.sent[0].ticket, 'ticket-fixture-2');
  second.message({ type: 'authenticated' });
  assert.equal(runner.reconciliations(), 2);
  runner.stop();
  assert.equal(second.closed, true);
  assert.equal(runner.timers.size, 0);
});

test('logout closes a live socket and cancels a scheduled reconnect', async () => {
  const live = fixture();
  await flush();
  live.lose();
  assert.equal(live.sockets[0].closed, true);
  assert.equal(live.timers.size, 0);
  const retry = fixture();
  await flush();
  retry.sockets[0].close();
  assert.equal(retry.timers.size, 1);
  retry.lose();
  assert.equal(retry.timers.size, 0);
});

test('stale ticket responses and socket messages cannot reach the replacement session', async () => {
  let resolveTicket;
  const delayed = fixture({ requestTicket: () => new Promise((resolve) => { resolveTicket = resolve; }) });
  delayed.switchAccount();
  resolveTicket('stale');
  await flush();
  assert.deepEqual(delayed.sockets, []);
  delayed.stop();
  const old = fixture();
  await flush();
  const [socket] = old.sockets;
  socket.message({ type: 'authenticated' });
  old.switchAccount();
  socket.message({ type: 'alert.created' });
  assert.deepEqual(old.events, []);
  old.stop();
  const replacement = fixture();
  await flush();
  replacement.sockets[0].message({ type: 'authenticated' });
  assert.equal(replacement.reconciliations(), 1);
  replacement.stop();
});

test('transient retries back off with jitter and stop on invalid authorization', async () => {
  let calls = 0;
  const runner = fixture({ requestTicket: async () => {
    const error = new Error('fixture failure');
    error.status = ++calls === 9 ? 401 : 429;
    throw error;
  } });
  await flush();
  const delays = [];
  for (let index = 0; index < 8; index++) { delays.push(runner.advance()); await flush(); }
  assert.deepEqual(delays, [750, 1500, 3000, 6000, 12000, 22500, 22500, 22500]);
  assert.equal(runner.statuses.at(-1), 'disconnected');
  assert.equal(runner.timers.size, 0);
});

test('rapid notifications coalesce and preserve one trailing refresh without overlap', async () => {
  let release;
  let calls = 0;
  const queue = createRefreshQueue(async () => {
    calls++;
    if (calls === 1) await new Promise((resolve) => { release = resolve; });
  }, 1);
  for (let index = 0; index < 20; index++) queue.request();
  await delay(10);
  assert.equal(calls, 1);
  for (let index = 0; index < 20; index++) queue.request();
  await delay(10);
  assert.equal(calls, 1);
  release();
  await delay(10);
  assert.equal(calls, 2);
  queue.stop();
  queue.request();
  await delay(10);
  assert.equal(calls, 2);
});
