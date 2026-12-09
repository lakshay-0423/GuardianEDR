const { randomBytes } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { fixtureUrl, ordinaryDatabaseUrls } = require('./disposableDatabase');

const generatedName = /^guardian_enrollment_test_r4_[a-f0-9]{24}$/;

const assertIdentity = ({ name, owner, role, superuser, createRole, createDatabase, replication, bypassRls, otherRoles } = {}) => {
  if (name !== 'guardian_fixture_control' || owner !== 'guardian_fixture' || role !== owner
    || superuser !== false || createRole !== false || createDatabase !== true
    || replication !== false || bypassRls !== false || otherRoles !== false) {
    throw new Error('Fixture control database identity or restricted role check failed');
  }
};

const cleanupName = (allocated, name, owner) => {
  if (!generatedName.test(name) || !allocated.has(name) || owner !== 'guardian_fixture') {
    throw new Error('Unapproved fixture cleanup target');
  }
  return `"${name}"`;
};

const provisionFixtures = async (variables, run) => {
  const ordinary = ordinaryDatabaseUrls();
  const control = fixtureUrl(process.env.GUARDIAN_TEST_CONTROL_URL, ordinary, /^\/guardian_fixture_control$/);
  const db = new PrismaClient({ datasourceUrl: control.href });
  const allocated = new Set();
  try {
    let identity;
    try {
      [identity] = await db.$queryRaw`
        SELECT current_database() AS name, current_user AS role, pg_get_userbyid(d.datdba) AS owner,
          r.rolsuper AS superuser, r.rolcreaterole AS "createRole", r.rolcreatedb AS "createDatabase",
          r.rolreplication AS replication, r.rolbypassrls AS "bypassRls",
          EXISTS (SELECT 1 FROM pg_auth_members WHERE member = r.oid) AS "otherRoles"
        FROM pg_database d JOIN pg_roles r ON r.rolname = current_user WHERE d.datname = current_database()
      `;
    } catch { throw new Error('Cannot verify fixture control database'); }
    assertIdentity(identity);
    const environment = {};
    for (const variable of variables) {
      const name = `guardian_enrollment_test_r4_${randomBytes(12).toString('hex')}`;
      const url = new URL(control);
      url.pathname = `/${name}`;
      fixtureUrl(url.href, ordinary);
      try { await db.$executeRawUnsafe(`CREATE DATABASE "${name}" TEMPLATE template0`); }
      catch { throw new Error('Could not create a disposable database'); }
      allocated.add(name);
      environment[variable] = url.href;
    }
    return await run(environment);
  } finally {
    try {
      for (const name of allocated) {
        try {
          const [identity] = await db.$queryRaw`SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = ${name}`;
          const identifier = cleanupName(allocated, name, identity?.owner);
          await db.$executeRawUnsafe(`DROP DATABASE ${identifier}`);
        } catch { process.exitCode = 1; console.error(`Fixture cleanup failed for ${name}`); }
      }
    } finally { await db.$disconnect(); }
  }
};

module.exports = { assertIdentity, cleanupName, provisionFixtures };
