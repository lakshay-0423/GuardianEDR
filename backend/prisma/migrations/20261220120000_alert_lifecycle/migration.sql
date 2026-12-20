ALTER TABLE "Alert" ADD COLUMN "statusRevision" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "statusChangedAt" TIMESTAMPTZ(3);
ALTER TABLE "Alert" ADD CONSTRAINT "Alert_status_revision_consistent"
  CHECK (("statusRevision" = 0 AND "statusChangedAt" IS NULL)
    OR ("statusRevision" > 0 AND "statusChangedAt" IS NOT NULL));

CREATE TABLE "AlertStatusTransition" (
  "id" UUID PRIMARY KEY,
  "alertId" UUID NOT NULL REFERENCES "Alert"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "ownerId" UUID NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "actorId" UUID NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "requestId" UUID NOT NULL,
  "revision" INTEGER NOT NULL CHECK ("revision" > 0),
  "previousStatus" "AlertStatus" NOT NULL,
  "status" "AlertStatus" NOT NULL,
  "changedAt" TIMESTAMPTZ(3) NOT NULL,
  "reason" VARCHAR(500),
  CONSTRAINT "AlertStatusTransition_alertId_requestId_key" UNIQUE ("alertId", "requestId"),
  CONSTRAINT "AlertStatusTransition_alertId_revision_key" UNIQUE ("alertId", "revision"),
  CHECK ("actorId" = "ownerId"),
  CHECK (("previousStatus" = 'OPEN' AND "status" IN ('ACKNOWLEDGED', 'RESOLVED', 'DISMISSED'))
    OR ("previousStatus" = 'ACKNOWLEDGED' AND "status" IN ('RESOLVED', 'DISMISSED'))
    OR ("previousStatus" = 'RESOLVED' AND "status" = 'OPEN'))
);

CREATE TRIGGER "AlertStatusTransition_immutable"
  BEFORE UPDATE OR DELETE ON "AlertStatusTransition"
  FOR EACH ROW EXECUTE FUNCTION guardian_detection_immutable();
