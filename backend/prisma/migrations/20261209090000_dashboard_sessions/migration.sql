CREATE TABLE "DashboardSession" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "revokedAt" TIMESTAMPTZ(3),
    CONSTRAINT "DashboardSession_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DashboardSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "DashboardSession_userId_idx" ON "DashboardSession"("userId");
CREATE INDEX "DashboardSession_expiresAt_idx" ON "DashboardSession"("expiresAt");
ALTER TABLE "RefreshToken" ADD COLUMN "sessionId" UUID;
ALTER TABLE "RefreshToken" ADD CONSTRAINT "RefreshToken_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "DashboardSession"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "RefreshToken_sessionId_idx" ON "RefreshToken"("sessionId");
