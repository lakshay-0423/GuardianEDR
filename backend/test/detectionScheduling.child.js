const { loopbackServer, closeHttp } = require('./httpFixture');
const db = require('../src/config/prisma');
const env = require('../src/config/env');
const queue = require('../src/services/detectionQueue.service');
const { startDetectionWorker, configFromEnv, evaluateJob } = require('../src/services/detectionWorker.service');

const run = async () => {
  const mode = process.argv[2];
  let server;
  let worker;
  const config = configFromEnv(env);
  process.on('message', async (message) => {
    if (message !== 'stop') return;
    try {
      await worker?.stop();
      await closeHttp(server);
      await db.$disconnect();
      if (mode === 'worker') {
        process.send({ usage: { cpu: process.cpuUsage(), rssBytes: process.memoryUsage().rss } }, () => process.disconnect());
      } else process.disconnect();
    } catch {
      process.exit(1);
    }
  });
  if (mode === 'http') {
    const listener = await loopbackServer(require('../src/app'));
    server = listener.server;
    process.send({ base: listener.base });
  } else if (mode === 'worker') {
    const logger = { info() {}, debug() {}, warn: () => process.send?.({ warning: true }) };
    worker = startDetectionWorker({ db, logger, config });
    process.send({ ready: true });
  } else {
    const [job] = await queue.claim(db, 1, config.leaseMs);
    if (!job) throw new Error('No crash fixture job available');
    if (mode === 'claimed') return process.send({ job });
    const plan = await evaluateJob(db, job);
    if (plan.failure) throw new Error('Invalid crash fixture plan');
    if (mode === 'evaluated') return process.send({ job, matches: plan.matches.length });
    const state = await queue.complete(db, job, plan);
    process.send({ job, state });
  }
};

run().catch(() => process.exit(1));
