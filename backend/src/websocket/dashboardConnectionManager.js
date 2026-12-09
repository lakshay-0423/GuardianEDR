const { WebSocket, WebSocketServer } = require('ws');
const { z } = require('zod');
const env = require('../config/env');
const logger = require('../config/logger');
const hasSecureTransport = require('../utils/secureTransport');
const sessions = require('../services/dashboardSession.service');
const { isRevoking, onSessionRevoked } = sessions;
const { registry, ticketPattern } = require('./tickets');

const authenticationMessage = z.object({
  type: z.literal('authenticate'),
  ticket: z.string().length(43).regex(ticketPattern),
}).strict();

const sendBounded = (socket, message, limit, disconnect) => {
  if (socket.readyState !== WebSocket.OPEN) return false;
  if (socket.bufferedAmount + Buffer.byteLength(message) > limit) {
    disconnect(1013, 'Connection overloaded');
    return false;
  }
  try {
    socket.send(message, (error) => { if (error) disconnect(1011, 'Delivery failed'); });
    return true;
  } catch {
    disconnect(1011, 'Delivery failed');
    return false;
  }
};

const createDashboardConnectionManager = (server) => {
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: env.WS_MAX_PAYLOAD_BYTES });
  const allowedOrigins = new Set(env.WS_ALLOWED_ORIGINS);
  const connections = new Map();
  let stopped = false;
  let sweeping = false;

  const closeConnection = (entry, code, reason) => {
    if (entry.closing) return;
    entry.closing = true;
    clearTimeout(entry.timer);
    entry.socket.close(code, reason);
  };
  const send = (entry, message) => sendBounded(entry.socket, message, env.WS_MAX_BUFFER_BYTES,
    (code, reason) => closeConnection(entry, code, reason));
  const eligible = (entry) => entry.identity && !entry.closing && entry.until > Date.now()
    && !isRevoking(entry.identity.sessionId);

  const upgrade = (request, socket, head) => {
    const reject = (status) => {
      socket.on('error', () => socket.destroy());
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    if (request.url !== '/ws') return reject('404 Not Found');
    if (!allowedOrigins.has(request.headers.origin) || !hasSecureTransport(request)) return reject('403 Forbidden');
    const pending = [...connections.values()].filter((entry) => !entry.identity).length;
    if (stopped || connections.size >= env.WS_CONNECTION_LIMIT || pending >= env.WS_PENDING_LIMIT) {
      return reject('429 Too Many Requests');
    }
    return sockets.handleUpgrade(request, socket, head, attach);
  };

  const attach = (socket) => {
    const entry = { socket, alive: true };
    connections.set(socket, entry);
    entry.timer = setTimeout(() => closeConnection(entry, 1008, 'Authentication timeout'), env.WS_AUTH_TIMEOUT_MS);
    socket.on('pong', () => { entry.alive = true; });
    socket.on('close', () => {
      clearTimeout(entry.timer);
      connections.delete(socket);
    });
    socket.on('error', () => {
      entry.closing = true;
      clearTimeout(entry.timer);
      // ws sends protocol close frames for receiver errors before emitting error.
      if (socket.readyState === WebSocket.OPEN) socket.terminate();
    });
    socket.on('message', async (buffer, binary) => {
      if (entry.closing) return;
      if (entry.identity || entry.authenticating || binary) return closeConnection(entry, 1008, 'Invalid message');
      entry.authenticating = true;
      try {
        let input;
        try { input = JSON.parse(buffer.toString()); } catch { return closeConnection(entry, 1008, 'Invalid message'); }
        const parsed = authenticationMessage.safeParse(input);
        const identity = parsed.success ? registry.consume(parsed.data.ticket) : undefined;
        if (!identity) return closeConnection(entry, 1008, 'Authentication rejected');
        const active = (await sessions.getActiveSessions([identity.sessionId])).get(identity.sessionId);
        if (stopped || entry.closing || socket.readyState !== WebSocket.OPEN) return;
        const now = Date.now();
        const until = Math.min(identity.authorizationUntil, active?.expiresAt.getTime() ?? 0, now + env.WS_MAX_AGE_SECONDS * 1000);
        if (active?.userId !== identity.userId || isRevoking(identity.sessionId)
          || identity.expiresAt <= now || until <= now) return closeConnection(entry, 1008, 'Authentication rejected');
        const userConnections = [...connections.values()].filter((other) => other.identity?.userId === identity.userId);
        if (userConnections.length >= env.WS_USER_CONNECTIONS) return closeConnection(entry, 1013, 'Connection limit');
        clearTimeout(entry.timer);
        entry.identity = { userId: identity.userId, sessionId: identity.sessionId };
        entry.until = until;
        entry.timer = setTimeout(() => closeConnection(entry, 4001, 'Authorization expired'), until - now);
        send(entry, '{"type":"authenticated"}');
      } catch {
        closeConnection(entry, 1011, 'Authentication unavailable');
      }
    });
  };

  const unsubscribe = onSessionRevoked((id) => {
    registry.invalidate(id);
    for (const entry of connections.values()) {
      if (entry.identity?.sessionId === id) closeConnection(entry, 4003, 'Session ended');
    }
  });
  const owners = () => [...new Set([...connections.values()].filter(eligible).map(({ identity }) => identity.userId))];
  const deliver = async (ownerId, message, refreshOwner) => {
    const candidates = [...connections.values()].filter((entry) => eligible(entry) && entry.identity.userId === ownerId);
    if (!candidates.length) return;
    const active = await sessions.getActiveSessions([...new Set(candidates.map(({ identity }) => identity.sessionId))]);
    if (await refreshOwner() !== ownerId || stopped) return;
    for (const entry of candidates) {
      const session = active.get(entry.identity.sessionId);
      if (eligible(entry) && session?.userId === ownerId && session.expiresAt.getTime() > Date.now()) send(entry, message);
    }
  };

  const ping = setInterval(async () => {
    registry.sweep();
    for (const entry of connections.values()) {
      if (entry.closing || !entry.identity) continue;
      if (!entry.alive) entry.socket.terminate();
      else {
        entry.alive = false;
        try { entry.socket.ping(undefined, undefined, (error) => { if (error) entry.socket.terminate(); }); }
        catch { entry.socket.terminate(); }
      }
    }
    if (sweeping || stopped) return;
    sweeping = true;
    const entries = [...connections.values()].filter(eligible);
    try {
      const active = await sessions.getActiveSessions([...new Set(entries.map(({ identity }) => identity.sessionId))]);
      for (const entry of entries) {
        if (!active.has(entry.identity.sessionId)) closeConnection(entry, 4003, 'Session ended');
      }
    } catch { logger.warn('Dashboard WebSocket session check unavailable'); }
    finally { sweeping = false; }
  }, env.WS_PING_INTERVAL_MS);

  server.on('upgrade', upgrade);
  const close = () => {
    if (stopped) return;
    stopped = true;
    server.off('upgrade', upgrade);
    unsubscribe();
    clearInterval(ping);
    registry.clear();
    for (const entry of connections.values()) {
      clearTimeout(entry.timer);
      entry.socket.terminate();
    }
    connections.clear();
    sockets.close();
  };
  return { close, owners, deliver, count: () => connections.size };
};

module.exports = createDashboardConnectionManager;
module.exports.sendBounded = sendBounded;
