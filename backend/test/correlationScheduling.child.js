const db = require('../src/config/prisma');
const queue = require('../src/services/correlationQueue.service');
const { evaluateJob } = require('../src/services/correlationWorker.service');

const run = async () => {
  const [stage] = process.argv.slice(2);
  const [job] = await queue.claim(db, 1, 1800);
  if (!job) throw new Error('Fixture could not claim a job');
  if (stage === 'claim') return { job };
  const plan = await evaluateJob(db, job);
  if (stage === 'evaluation') return { job, plan };
  if (stage === 'commit') return { job, plan, status: await queue.complete(db, job, plan) };
  throw new Error('Unknown fixture checkpoint');
};

process.on('message', async (message) => {
  if (message === 'stop') { await db.$disconnect(); process.disconnect(); }
});
run().then((result) => process.send(result)).catch(async () => {
  await db.$disconnect();
  process.exit(1);
});
