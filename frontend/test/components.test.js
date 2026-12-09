import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

let server, App, AuthContext, TopNavigation;
before(async () => {
  server = await createServer({ server: { middlewareMode: true, watch: null, ws: false }, appType: 'custom' });
  ({ default: App } = await server.ssrLoadModule('/src/App.jsx'));
  ({ default: AuthContext } = await server.ssrLoadModule('/src/auth/context.js'));
  ({ default: TopNavigation } = await server.ssrLoadModule('/src/components/TopNavigation.jsx'));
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
