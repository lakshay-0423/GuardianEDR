const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { WebSocket } = require('ws');
process.env.JWT_SECRET ??= randomUUID() + randomUUID();
const { createRegistry, ticketPattern } = require('../src/websocket/tickets');
const { sendBounded } = require('../src/websocket/dashboardConnectionManager');

test('tickets are single use, expire at the earlier boundary and can be swept or invalidated', () => {
  let time = 1000;
  const registry = createRegistry({ now: () => time, seconds: 30, capacity: 4, perUser: 2, perMinute: 10 });
  const identity = { userId: 'user', sessionId: 'session', accessExpiresAt: 4500, sessionExpiresAt: 5000 };
  const first = registry.issue(identity);
  const second = registry.issue(identity);
  assert.match(first.ticket, ticketPattern);
  assert.equal(Buffer.from(first.ticket, 'base64url').length, 32);
  assert.notEqual(first.ticket, second.ticket);
  assert.equal(first.expiresAt.getTime(), 4500);
  assert.equal(registry.consume(first.ticket).sessionId, 'session');
  assert.equal(registry.consume(first.ticket), undefined);
  registry.invalidate('session');
  assert.equal(registry.consume(second.ticket), undefined);
  const expired = registry.issue(identity);
  time = 4500;
  registry.sweep();
  assert.equal(registry.size(), 0);
  assert.equal(registry.consume(expired.ticket), undefined);
  const session = registry.issue({ ...identity, accessExpiresAt: 50_000 });
  assert.equal(session.expiresAt.getTime(), 5000);
});

test('ticket registry bounds active tickets, issuance rate and rate-tracking capacity', () => {
  let time = 0;
  const registry = createRegistry({ now: () => time, seconds: 30, capacity: 2, perUser: 1, perMinute: 2 });
  const issue = (userId) => registry.issue({ userId, sessionId: userId, accessExpiresAt: 200_000, sessionExpiresAt: 200_000 });
  const first = issue('one');
  assert.throws(() => issue('one'), { statusCode: 429 });
  const second = issue('two');
  assert.throws(() => issue('three'), { statusCode: 429 });
  registry.consume(first.ticket);
  registry.consume(second.ticket);
  registry.consume(issue('one').ticket);
  assert.throws(() => issue('one'), { statusCode: 429 });
  assert.throws(() => issue('three'), { statusCode: 429 });
  time = 60_000;
  assert.ok(issue('three').ticket);
});

test('backpressure and both send error paths disconnect without queueing unbounded messages', () => {
  const codes = [];
  const disconnect = (code) => codes.push(code);
  const socket = { readyState: WebSocket.OPEN, bufferedAmount: 9, send: () => assert.fail('must not send') };
  assert.equal(sendBounded(socket, 'ab', 10, disconnect), false);
  socket.bufferedAmount = 0;
  socket.send = () => { throw new Error('fixture'); };
  assert.equal(sendBounded(socket, 'ab', 10, disconnect), false);
  socket.send = (message, callback) => callback(new Error('fixture'));
  sendBounded(socket, 'ab', 10, disconnect);
  socket.send = (message, callback) => { assert.equal(message, 'ab'); callback(); };
  assert.equal(sendBounded(socket, 'ab', 10, disconnect), true);
  assert.deepEqual(codes, [1013, 1011, 1011]);
});
