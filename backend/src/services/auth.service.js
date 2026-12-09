const bcrypt = require('bcrypt');
const { Prisma } = require('@prisma/client');

const env = require('../config/env');
const prisma = require('../config/prisma');
const HttpError = require('../utils/httpError');
const { requireDashboardUserId } = require('../utils/dashboardIdentity');
const { invalidSession, isRevoking, lockSession, revokeSession } = require('./dashboardSession.service');
const {
  getRefreshTokenExpiry,
  hashToken,
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} = require('../utils/authTokens');

const publicUserFields = {
  id: true,
  email: true,
  createdAt: true,
  updatedAt: true,
};

const authenticateRefreshToken = (refreshToken) => {
  try {
    const payload = verifyRefreshToken(refreshToken);

    if (payload.type !== 'refresh' || typeof payload.sub !== 'string') {
      throw new Error('Invalid refresh token payload');
    }

    requireDashboardUserId(payload.sub);
    requireDashboardUserId(payload.sid);
    return payload;
  } catch {
    throw new HttpError(401, 'Invalid or expired refresh token');
  }
};

const createTokenPair = async ({ id: sessionId, userId, expiresAt }, database) => {
  const accessToken = signAccessToken(userId, sessionId);
  const refreshToken = signRefreshToken(userId, sessionId);

  await database.refreshToken.create({
    data: {
      userId,
      sessionId,
      tokenHash: hashToken(refreshToken),
      expiresAt,
    },
  });

  return { accessToken, refreshToken };
};

const createSession = async (userId, database) => {
  const session = await database.dashboardSession.create({ data: { userId, expiresAt: getRefreshTokenExpiry() } });
  return createTokenPair(session, database);
};

const register = async ({ email, password }) => {
  const passwordHash = await bcrypt.hash(password, env.BCRYPT_SALT_ROUNDS);

  try {
    return await prisma.$transaction(async (transaction) => {
      const user = await transaction.user.create({
        data: { email, passwordHash },
        select: publicUserFields,
      });

      const tokens = await createSession(user.id, transaction);
      return { user, tokens };
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new HttpError(409, 'A user with this email already exists');
    }

    throw error;
  }
};

const login = async ({ email, password }) => {
  const user = await prisma.user.findUnique({
    where: { email },
    select: {
      ...publicUserFields,
      passwordHash: true,
    },
  });

  const isPasswordValid = user
    ? await bcrypt.compare(password, user.passwordHash)
    : false;

  if (!isPasswordValid) {
    throw new HttpError(401, 'Invalid email or password');
  }

  const { passwordHash, ...publicUser } = user;
  const tokens = await prisma.$transaction((transaction) => createSession(user.id, transaction));

  return { user: publicUser, tokens };
};

const refresh = async (refreshToken) => {
  const payload = authenticateRefreshToken(refreshToken);
  const tokenHash = hashToken(refreshToken);

  return prisma.$transaction(async (transaction) => {
    const session = await lockSession(transaction, payload.sid, payload.sub);
    const currentTime = new Date();
    if (!session || session.revokedAt || session.expiresAt <= currentTime || isRevoking(payload.sid)) {
      throw invalidSession();
    }
    const revocation = await transaction.refreshToken.updateMany({
      where: {
        tokenHash,
        sessionId: session.id,
        userId: session.userId,
        revokedAt: null,
        expiresAt: { gt: currentTime },
      },
      data: { revokedAt: currentTime },
    });

    if (revocation.count !== 1) {
      throw new HttpError(401, 'Invalid or expired refresh token');
    }

    return createTokenPair(session, transaction);
  });
};

const logout = async (refreshToken) => {
  let payload;
  try { payload = authenticateRefreshToken(refreshToken); } catch { return; }
  const match = await prisma.refreshToken.findFirst({
    where: { tokenHash: hashToken(refreshToken), sessionId: payload.sid, userId: payload.sub },
    select: { id: true },
  });
  if (match) await revokeSession(payload.sid, payload.sub);
};

const getCurrentUser = async (userId) => {
  const user = await prisma.user.findUnique({
    where: { id: requireDashboardUserId(userId) },
    select: publicUserFields,
  });

  if (!user) {
    throw new HttpError(401, 'Authentication is no longer valid');
  }

  return user;
};

module.exports = {
  getCurrentUser,
  login,
  logout,
  refresh,
  register,
};
