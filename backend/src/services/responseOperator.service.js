const bcrypt = require('bcrypt');
const db = require('../config/prisma');
const HttpError = require('../utils/httpError');

const deny = () => { throw new HttpError(403, 'Response permission unavailable'); };
const missing = () => { throw new HttpError(404, 'Resource not found'); };
const conflict = () => { throw new HttpError(409, 'Review the current request and configuration'); };

// Charge separately so rollback and incorrect passwords cannot refund attempts.
async function charge(actor, bucket) {
  const max = { read: 90, write: 20, proof: 5 }[bucket];
  const rows = await db.$queryRaw`INSERT INTO response_rate AS r VALUES
    (${actor}::uuid,${bucket},clock_timestamp(),1)
    ON CONFLICT(actor,bucket) DO UPDATE SET
      window_start=CASE WHEN r.window_start+interval '60 seconds'<=excluded.window_start
        THEN excluded.window_start ELSE r.window_start END,
      hits=CASE WHEN r.window_start+interval '60 seconds'<=excluded.window_start THEN 1 ELSE r.hits+1 END
    WHERE r.window_start+interval '60 seconds'<=excluded.window_start OR r.hits<${max} RETURNING hits`;
  if (!rows.length) throw new HttpError(429, 'Response rate exceeded');
}

async function operate(auth, endpointId, op, input, id) {
  const { userId: actor, sessionId, accessExpiresAt } = auth;
  const proof = op === 'confirm';
  await charge(actor, proof ? 'proof' : ['history','review','capabilities'].includes(op) ? 'read' : 'write');
  let hash;
  if (proof) {
    hash = (await db.user.findUniqueOrThrow({ where: { id: actor }, select: { passwordHash: true } })).passwordHash;
    if (!await bcrypt.compare(input.password, hash)) deny();
  }
  return db.$transaction(async tx => {
    const owned = await tx.$queryRaw`SELECT id FROM "Endpoint" WHERE id=${endpointId}::uuid
      AND "ownerId"=${actor}::uuid FOR UPDATE`;
    if (!owned.length) missing();
    const [session] = await tx.$queryRaw`SELECT u."passwordHash" FROM "DashboardSession" s
      JOIN "User" u ON u.id=s."userId" WHERE s.id=${sessionId}::uuid AND u.id=${actor}::uuid
      AND s."revokedAt" IS NULL AND s."expiresAt">clock_timestamp() FOR SHARE`;
    if (!session || accessExpiresAt <= Date.now()) throw new HttpError(401, 'Session expired');
    if (proof && session.passwordHash !== hash) deny();
    const [grant] = await tx.$queryRaw`SELECT g.generation,least(g.valid_until,a."expiresAt") AS deadline
      FROM response_grant g JOIN "AgentSession" a ON a.id=g.agent AND a."endpointId"=g.endpoint
      AND a."ownerId"=g.owner_id WHERE g.endpoint=${endpointId}::uuid AND g.owner_id=${actor}::uuid
      AND g.local_health_enabled AND a."revokedAt" IS NULL AND a."expiresAt">clock_timestamp()
      AND g.valid_until>clock_timestamp() FOR SHARE`;
    if (!grant) deny();
    const { generation, deadline } = grant;
    const [config] = await tx.$queryRaw`SELECT revision,enabled FROM response_opt_in
      WHERE generation=${generation}::uuid AND actor=${actor}::uuid AND endpoint=${endpointId}::uuid
      ORDER BY revision DESC LIMIT 1`;
    const { revision = 0, enabled = false } = config || {};
    const scope = { endpointId, ownerId: actor, actorId: actor };
    const [{ now }] = await tx.$queryRaw`SELECT clock_timestamp() AS now`;
    const capabilities = { generation, revision, enabled, deadline, action: 'DIAGNOSTICS',
      schemaVersion: 1, profile: 'HEALTH', risk: 'READ_ONLY', execution: false };
    if (op === 'capabilities') return capabilities;
    if (op === 'configure') {
      if (input.generation !== generation || input.revision !== revision) conflict();
      await tx.$executeRaw`INSERT INTO response_opt_in(generation,revision,actor,endpoint,enabled)
        VALUES (${generation}::uuid,${revision+1},${actor}::uuid,${endpointId}::uuid,${input.enabled})`;
      return { ...capabilities, enabled: input.enabled, revision: revision+1 };
    }
    if (op === 'history') return tx.responseRequest.findMany({ where: scope,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: input.limit, skip: (input.page-1)*input.limit });
    if (op === 'create') {
      if (!enabled) deny();
      const { requestId, action, schemaVersion, parameters } = input;
      const prior = await tx.responseRequest.findFirst({ where: { ...scope, requestId } });
      if (prior) return prior;
      if (await tx.responseRequest.count({ where: { ...scope, expiresAt: { gt: now },
        state: { in: ['CREATED','AWAITING_AUTHORIZATION','AUTHORIZED'] } } }) >= 3)
        throw new HttpError(429, 'Outstanding request limit reached');
      const expiresAt = new Date(Math.min(+now+120000, +deadline, auth.sessionExpiresAt));
      if (+expiresAt <= +now+1000) conflict();
      const inserted = await tx.responseRequest.createMany({ data: [{ ...scope, requestId, action,
        schemaVersion, parameters, expiresAt, fingerprint: '' }], skipDuplicates: true });
      if (!inserted.count) conflict();
      const row = await tx.responseRequest.findFirstOrThrow({ where: { ...scope, requestId } });
      await tx.$executeRaw`INSERT INTO response_binding VALUES
        (${row.id}::uuid,${generation}::uuid,${revision},${sessionId}::uuid)`;
      return tx.responseRequest.update({ where: { id: row.id }, data: { state: 'AWAITING_AUTHORIZATION', revision: 1 } });
    }
    const where = { ...scope, id };
    const row = await tx.responseRequest.findFirst({ where });
    if (!row) missing();
    if (op === 'review') return { ...row, expired: row.expiresAt <= now };
    if (row.revision !== input.revision || row.expiresAt <= now ||
        !(row.state === 'AWAITING_AUTHORIZATION' || (op === 'cancel' &&
          ['AUTHORIZED','AVAILABLE','ACKNOWLEDGED'].includes(row.state)))) conflict();
    if (proof) {
      if (!enabled) deny();
      const binding = await tx.$queryRaw`SELECT request FROM response_binding WHERE request=${id}::uuid
        AND generation=${generation}::uuid AND revision=${revision} AND session_id=${sessionId}::uuid`;
      if (!binding.length || input.fingerprint !== row.fingerprint) conflict();
      await tx.responseAuthorization.create({ data: { requestId: id, actorId: actor, expiresAt: row.expiresAt } });
      return tx.responseRequest.findFirstOrThrow({ where });
    }
    return tx.responseRequest.update({ where: { ...where, revision: input.revision },
      data: { revision: { increment: 1 }, state: op === 'cancel' ? 'CANCELED' : 'REJECTED' } });
  });
}
module.exports = { operate };
