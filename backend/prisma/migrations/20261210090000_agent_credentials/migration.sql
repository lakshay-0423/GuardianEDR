CREATE TABLE "AgentSession" (
    "id" UUID PRIMARY KEY,
    "endpointId" UUID NOT NULL REFERENCES "Endpoint"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "ownerId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "revokedAt" TIMESTAMPTZ(3)
);
CREATE INDEX "AgentSession_endpointId_revokedAt_idx" ON "AgentSession"("endpointId", "revokedAt");
CREATE UNIQUE INDEX "AgentSession_one_active" ON "AgentSession"("endpointId") WHERE "revokedAt" IS NULL;
CREATE TABLE "AgentRenewal" (
    "digest" VARCHAR(64) PRIMARY KEY,
    "sessionId" UUID NOT NULL REFERENCES "AgentSession"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "consumedAt" TIMESTAMPTZ(3)
);
CREATE INDEX "AgentRenewal_sessionId_idx" ON "AgentRenewal"("sessionId");
CREATE TABLE "AgentRecovery" (
    "digest" VARCHAR(64) PRIMARY KEY,
    "endpointId" UUID NOT NULL REFERENCES "Endpoint"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "ownerId" UUID NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "consumedAt" TIMESTAMPTZ(3),
    "revokedAt" TIMESTAMPTZ(3),
    CHECK ("consumedAt" IS NULL OR "revokedAt" IS NULL)
);
CREATE INDEX "AgentRecovery_endpointId_idx" ON "AgentRecovery"("endpointId");
CREATE INDEX "AgentRecovery_expiresAt_idx" ON "AgentRecovery"("expiresAt");
