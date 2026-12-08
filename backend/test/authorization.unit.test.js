const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { getDashboardEndpointFilter } = require('../src/services/endpointAccess.service');

test('ownership is a required conjunct even when extra filters contain a different owner', () => {
  const ownerId = randomUUID();
  const foreignOwner = randomUUID();
  const filters = { id: randomUUID(), ownerId: foreignOwner };
  assert.deepEqual(getDashboardEndpointFilter(ownerId, filters), { AND: [{ ownerId }, filters] });
  assert.deepEqual(getDashboardEndpointFilter(ownerId, { ownerId: null }), {
    AND: [{ ownerId }, { ownerId: null }],
  });
});

test('invalid identities fail before a Prisma predicate can be built', () => {
  for (const identity of [undefined, null, '', [], {}, { id: randomUUID() }, 'invalid', 42]) {
    assert.throws(() => getDashboardEndpointFilter(identity), { statusCode: 401 });
  }
});
