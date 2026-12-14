const prisma = require('../config/prisma');

const markInactiveEndpointsOffline = (offlineThresholdSeconds) => prisma.$queryRaw`
  WITH stale AS (
    SELECT "id" FROM "Endpoint"
    WHERE "connectivity" = 'ONLINE' AND "ownerId" IS NOT NULL
      AND "heartbeatReceivedAt" < statement_timestamp() - make_interval(secs => ${offlineThresholdSeconds}::integer)
    ORDER BY "heartbeatReceivedAt"
    LIMIT 500
    FOR UPDATE SKIP LOCKED
  )
  UPDATE "Endpoint" AS endpoint
  SET "connectivity" = 'OFFLINE', "updatedAt" = statement_timestamp()
  FROM stale WHERE endpoint."id" = stale."id"
  RETURNING endpoint."id"
`;

module.exports = { markInactiveEndpointsOffline };
