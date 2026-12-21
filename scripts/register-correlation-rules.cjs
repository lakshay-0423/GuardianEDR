const { PrismaClient } = require('../backend/node_modules/@prisma/client');
const { buildCrossFamilyRule, registerCrossFamilyRule, patterns } =
  require('../backend/src/services/crossFamilyCorrelationRules');

const run = async ([operation, pattern, ...extra]) => {
  if (operation === '--list' && !pattern && !extra.length) {
    console.log(JSON.stringify(patterns.map(buildCrossFamilyRule), null, 2));
    return;
  }
  if (operation !== '--register' || !patterns.includes(pattern) || extra.length || !process.env.DATABASE_URL) {
    throw new Error('Use --list or --register <listed-pattern> with an explicit DATABASE_URL');
  }
  const database = new PrismaClient();
  try {
    const { id, version } = await registerCrossFamilyRule(database, pattern);
    console.log(JSON.stringify({ id, version, key: buildCrossFamilyRule(pattern).key }));
  } finally {
    await database.$disconnect();
  }
};

run(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof RangeError ? error.message : 'Correlation registration failed. Check arguments and database configuration.');
  process.exitCode = 1;
});
