import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

let server, App, AuthContext, TopNavigation, FileEventCells, NetworkEventCells, SecurityEventCells;
before(async () => {
  server = await createServer({ server: { middlewareMode: true, watch: null, ws: false }, appType: 'custom' });
  ({ default: App } = await server.ssrLoadModule('/src/App.jsx'));
  ({ default: AuthContext } = await server.ssrLoadModule('/src/auth/context.js'));
  ({ default: TopNavigation } = await server.ssrLoadModule('/src/components/TopNavigation.jsx'));
  ({ default: FileEventCells } = await server.ssrLoadModule('/src/components/FileEventCells.jsx'));
  ({ default: NetworkEventCells } = await server.ssrLoadModule('/src/components/NetworkEventCells.jsx'));
  ({ default: SecurityEventCells } = await server.ssrLoadModule('/src/components/SecurityEventCells.jsx'));
});

test('Security rows render audit metadata, UTC times and long record IDs without executing markup', () => {
  const html = renderToStaticMarkup(createElement(SecurityEventCells, { event: {
    id: 'synthetic-db-id', producerEventId: 'synthetic-producer-id', category: 'WINDOWS_SECURITY',
    occurredAt: '2025-01-02T03:04:05Z', ingestedAt: '2025-01-02T03:04:07Z',
    payload: { eventId: 4688, eventVersion: 0, recordId: '18446744073709551615', processId: 42,
      processName: '<fixture data-x>', parentProcessId: 12, parentProcessName: null, observedAt: '2025-01-02T03:04:06Z' },
  } }));
  for (const value of ['4688', 'Version 0', 'PID 42', 'PID 12', 'Unavailable', '18446744073709551615',
    '&lt;fixture data-x&gt;', '2025-01-02T03:04:05.000Z', '2025-01-02T03:04:06.000Z', '2025-01-02T03:04:07.000Z'])
    assert.ok(html.includes(value), value);
  assert.doesNotMatch(html, /<fixture|href=/);
});

test('network rows show address families, observation semantics and escaped normalized details', () => {
  const render = (payload) => renderToStaticMarkup(createElement(NetworkEventCells, {
    event: { id: 'db-event', producerEventId: 'producer-event', schemaVersion: 1, category: 'NETWORK',
      eventType: 'NETWORK_CONNECTION_OBSERVED', source: 'windows.network',
      occurredAt: '2025-01-02T03:04:05Z', ingestedAt: '2025-01-02T03:04:07Z', payload },
  }));
  const udp = render({ protocol: 'UDP', observationKind: 'UDP_ENDPOINT', addressFamily: 'IPv6',
    localAddress: 'fe80::1%12', localPort: 0, processName: '<em>fixture</em>' });
  for (const expected of ['UDP endpoint observed', '[fe80::1%12]:0', 'Unknown', 'Unavailable',
    '&lt;em&gt;fixture&lt;/em&gt;', 'producer-event', '2025-01-02T03:04:07.000Z'])
    assert.ok(udp.includes(expected), expected);
  assert.doesNotMatch(udp, /<em>|href=/);
  const tcp = render({ protocol: 'TCP', observationKind: 'TCP_CONNECTION', localAddress: '127.0.0.1',
    localPort: 123, remoteAddress: '127.0.0.2', remotePort: 456, state: 'Established' });
  assert.match(tcp, /TCP connection observed/);
  assert.match(tcp, /127\.0\.0\.2:456/);
  assert.match(tcp, /Established/);
  assert.match(render({ observationKind: 'TCP_LISTENER', localAddress: '0.0.0.0', localPort: 443 }), /0\.0\.0\.0:443/);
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

const renderApp = (auth, pathname = '/events') => {
  globalThis.window = { location: { pathname } };
  try {
    return renderToStaticMarkup(createElement(AuthContext.Provider, { value: auth }, createElement(App)));
  } finally { delete globalThis.window; }
};

test('network route requires authentication and initially renders its own loading and filters', () => {
  const path = '/events/network';
  const signedOut = renderApp({ isReady: true, isAuthenticated: false }, path);
  assert.match(signedOut, /Sign in/);
  assert.doesNotMatch(signedOut, /Endpoint network observations/);
  const signedIn = renderApp({ isReady: true, isAuthenticated: true, user: { id: 'fixture', email: 'fixture@example.test' } }, path);
  assert.match(signedIn, /Endpoint network observations/);
  assert.match(signedIn, /Loading event logs/);
  assert.match(signedIn, /Observation type/);
  assert.match(signedIn, /Transport/);
  assert.match(signedIn, /aria-current="page"[^>]*>\s*Network events/);
});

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
