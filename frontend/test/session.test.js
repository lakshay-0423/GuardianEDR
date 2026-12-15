import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import {
  activateStoredSession, apiRequest, clearStoredTokens, getStoredTokens, storeTokens, subscribeToSessionLoss,
} from '../src/api/client.js';

const key = 'guardian-edr.tokens';
const a = { accessToken: 'access-a', refreshToken: 'refresh-a' };
const b = { accessToken: 'access-b', refreshToken: 'refresh-b' };
const response = (body, status = 200) => Response.json(body, { status });

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

beforeEach(() => {
  const storage = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (name) => storage.get(name) ?? null,
      setItem: (name, value) => storage.set(name, value),
      removeItem: (name) => storage.delete(name),
    },
  });
  globalThis.window = new EventTarget();
  clearStoredTokens();
});

test('a delayed refresh cannot restore credentials after logout', async (context) => {
  storeTokens(a);
  const refreshing = deferred();
  const result = deferred();
  const fetch = context.mock.method(globalThis, 'fetch', async (path) => {
    if (path === '/api/auth/refresh') {
      refreshing.resolve();
      return result.promise;
    }
    return response({}, 401);
  });
  let sessionLost = 0;
  const unsubscribe = subscribeToSessionLoss(() => { sessionLost++; });
  try {
    const rejected = assert.rejects(apiRequest('/api/events'), { status: 401 });
    await refreshing.promise;
    clearStoredTokens();
    result.resolve(response({ data: { tokens: { accessToken: 'rotated-a', refreshToken: 'new-refresh-a' } } }));
    await rejected;
    assert.equal(fetch.mock.callCount(), 2);
    assert.equal(sessionLost, 1);
    assert.equal(getStoredTokens(), null);
    assert.equal(localStorage.getItem(key), null);
  } finally {
    unsubscribe();
  }
});

test('a late file-event response from the old account is discarded after a new login', async (context) => {
  storeTokens(a);
  const result = deferred();
  context.mock.method(globalThis, 'fetch', () => result.promise);
  const rejected = assert.rejects(apiRequest('/api/events?category=FILE'), { status: 401 });
  storeTokens(b);
  result.resolve(response({ data: { summary: { totalEndpoints: 3 } } }));
  await rejected;
  assert.equal(getStoredTokens().accessToken, b.accessToken);
});

test('a cancelled file-event request passes its signal to fetch and preserves the session', async (context) => {
  storeTokens(a);
  const controller = new AbortController();
  context.mock.method(globalThis, 'fetch', async (_, options) => {
    assert.equal(options.signal, controller.signal);
    throw new DOMException('Aborted', 'AbortError');
  });
  controller.abort();
  await assert.rejects(apiRequest('/api/events?category=FILE', { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(getStoredTokens().accessToken, a.accessToken);
});

test('switching accounts in another tab invalidates the old view without removing the new login', () => {
  storeTokens(a);
  let sessionLost = 0;
  const unsubscribe = subscribeToSessionLoss(() => { sessionLost++; });
  try {
    localStorage.setItem(key, JSON.stringify({ ...b, sessionId: 'other-session' }));
    assert.equal(getStoredTokens(), null);
    const event = Object.assign(new Event('storage'), { key });
    window.dispatchEvent(event);
    assert.equal(sessionLost, 1);
    assert.equal(JSON.parse(localStorage.getItem(key)).accessToken, b.accessToken);
  } finally {
    unsubscribe();
  }
});

test('concurrent 401 responses share a refresh within the same active session', async (context) => {
  localStorage.setItem(key, JSON.stringify(a));
  const session = activateStoredSession();
  assert.ok(session.sessionId);
  const rotated = { accessToken: 'rotated-a', refreshToken: 'new-refresh-a' };
  let refreshes = 0;
  context.mock.method(globalThis, 'fetch', async (path, options) => {
    if (path === '/api/auth/refresh') {
      refreshes++;
      assert.equal(JSON.parse(options.body).refreshToken, a.refreshToken);
      return response({ data: { tokens: rotated } });
    }
    return options.headers.get('authorization') === `Bearer ${rotated.accessToken}`
      ? response({ success: true })
      : response({}, 401);
  });
  await Promise.all([apiRequest('/api/events'), apiRequest('/api/endpoints')]);
  assert.equal(refreshes, 1);
  assert.deepEqual(getStoredTokens(), { ...rotated, sessionId: session.sessionId });
});

test('a failed refresh for an old session cannot clear a newer session', async (context) => {
  storeTokens(a);
  const refreshing = deferred();
  const result = deferred();
  context.mock.method(globalThis, 'fetch', async (path) => {
    if (path === '/api/auth/refresh') {
      refreshing.resolve();
      return result.promise;
    }
    return response({}, 401);
  });
  const rejected = assert.rejects(apiRequest('/api/events'), { status: 401 });
  await refreshing.promise;
  storeTokens(b);
  result.resolve(response({}, 401));
  await rejected;
  assert.equal(getStoredTokens().accessToken, b.accessToken);
});
