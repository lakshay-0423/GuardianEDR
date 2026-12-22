const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { request } = require('../src/validations/response.validation');
const { recordRequest } = require('../src/services/responseRequest.service');

const input = (endpointId) => ({
  endpointId, requestId: randomUUID(), action: 'DIAGNOSTICS', schemaVersion: 1,
  parameters: { profile: 'HEALTH' }, expiresAt: new Date(Date.now() + 300000).toISOString(),
});

module.exports = (fixture) => {
  test('response tables start empty and only bounded health requests parse', async () => {
    const { db, endpoint } = fixture();
    for (const name of ['Request', 'Authorization', 'Command', 'ExecutionAttempt', 'Result', 'Activity']) {
      assert.equal(await db['response' + name].count(), 0);
    }
    const valid = input(endpoint.id);
    assert.ok(request.safeParse(valid).success);
    for (const patch of [{ action: 'SHELL' }, { action: 'CONTAIN' }, { schemaVersion: 2 }, { ownerId: randomUUID() },
      { endpointId: 'bad' }, { requestId: 'bad' }, { parameters: { profile: 'HEALTH', script: 'x' } },
      { parameters: { path: 'fixture' } }, { parameters: { profile: 'x'.repeat(10000) } }]) {
      assert.equal(request.safeParse({ ...valid, ...patch }).success, false);
    }
  });

  test('response replay, ownership, immutable provenance and uncertain result reconciliation', async () => {
    const { db, owner, foreign, endpoint, foreignEndpoint, orphan } = fixture();
    const intent = input(endpoint.id);
    const submit = (value) => recordRequest(db, owner.id, value);
    const [row, replay] = await Promise.all([submit(intent), submit(intent)]);
    assert.equal(row.id, replay.id);
    assert.match(row.fingerprint, /^[a-f0-9]{64}$/);
    await assert.rejects(submit({ ...intent, expiresAt: new Date(Date.now() + 200000).toISOString() }), /conflict/);
    for (const target of [foreignEndpoint, orphan]) {
      await assert.rejects(submit(input(target.id)), /not found/);
      await assert.rejects(db.responseRequest.create({ data: { ...input(target.id), actorId: owner.id,
        ownerId: owner.id, fingerprint: '' } }), { code: 'P2003' });
    }
    const where = { id: row.id };
    const move = (state) => db.responseRequest.update({ where, data: { state, revision: { increment: 1 } } });
    await assert.rejects(move('STARTED'));
    await assert.rejects(move('EXPIRED'));
    await move('AWAITING_AUTHORIZATION');
    const grant = { requestId: row.id, actorId: owner.id, expiresAt: row.expiresAt };
    await assert.rejects(db.responseAuthorization.create({ data: { ...grant, actorId: foreign.id } }));
    await assert.rejects(db.responseAuthorization.create({ data: { ...grant, expiresAt: new Date(0) } }));
    const authorization = await db.responseAuthorization.create({ data: grant });
    const command = await db.responseCommand.create({ data: { authorizationId: authorization.id, expiresAt: row.expiresAt } });
    await assert.rejects(db.responseRequest.update({ where, data: { parameters: {}, revision: 4, state: 'CANCELED' } }));
    await assert.rejects(db.responseCommand.update({ where: { id: command.id }, data: { expiresAt: new Date() } }));
    const attempt = await db.responseExecutionAttempt.create({ data: { commandId: command.id } });
    const result = (outcome, verified) => db.responseResult.create({ data: { attemptId: attempt.id, outcome, verified } });
    await assert.rejects(result('SUCCEEDED', true));
    await move('STARTED');
    await assert.rejects(move('CANCELED'));
    await assert.rejects(result('SUCCEEDED', false));
    await result('UNKNOWN', false);
    await result('SUCCEEDED', true);
    await assert.rejects(result('FAILED', true));
    const history = await db.responseActivity.findMany({ where: { requestId: row.id }, orderBy: { revision: 'asc' } });
    assert.deepEqual(history.map((a) => a.state), ['CREATED', 'AWAITING_AUTHORIZATION', 'AUTHORIZED', 'AVAILABLE',
      'ACKNOWLEDGED', 'STARTED', 'UNKNOWN', 'SUCCEEDED']);
    await assert.rejects(db.responseActivity.delete({ where: { id: history[0].id } }));
    assert.equal((await submit(intent)).revision, 7);
    assert.equal(await db.responseResult.count(), 2);
  });

  test('database rejects duplicate keys, unsafe parameters and progress after cancellation or expiry', async () => {
    const { db, owner, endpoint } = fixture();
    const data = { ...input(endpoint.id), actorId: owner.id, ownerId: owner.id, fingerprint: '' };
    const row = await db.responseRequest.create({ data });
    await assert.rejects(db.responseRequest.create({ data }), { code: 'P2002' });
    await assert.rejects(db.responseRequest.create({ data: {
      ...data, requestId: randomUUID(), parameters: { profile: 'HEALTH', path: 'fixture' },
    } }), /response_intent/);
    const cancel = (id) => db.responseRequest.update({ where: { id }, data: { state: 'CANCELED', revision: 1 } });
    await cancel(row.id);
    await assert.rejects(db.responseRequest.update({ where: { id: row.id },
      data: { state: 'AWAITING_AUTHORIZATION', revision: 2 } }), /invalid response transition/);
    const id = randomUUID();
    await db.$executeRaw`INSERT INTO "ResponseRequest"
      (id,"ownerId","actorId","endpointId","requestId",action,"schemaVersion",parameters,fingerprint,"expiresAt")
      VALUES (${id}::uuid,${owner.id}::uuid,${owner.id}::uuid,${endpoint.id}::uuid,gen_random_uuid(),
        'DIAGNOSTICS',1,'{"profile":"HEALTH"}','',clock_timestamp() + interval '500 milliseconds')`;
    await new Promise((resolve) => setTimeout(resolve, 550));
    await assert.rejects(cancel(id), /expired/);
    await db.responseRequest.update({ where: { id }, data: { state: 'EXPIRED', revision: 1 } });
    assert.equal(await db.responseActivity.count({ where: { requestId: id } }), 2);
  });
};
