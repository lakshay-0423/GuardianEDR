import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

let server, App, AuthContext, TopNavigation, FileEventCells;
before(async () => {
  server = await createServer({ server: { middlewareMode: true, watch: null, ws: false }, appType: 'custom' });
  ({ default: App } = await server.ssrLoadModule('/src/App.jsx'));
  ({ default: AuthContext } = await server.ssrLoadModule('/src/auth/context.js'));
  ({ default: TopNavigation } = await server.ssrLoadModule('/src/components/TopNavigation.jsx'));
  ({ default: FileEventCells } = await server.ssrLoadModule('/src/components/FileEventCells.jsx'));
});

test('file details render rename paths as text and distinguish zero from unavailable size', () => {
  const event = {
    id: 'fixture-event', producerEventId: 'fixture-producer', schemaVersion: 1, category: 'FILE', eventType: 'FILE_RENAMED',
    occurredAt: '2025-01-02T03:04:05Z', ingestedAt: '2025-01-02T03:04:07Z',
    payload: { fileName: 'fixture', path: '<em>new</em>', previousPath: 'C:/fixture/old', fileSizeBytes: 0 },
  };
  const html = renderToStaticMarkup(createElement(FileEventCells, { event }));
  assert.match(html, /Previous path C:\/fixture\/old/);
  assert.match(html, /New path &lt;em&gt;new&lt;\/em&gt;/);
  assert.doesNotMatch(html, /<em>/);
  assert.match(html, /0 bytes/);
  assert.match(html, /fixture-producer/);
  assert.match(html, /2025-01-02T03:04:07\.000Z/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(FileEventCells, {
    event: { ...event, eventType: 'FILE_DELETED', payload: { ...event.payload, fileSizeBytes: null } },
  })), /0 bytes/);
});
after(() => server?.close());

const renderApp = (auth) => {
  globalThis.window = { location: { pathname: '/events' } };
  try {
    return renderToStaticMarkup(createElement(AuthContext.Provider, { value: auth }, createElement(App)));
  } finally { delete globalThis.window; }
};

test('protected route renders the login form while signed out', () => {
  const html = renderApp({ isReady: true, isAuthenticated: false });
  assert.match(html, /Email address/);
  assert.match(html, /type="password"/);
  assert.match(html, />Sign in</);
  assert.doesNotMatch(html, /Endpoint event logs/);
});

test('session restoration renders loading and withholds protected content', () => {
  const html = renderApp({ isReady: false, isAuthenticated: false });
  assert.match(html, /Restoring your session/);
  assert.doesNotMatch(html, /Email address|Endpoint event logs/);
});

test('connection status distinguishes connecting, unavailable and authenticated views', () => {
  for (const [connectionStatus, text] of [['connecting', 'Connecting realtime'], ['disconnected', 'Realtime unavailable'], ['connected', 'Realtime connected']]) {
    const html = renderToStaticMarkup(createElement(TopNavigation, { connectionStatus, user: { email: 'fixture@example.test' } }));
    assert.ok(html.includes(text));
    assert.equal(html.includes('Realtime connected'), connectionStatus === 'connected');
  }
});
