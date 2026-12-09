const { createHash, randomBytes } = require('node:crypto');
const env = require('../config/env');
const HttpError = require('../utils/httpError');
const { invalidSession, isRevoking } = require('../services/dashboardSession.service');

const ticketPattern = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const digest = (ticket) => createHash('sha256').update(ticket).digest('hex');

const createRegistry = ({ now = Date.now, seconds, capacity, perUser, perMinute }) => {
  const tickets = new Map();
  const rates = new Map();
  const sweep = () => {
    const time = now();
    for (const [key, ticket] of tickets) if (ticket.expiresAt <= time) tickets.delete(key);
    for (const [userId, rate] of rates) if (rate.until <= time) rates.delete(userId);
  };
  const issue = ({ userId, sessionId, accessExpiresAt, sessionExpiresAt }) => {
    sweep();
    const time = now();
    const authorizationUntil = Math.min(accessExpiresAt, sessionExpiresAt);
    if (authorizationUntil <= time || isRevoking(sessionId)) throw invalidSession();
    const rate = rates.get(userId);
    if (tickets.size >= capacity || (!rate && rates.size >= capacity)
      || rate?.count >= perMinute || [...tickets.values()].filter((item) => item.userId === userId).length >= perUser) {
      throw new HttpError(429, 'Connection ticket limit reached');
    }
    rates.set(userId, { until: rate?.until ?? time + 60_000, count: (rate?.count ?? 0) + 1 });
    const raw = randomBytes(32).toString('base64url');
    const expiresAt = Math.min(time + seconds * 1000, authorizationUntil);
    tickets.set(digest(raw), { userId, sessionId, authorizationUntil, expiresAt });
    return { ticket: raw, expiresAt: new Date(expiresAt) };
  };
  const consume = (raw) => {
    const key = digest(raw);
    const record = tickets.get(key);
    tickets.delete(key);
    if (record && record.expiresAt > now() && !isRevoking(record.sessionId)) return record;
    return undefined;
  };
  const invalidate = (sessionId) => {
    for (const [key, record] of tickets) if (record.sessionId === sessionId) tickets.delete(key);
  };
  const clear = () => { tickets.clear(); rates.clear(); };
  return { issue, consume, invalidate, sweep, clear, size: () => tickets.size };
};

const registry = createRegistry({
  seconds: env.WS_TICKET_SECONDS, capacity: env.WS_TICKET_LIMIT,
  perUser: env.WS_USER_TICKETS, perMinute: env.WS_TICKETS_PER_MINUTE,
});

module.exports = { createRegistry, registry, ticketPattern };
