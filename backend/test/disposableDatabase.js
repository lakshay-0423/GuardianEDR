const { execFileSync } = require('node:child_process');
const { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { PrismaClient } = require('@prisma/client');
const { parse } = require('dotenv');

const root = path.resolve(__dirname, '..');
const schema = path.join(root, 'prisma', 'schema.prisma');
const migrationName = '20261208090000_secure_endpoint_enrollment';
const migrationFolders = new Set();
process.once('exit', () => {
  for (const folder of migrationFolders) {
    try { rmSync(folder, { recursive: true, force: true }); }
    catch { process.exitCode = 1; console.error('Fixture migration directory cleanup failed'); }
  }
});

const fixtureUrl = (value, ordinaryUrls, databasePattern = /^\/guardian_enrollment_test_[a-z0-9_]+$/) => {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('An explicit disposable PostgreSQL test URL is required');
  }
  if (
    url.protocol !== 'postgresql:'
    || !['127.0.0.1', '[::1]'].includes(url.hostname)
    || Number(url.port) < 1024 || url.port === '5432'
    || url.username !== 'guardian_fixture'
    || !databasePattern.test(url.pathname)
    || url.search || url.hash
  ) {
    throw new Error('Unsafe enrollment fixture URL. See the enrollment test setup documentation.');
  }
  for (const ordinary of ordinaryUrls.filter(Boolean)) {
    let configured;
    try {
      configured = new URL(ordinary);
    } catch {
      throw new Error('The configured application database URL could not be safety-checked');
    }
    const database = (candidate) => decodeURIComponent(candidate.pathname).toLowerCase();
    if (database(configured) === database(url) && (configured.port || '5432') === url.port) {
      throw new Error('Enrollment fixture matches a configured application database');
    }
  }
  return url;
};

const ordinaryDatabaseUrls = () => [
  process.env.DATABASE_URL,
  ...[path.join(root, '.env'), path.join(root, 'prisma', '.env'), path.join(root, '..', '.env')]
    .filter(existsSync).map((file) => parse(readFileSync(file)).DATABASE_URL),
];

const openFixtures = async (variables = [
  'GUARDIAN_ENROLLMENT_TEST_DATABASE_URL',
  'GUARDIAN_ENROLLMENT_UPGRADE_DATABASE_URL',
]) => {
  const ordinary = ordinaryDatabaseUrls();
  const urls = variables.map((variable) => fixtureUrl(process.env[variable], ordinary));
  if (new Set(urls.map((url) => url.pathname)).size !== urls.length) {
    throw new Error('Use distinct fixture databases');
  }

  for (const url of urls) {
    const client = new PrismaClient({ datasourceUrl: url.href });
    try {
      const [database] = await client.$queryRaw`
        SELECT datname AS name, current_user AS role, pg_get_userbyid(datdba) AS owner,
          EXISTS (
            SELECT 1 FROM pg_class c JOIN pg_namespace n ON c.relnamespace = n.oid
            WHERE n.nspname = 'public'
          ) AS populated
        FROM pg_database WHERE datname = current_database()
      `;
      if (database.name !== url.pathname.slice(1) || database.role !== 'guardian_fixture'
        || database.owner !== database.role || database.populated) {
        throw new Error('Enrollment tests require an empty disposable database owned by the fixture role');
      }
    } catch {
      throw new Error('Fixture database identity, ownership, emptiness or connectivity check failed');
    } finally {
      await client.$disconnect();
    }
  }
  return urls.map((url) => url.href);
};

const prismaMigrate = (action, url, schemaPath = schema) => {
  try {
    return execFileSync(process.execPath, [
      require.resolve('prisma/build/index.js'), 'migrate', action, '--schema', schemaPath,
    ], {
      cwd: root,
      env: { ...process.env, DATABASE_URL: url },
      encoding: 'utf8',
      timeout: 120000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const code = String(error.stderr).match(/Error: (P\d{4})/)?.[1];
    throw new Error(`Fixture migration ${action} failed (exit ${error.status}${code ? `, ${code}` : ''})`);
  }
};

const previousMigrationSchema = (beforeMigration = migrationName) => {
  const folder = mkdtempSync(path.join(tmpdir(), 'guardian-enrollment-migrations-'));
  migrationFolders.add(folder);
  const migrations = path.join(folder, 'migrations');
  const source = path.join(root, 'prisma', 'migrations');
  mkdirSync(migrations);
  cpSync(schema, path.join(folder, 'schema.prisma'));
  for (const name of readdirSync(source)) {
    if (name === 'migration_lock.toml' || name < beforeMigration) {
      cpSync(path.join(source, name), path.join(migrations, name), { recursive: true });
    }
  }
  return path.join(folder, 'schema.prisma');
};

module.exports = { fixtureUrl, openFixtures, ordinaryDatabaseUrls, previousMigrationSchema, prismaMigrate };
