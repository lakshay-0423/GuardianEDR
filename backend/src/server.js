require('dotenv').config();

const app = require('./app');
const env = require('./config/env');
const logger = require('./config/logger');
const { initializeWebSocketServer } = require('./websocket');
const prisma = require('./config/prisma');
const { startDetectionWorker, configFromEnv } = require('./services/detectionWorker.service');
const correlation = require('./services/correlationWorker.service');

const server = app.listen(env.PORT, () => {
  logger.info('Guardian EDR backend started', {
    environment: env.NODE_ENV,
    port: env.PORT,
  });
});

const webSocketServer = initializeWebSocketServer(server);
const detectionWorker = startDetectionWorker({ db: prisma, logger, config: configFromEnv(env) });
const correlationWorker = correlation.startCorrelationWorker({ db: prisma, logger, config: correlation.configFromEnv(env) });

let shuttingDown = false;
const shutdown = (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('Shutdown signal received', { signal });
  const draining = Promise.all([detectionWorker.stop(), correlationWorker.stop()]);
  webSocketServer.close();
  const deadline = setTimeout(() => {
    logger.warn('Backend shutdown deadline exceeded');
    process.exit(1);
  }, 5000).unref();
  server.close(async (error) => {
    if (error) {
      logger.error('Error while shutting down server', { message: error.message });
      process.exit(1);
    }

    try {
      await draining;
      await prisma.$disconnect();
      clearTimeout(deadline);
      process.exit(0);
    } catch {
      logger.error('Backend cleanup failed');
      process.exit(1);
    }
  });
};

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
