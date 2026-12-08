CREATE TABLE "EnrollmentToken" (
    "id" UUID NOT NULL,
    "tokenHash" VARCHAR(64) NOT NULL,
    "ownerId" UUID NOT NULL,
    "endpointId" UUID,
    "label" VARCHAR(80),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "consumedAt" TIMESTAMPTZ(3),
    "revokedAt" TIMESTAMPTZ(3),

    CONSTRAINT "EnrollmentToken_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EnrollmentToken_terminal_state_check" CHECK ("consumedAt" IS NULL OR "revokedAt" IS NULL),
    CONSTRAINT "EnrollmentToken_endpoint_consumed_check" CHECK ("endpointId" IS NULL OR "consumedAt" IS NOT NULL)
);

CREATE UNIQUE INDEX "EnrollmentToken_tokenHash_key" ON "EnrollmentToken"("tokenHash");
CREATE INDEX "EnrollmentToken_ownerId_createdAt_id_idx" ON "EnrollmentToken"("ownerId", "createdAt", "id");
CREATE INDEX "EnrollmentToken_expiresAt_idx" ON "EnrollmentToken"("expiresAt");
CREATE INDEX "EnrollmentToken_endpointId_idx" ON "EnrollmentToken"("endpointId");

ALTER TABLE "EnrollmentToken" ADD CONSTRAINT "EnrollmentToken_ownerId_fkey"
    FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EnrollmentToken" ADD CONSTRAINT "EnrollmentToken_endpointId_fkey"
    FOREIGN KEY ("endpointId") REFERENCES "Endpoint"("id") ON DELETE SET NULL ON UPDATE CASCADE;
