const jwt = require('jsonwebtoken');
const { createHash, createPublicKey } = require('node:crypto');
const HttpError = require('../utils/httpError');

const digest = data => createHash('sha256').update(data).digest('hex');
const denied = () => { throw new HttpError(403, 'Response transport denied'); };
function verify(compact, pem, audience) {
  try {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyDetails.namedCurve !== 'prime256v1') denied();
    return jwt.verify(compact, key, { algorithms: ['ES256'], audience, complete: true });
  } catch { return denied(); }
}

// Caller holds the same endpoint lock as registration, cancellation and configuration.
async function eligible(tx, endpoint, agent, request, kid) {
  const [row] = await tx.$queryRaw`SELECT r.id,r.fingerprint,r."endpointId",g.agent,
    a.id AS approval,k.kid,k.pem,d.pem AS device,
    least(a."expiresAt",r."expiresAt",g.valid_until,s."expiresAt",u."expiresAt",k.valid_until) AS deadline
    FROM "ResponseRequest" r JOIN "ResponseAuthorization" a ON a."requestId"=r.id
    JOIN response_binding b ON b.request=r.id
    JOIN response_grant g ON g.generation=b.generation AND g.endpoint=r."endpointId" AND g.owner_id=r."ownerId"
    JOIN response_opt_in o ON o.generation=g.generation AND o.revision=b.revision AND o.enabled
      AND o.endpoint=g.endpoint AND o.actor=g.owner_id
    JOIN "DashboardSession" u ON u.id=b.session_id AND u."userId"=g.owner_id
    JOIN "AgentSession" s ON s.id=g.agent AND s."endpointId"=g.endpoint AND s."ownerId"=g.owner_id
    JOIN response_device d ON d.agent=s.id JOIN response_signer k ON k.kid=${kid}
    WHERE r.id=${request}::uuid AND g.endpoint=${endpoint}::uuid AND g.agent=${agent}::uuid
      AND g.local_health_enabled AND u."revokedAt" IS NULL AND s."revokedAt" IS NULL
      AND NOT k.revoked AND k.valid_from<=clock_timestamp()
      AND NOT EXISTS(SELECT FROM response_opt_in WHERE generation=g.generation AND revision>o.revision)
    FOR SHARE OF g,s,u,k,d`;
  if (!row || +row.deadline <= Date.now()) denied();
  return row;
}

function claims(row, command) {
  return { aud: 'guardian.health.v1', sub: row.endpointId, sid: row.agent,
    device: digest(createPublicKey(row.device).export({ format:'der', type:'spki' })),
    jti: command.id, request: row.id, approval: row.approval, fingerprint: row.fingerprint,
    action: 'DIAGNOSTICS', schemaVersion: 1, parameters: { profile: 'HEALTH' },
    iat: Math.floor(+command.issuedAt/1000), exp: Math.floor(+command.expiresAt/1000) };
}
function check(row, command, compact) {
  const { header, payload } = verify(compact, row.pem, 'guardian.health.v1');
  if (header.kid !== row.kid || JSON.stringify(payload) !== JSON.stringify(claims(row,command))
    || command.expiresAt > row.deadline) denied();
}

async function deliver(identity, token, proof, ack) {
  const { authorizedOperation } = require('./agentCredentials.service');
  const result = await authorizedOperation(identity, async (tx, endpoint) => {
    const agent = identity.sessionId;
    const [device] = await tx.$queryRaw`SELECT pem FROM response_device WHERE agent=${agent}::uuid FOR UPDATE`;
    if (!device) denied();
    const { payload } = verify(proof, device.pem, 'guardian.response.v1');
    if (payload.sid !== agent || payload.token !== digest(token) || payload.ack !== ack
      || !Number.isSafeInteger(payload.ms) || Math.abs(Date.now()-payload.ms)>15000) denied();
    const changed = await tx.$executeRaw`UPDATE response_device SET last_proof=${payload.ms},
      next_poll=CASE WHEN ${ack}='' THEN clock_timestamp()+interval '5 seconds' ELSE next_poll END,
      next_ack=CASE WHEN ${ack}<>'' THEN clock_timestamp()+interval '1 second' ELSE next_ack END
      WHERE agent=${agent}::uuid AND last_proof<${payload.ms}
      AND coalesce(CASE WHEN ${ack}='' THEN next_poll ELSE next_ack END,'-infinity')<=clock_timestamp()`;
    if (!changed) throw new HttpError(429,'Slow down or refresh proof');
    const [offer] = await tx.$queryRaw`SELECT r.id,c.id AS command,c."issuedAt",c."expiresAt",e.kid,e.compact
      FROM "ResponseRequest" r JOIN "ResponseAuthorization" a ON a."requestId"=r.id
      JOIN "ResponseCommand" c ON c."authorizationId"=a.id JOIN response_envelope e ON e.command=c.id
      WHERE r."endpointId"=${endpoint}::uuid AND r.state='AVAILABLE' AND c."expiresAt">clock_timestamp() FOR UPDATE OF r`;
    if (!offer) return { command: null, acknowledged: false };
    // Keep the consumed proof and throttle window even when policy has changed.
    try {
      const row = await eligible(tx,endpoint,agent,offer.id,offer.kid);
      check(row,{ ...offer, id: offer.command },offer.compact);
    } catch (error) {
      if (error instanceof HttpError && error.statusCode === 403) return null;
      throw error;
    }
    if (ack) {
      const offered = await tx.$queryRaw`SELECT 1 FROM response_offer WHERE command=${offer.command}::uuid LIMIT 1`;
      if (!offered.length || digest(offer.compact)!==ack) return null;
      await tx.responseExecutionAttempt.create({ data: { commandId: offer.command } });
      return { acknowledged: true };
    }
    await tx.$executeRaw`INSERT INTO response_offer(command) VALUES (${offer.command}::uuid)`;
    return { command: offer.compact };
  });
  if (!result) denied();
  return result;
}
module.exports = { deliver, eligible, claims, check };
