const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

async function provision(db, endpointId) {
  await db.$executeRaw`INSERT INTO response_grant
    (endpoint,owner_id,agent,permission,advertised_action,advertised_version,local_health_enabled,valid_until)
    SELECT "endpointId","ownerId",id,'response.diagnose','DIAGNOSTICS',1,true,now()+interval '1 hour'
    FROM "AgentSession" WHERE "endpointId"=${endpointId}::uuid AND "revokedAt" IS NULL`;
}

async function verify(db, base, owner, foreign, endpoint) {
  const { endpointId, agentToken } = endpoint;
  const token = owner.tokens.accessToken;
  const { sid, sub } = require('../src/utils/authTokens').verifyAccessToken(token);
  async function call(path, body, bearer = token, target = endpointId) {
    const response = await fetch(base + '/api/response/' + target + '/' + path, {
      method: !body ? 'GET' : path === 'configuration' ? 'PUT' : 'POST',
      headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, ...(await response.json()) };
  }
  const intent = () => ({ requestId: randomUUID(), action: 'DIAGNOSTICS', schemaVersion: 1, parameters: { profile: 'HEALTH' } });
  assert.equal((await call('capabilities')).status, 403);
  await provision(db, endpointId);
  assert.equal((await call('requests', intent())).status, 403);
  assert.equal((await call('requests', intent(), agentToken)).status, 401);
  for (const target of [endpointId, randomUUID()])
    assert.equal((await call('requests', intent(), foreign.tokens.accessToken, target)).status, 404);
  for (const extra of [{ actorId: sub }, { ownerId: sub }, { action: 'TERMINATE' }, { schemaVersion: 2 }])
    assert.equal((await call('requests', { ...intent(), ...extra })).status, 400);
  const { generation } = (await call('capabilities')).data;
  const config = (revision, enabled) => call('configuration', { generation, revision, enabled });
  assert.equal((await config(0,true)).status, 200);
  const create = async (body = intent()) => {
    const result = await call('requests', body);
    assert.equal(result.status, 200, result.message);
    return result.data;
  };
  const key = intent();
  const a = await create(key);
  assert.equal((await create(key)).id, a.id);
  const b = await create();
  const c = await create();
  assert.equal((await call('requests', intent())).status, 429);
  const decide = (row, op = 'confirm', changes = {}) => call('requests/' + row.id + '/' + op, {
    revision: row.revision, ...(op === 'confirm' ? { fingerprint: row.fingerprint, password: owner.credentials.password } : {}), ...changes,
  });
  const resetProof = () => db.$executeRaw`DELETE FROM response_rate WHERE actor=${sub}::uuid AND bucket='proof'`;
  assert.equal((await decide(a,'confirm',{ password: randomUUID() })).status,403);
  assert.equal((await decide(a,'confirm',{ fingerprint: b.fingerprint })).status,409);
  const race = async (...requests) => assert.deepEqual((await Promise.all(requests)).map(r => r.status).sort(), [200,409]);
  await race(decide(a), decide(a));
  assert.equal((await decide(a)).status,409);
  assert.equal((await decide(a)).status,429);
  await resetProof();
  const other = await require('../src/services/auth.service').login(owner.credentials);
  assert.equal((await call('requests/' + b.id + '/confirm', {
    revision: b.revision, fingerprint: b.fingerprint, password: owner.credentials.password,
  }, other.tokens.accessToken)).status,409);
  assert.equal((await call('requests/' + a.id, undefined, foreign.tokens.accessToken)).status,404);
  assert.equal((await call('requests?limit=26')).status,400);
  assert.equal(await db.responseAuthorization.count({ where: { requestId: a.id } }),1);
  await race(decide(b),decide(b,'cancel'));
  await config(1,false);
  await config(2,true);
  assert.equal((await decide(c)).status,409);
  await db.$executeRaw`CREATE TRIGGER fail_response_audit BEFORE INSERT ON "ResponseActivity"
    FOR EACH ROW EXECUTE FUNCTION response_immutable()`;
  try {
    assert.equal((await decide(c,'reject')).status,500);
    assert.equal((await call('requests/' + c.id)).data.revision,1);
  } finally { await db.$executeRaw`DROP TRIGGER fail_response_audit ON "ResponseActivity"`; }
  assert.equal((await decide(c,'reject')).data.state,'REJECTED');
  assert.equal(await db.responseCommand.count(),0);
  await db.agentSession.updateMany({ where: { endpointId }, data: { revokedAt: new Date() } });
  assert.equal((await call('capabilities')).status,403);
  await db.dashboardSession.update({ where: { id: sid }, data: { expiresAt: new Date(0) } });
  assert.equal((await call('requests')).status,401);
  await db.dashboardSession.update({ where: { id: sid }, data: { expiresAt: new Date(Date.now()+60000), revokedAt: new Date() } });
  assert.equal((await call('requests')).status,401);
}
module.exports = { provision, verify };
