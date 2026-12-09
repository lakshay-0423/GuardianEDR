const assert = require('node:assert/strict');
const { test } = require('node:test');
const { fixtureUrl } = require('./disposableDatabase');
const { assertIdentity, cleanupName } = require('./provisionFixtures');

test('encoded application database names cannot bypass URL comparison', () => {
  assert.throws(() => fixtureUrl('postgresql://guardian_fixture@127.0.0.1:55455/guardian_enrollment_test_one', [
    'postgresql://app@localhost:55455/guardian_enrollment_test_%6fne',
  ]), /matches a configured/);
});

test('provisioning refuses incorrect database identity or excessive PostgreSQL grants', () => {
  const expected = {
    name: 'guardian_fixture_control', owner: 'guardian_fixture', role: 'guardian_fixture',
    superuser: false, createRole: false, createDatabase: true, replication: false, bypassRls: false, otherRoles: false,
  };
  assert.doesNotThrow(() => assertIdentity(expected));
  for (const override of [{ name: 'ordinary' }, { role: 'postgres' }, { owner: 'postgres' }, { superuser: true },
    { createRole: true }, { createDatabase: false }, { replication: true }, { bypassRls: true }, { otherRoles: true }]) {
    assert.throws(() => assertIdentity({ ...expected, ...override }), /restricted role/);
  }
});

test('cleanup is limited to owned databases allocated in this invocation', () => {
  const name = 'guardian_enrollment_test_r4_' + 'f'.repeat(24);
  const owned = new Set([name]);
  assert.equal(cleanupName(owned, name, 'guardian_fixture'), `"${name}"`);
  for (const arguments_ of [[new Set(), name, 'guardian_fixture'], [owned, name, 'postgres'],
    [new Set(['ordinary']), 'ordinary', 'guardian_fixture']]) {
    assert.throws(() => cleanupName(...arguments_), /Unapproved/);
  }
});
