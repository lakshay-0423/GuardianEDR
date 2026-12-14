BEGIN;

CREATE TYPE "EndpointConnectivity" AS ENUM ('UNKNOWN', 'ONLINE', 'OFFLINE');
CREATE TYPE "EndpointContainment" AS ENUM ('NOT_ISOLATED', 'ISOLATED');

ALTER TABLE "Endpoint"
    ADD COLUMN "connectivity" "EndpointConnectivity" NOT NULL DEFAULT 'UNKNOWN',
    ADD COLUMN "containment" "EndpointContainment" NOT NULL DEFAULT 'NOT_ISOLATED',
    ADD COLUMN "heartbeatReceivedAt" TIMESTAMPTZ(3),
    ADD COLUMN "heartbeatStreamId" UUID,
    ADD COLUMN "heartbeatStreamSessionId" UUID,
    ADD COLUMN "heartbeatSequence" INTEGER;

-- Preserve recorded isolation, and retain known offline state without trusting old liveness times.
UPDATE "Endpoint" SET "containment" = 'ISOLATED' WHERE "status" = 'ISOLATED';
UPDATE "Endpoint" SET "connectivity" = 'OFFLINE'
WHERE "status" = 'OFFLINE' AND "lastSeenAt" IS NOT NULL;

CREATE INDEX "Endpoint_connectivity_heartbeatReceivedAt_idx"
ON "Endpoint"("connectivity", "heartbeatReceivedAt");

COMMIT;
