const { PrismaClient } = require('@prisma/client');

const globalForPrisma = global;

const createPrismaClient = () => new PrismaClient();

const prisma = globalForPrisma.prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}

module.exports = prisma;
