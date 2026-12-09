const HttpError = require('../utils/httpError');
const logger = require('../config/logger');

const pendingRevocations = new Map();
const listeners = new Set();
const isRevoking = (id) => pendingRevocations.has(id);
const invalidSession = () => new HttpError(401, 'Dashboard session is no longer valid');

const getActiveSessions = async (ids) => {
  if (ids.length === 0) return new Map();
  const prisma = require('../config/prisma');
  const rows = await prisma.dashboardSession.findMany({
    where: { id: { in: ids }, revokedAt: null, expiresAt: { gt: new Date() } },
    select: { id: true, userId: true, expiresAt: true },
  });
  return new Map(rows.filter(({ id }) => !isRevoking(id)).map((row) => [row.id, row]));
};

const requireActiveSession = async (sessionId, userId) => {
  const session = (await getActiveSessions([sessionId])).get(sessionId);
  if (session?.userId !== userId || session.expiresAt.getTime() <= Date.now()) throw invalidSession();
  return session;
};

const lockSession = async (database, id, userId) => {
  const [session] = await database.$queryRaw`
    SELECT "id", "userId", "expiresAt", "revokedAt" FROM "DashboardSession"
    WHERE "id" = ${id}::uuid AND "userId" = ${userId}::uuid FOR UPDATE
  `;
  return session;
};

const revokeSession = async (id, userId) => {
  const prisma = require('../config/prisma');
  pendingRevocations.set(id, (pendingRevocations.get(id) ?? 0) + 1);
  try {
    await prisma.$transaction(async (transaction) => {
      const session = await lockSession(transaction, id, userId);
      if (!session) throw invalidSession();
      const revokedAt = new Date();
      if (!session.revokedAt) await transaction.dashboardSession.update({ where: { id }, data: { revokedAt } });
      await transaction.refreshToken.updateMany({ where: { sessionId: id, revokedAt: null }, data: { revokedAt } });
    });
    for (const notify of listeners) {
      try { notify(id); } catch { logger.warn('Dashboard session invalidation callback failed'); }
    }
  } finally {
    const remaining = pendingRevocations.get(id) - 1;
    if (remaining) pendingRevocations.set(id, remaining);
    else pendingRevocations.delete(id);
  }
};

const onSessionRevoked = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

module.exports = { getActiveSessions, invalidSession, isRevoking, lockSession, onSessionRevoked, requireActiveSession, revokeSession };
