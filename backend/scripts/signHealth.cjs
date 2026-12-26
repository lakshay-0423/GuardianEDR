// Run only in the trusted provisioning environment. Private key arrives on stdin.
const jwt = require('jsonwebtoken');
const { createPrivateKey } = require('node:crypto');
const { eligible, claims, check } = require('../src/services/responseDelivery.service');
const db = require('../src/config/prisma');

async function issue(request, kid, key) {
  return db.$transaction(async tx => {
    const [target] = await tx.$queryRaw`SELECT e.id,g.agent FROM "Endpoint" e
      JOIN "ResponseRequest" r ON r."endpointId"=e.id AND r."ownerId"=e."ownerId"
      JOIN response_grant g ON g.endpoint=e.id
      WHERE r.id=${request}::uuid AND r.state='AUTHORIZED' FOR UPDATE OF e`;
    if (!target) throw new Error('Unavailable');
    const row = await eligible(tx,target.id,target.agent,request,kid);
    await tx.$executeRaw`UPDATE "ResponseRequest" r SET state='EXPIRED',revision=revision+1
      FROM "ResponseAuthorization" a JOIN "ResponseCommand" c ON c."authorizationId"=a.id
      WHERE a."requestId"=r.id AND r."endpointId"=${target.id}::uuid AND r.state IN ('AVAILABLE','ACKNOWLEDGED')
        AND c."expiresAt"<=clock_timestamp()`;
    const command = await tx.responseCommand.create({ data: { authorizationId: row.approval,
      expiresAt: new Date(Math.min(+row.deadline,Date.now()+60000)) } });
    const compact = jwt.sign(claims(row,command),key,{ algorithm:'ES256',keyid:kid });
    check(row,command,compact);
    await tx.$executeRaw`INSERT INTO response_envelope VALUES (${command.id}::uuid,${kid},${compact})`;
    return command.id;
  });
}
if (require.main === module) {
  Promise.resolve().then(() => issue(process.argv[2],process.argv[3],createPrivateKey(require('node:fs').readFileSync(0))))
    .then(id => console.log(id)).catch(() => { console.error('Health signing denied'); process.exitCode=1; })
    .finally(() => db.$disconnect());
}
module.exports = { issue };
