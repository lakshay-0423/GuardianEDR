const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { digestEnrollmentToken, generateEnrollmentToken } = require('../src/utils/enrollmentTokens');
const { enrollmentTokenSchema, createEnrollmentTokenSchema } = require('../src/validations/enrollment.validation');
const { fixtureUrl } = require('./disposableDatabase');

test('enrollment token format and stored digest match the transport secret', () => {
  const first = generateEnrollmentToken();
  const second = generateEnrollmentToken();
  assert.notEqual(first, second);
  assert.equal(Buffer.from(first, 'base64url').length, 32);
  assert.equal(enrollmentTokenSchema.safeParse(first).success, true);
  assert.equal(enrollmentTokenSchema.safeParse(first + '\n').success, false);
  assert.equal(enrollmentTokenSchema.safeParse(first.slice(0, -1) + 'B').success, false);
  assert.equal(digestEnrollmentToken(first), createHash('sha256').update(first).digest('hex'));
});

test('management input only accepts bounded expiration and label', () => {
  assert.equal(createEnrollmentTokenSchema.parse({}).expiresInMinutes, 15);
  for (const expiresInMinutes of [1, 1440]) {
    assert.equal(createEnrollmentTokenSchema.safeParse({ expiresInMinutes }).success, true);
  }
  for (const body of [{ expiresInMinutes: 0 }, { expiresInMinutes: 1441 }, { expiresInMinutes: '15' },
    { label: 'a'.repeat(81) }, { ownerId: 'unexpected' }]) {
    assert.equal(createEnrollmentTokenSchema.safeParse(body).success, false);
  }
});

test('database guard rejects missing, remote, ordinary and schema-overridden URLs', () => {
  const good = 'postgresql://guardian_fixture@127.0.0.1:55455/guardian_enrollment_test_unit';
  assert.equal(fixtureUrl(good, []).href, good);
  for (const url of [undefined, good.replace('127.0.0.1', 'example.test'), good.replace('55455', '5432'),
    good.replace('guardian_enrollment_test_unit', 'guardian_edr'), good + '?schema=other']) {
    assert.throws(() => fixtureUrl(url, []));
  }
  assert.throws(() => fixtureUrl(good, [good.replace('guardian_fixture', 'admin')]));
});
