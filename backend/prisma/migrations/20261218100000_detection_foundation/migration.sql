BEGIN;

-- Prevent a concurrent alert write from invalidating the preflight.
LOCK TABLE "Alert" IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "Alert" a JOIN "Event" e ON e.id = a."sourceEventId"
             WHERE a."endpointId" <> e."endpointId") THEN
    RAISE EXCEPTION 'Cross-endpoint legacy alert links require reviewed remediation before migration';
  END IF;
END $$;

-- CreateEnum
CREATE TYPE "DetectionRuleOrigin" AS ENUM ('BUILT_IN');

-- CreateEnum
CREATE TYPE "DetectionJobStatus" AS ENUM ('PENDING', 'PROCESSING', 'RETRY', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "DetectionJobMode" AS ENUM ('AUTOMATIC', 'REPLAY_RESULTS', 'REPLAY_ALERTS');

-- CreateEnum
CREATE TYPE "DetectionFailure" AS ENUM ('TRANSIENT', 'LEASE_EXPIRED', 'INVALID_EVENT', 'INVALID_POLICY');

-- CreateEnum
CREATE TYPE "DetectionConfidence" AS ENUM ('LOW', 'MEDIUM', 'HIGH');

-- AlterTable
ALTER TABLE "Alert" ADD COLUMN     "detectionId" UUID;

-- CreateTable
CREATE TABLE "DetectionRule" (
    "id" UUID NOT NULL,
    "key" VARCHAR(100) NOT NULL,
    "origin" "DetectionRuleOrigin" NOT NULL DEFAULT 'BUILT_IN',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DetectionRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DetectionRuleVersion" (
    "id" UUID NOT NULL,
    "ruleId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "category" VARCHAR(32) NOT NULL,
    "definition" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DetectionRuleVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DetectionPolicyRevision" (
    "id" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sealedAt" TIMESTAMPTZ(3),

    CONSTRAINT "DetectionPolicyRevision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DetectionPolicyActivation" (
    "key" VARCHAR(16) NOT NULL,
    "policyRevisionId" UUID NOT NULL,
    "activatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DetectionPolicyActivation_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "DetectionPolicyRule" (
    "policyRevisionId" UUID NOT NULL,
    "ruleId" UUID NOT NULL,
    "ruleVersionId" UUID NOT NULL,

    CONSTRAINT "DetectionPolicyRule_pkey" PRIMARY KEY ("policyRevisionId","ruleVersionId")
);

-- CreateTable
CREATE TABLE "DetectionJob" (
    "id" UUID NOT NULL,
    "eventId" UUID NOT NULL,
    "endpointId" UUID NOT NULL,
    "policyRevisionId" UUID NOT NULL,
    "mode" "DetectionJobMode" NOT NULL DEFAULT 'AUTOMATIC',
    "status" "DetectionJobStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 5,
    "availableAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseToken" UUID,
    "leaseExpiresAt" TIMESTAMPTZ(3),
    "failure" "DetectionFailure",
    "matchCount" INTEGER,
    "nonmatchCount" INTEGER,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "completedAt" TIMESTAMPTZ(3),

    CONSTRAINT "DetectionJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Detection" (
    "id" UUID NOT NULL,
    "endpointId" UUID NOT NULL,
    "eventId" UUID NOT NULL,
    "ruleVersionId" UUID NOT NULL,
    "policyRevisionId" UUID NOT NULL,
    "severity" "AlertSeverity" NOT NULL,
    "confidence" "DetectionConfidence" NOT NULL,
    "evidence" JSONB NOT NULL,
    "explanationCode" VARCHAR(100) NOT NULL,
    "evaluatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Detection_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DetectionRule_key_key" ON "DetectionRule"("key");

-- CreateIndex
CREATE UNIQUE INDEX "DetectionRuleVersion_ruleId_version_key" ON "DetectionRuleVersion"("ruleId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "DetectionRuleVersion_ruleId_id_key" ON "DetectionRuleVersion"("ruleId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "DetectionPolicyRevision_revision_key" ON "DetectionPolicyRevision"("revision");

-- CreateIndex
CREATE UNIQUE INDEX "DetectionPolicyActivation_policyRevisionId_key" ON "DetectionPolicyActivation"("policyRevisionId");

-- CreateIndex
CREATE INDEX "DetectionPolicyRule_ruleId_ruleVersionId_idx" ON "DetectionPolicyRule"("ruleId", "ruleVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "DetectionPolicyRule_policyRevisionId_ruleId_key" ON "DetectionPolicyRule"("policyRevisionId", "ruleId");

-- CreateIndex
CREATE UNIQUE INDEX "DetectionJob_eventId_policyRevisionId_key" ON "DetectionJob"("eventId", "policyRevisionId");

-- CreateIndex
CREATE UNIQUE INDEX "DetectionJob_endpointId_eventId_policyRevisionId_key" ON "DetectionJob"("endpointId", "eventId", "policyRevisionId");

-- CreateIndex
CREATE INDEX "Detection_endpointId_evaluatedAt_id_idx" ON "Detection"("endpointId", "evaluatedAt", "id");

-- CreateIndex
CREATE INDEX "Detection_policyRevisionId_ruleVersionId_idx" ON "Detection"("policyRevisionId", "ruleVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "Detection_id_endpointId_eventId_key" ON "Detection"("id", "endpointId", "eventId");

-- CreateIndex
CREATE UNIQUE INDEX "Detection_eventId_ruleVersionId_policyRevisionId_key" ON "Detection"("eventId", "ruleVersionId", "policyRevisionId");

-- CreateIndex
CREATE UNIQUE INDEX "Alert_detectionId_key" ON "Alert"("detectionId");

-- CreateIndex
CREATE UNIQUE INDEX "Event_endpointId_id_key" ON "Event"("endpointId", "id");

-- AddForeignKey
ALTER TABLE "Alert" ADD CONSTRAINT "Alert_detectionId_endpointId_sourceEventId_fkey" FOREIGN KEY ("detectionId", "endpointId", "sourceEventId") REFERENCES "Detection"("id", "endpointId", "eventId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "DetectionRuleVersion" ADD CONSTRAINT "DetectionRuleVersion_ruleId_fkey" FOREIGN KEY ("ruleId") REFERENCES "DetectionRule"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "DetectionPolicyActivation" ADD CONSTRAINT "DetectionPolicyActivation_policyRevisionId_fkey" FOREIGN KEY ("policyRevisionId") REFERENCES "DetectionPolicyRevision"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "DetectionPolicyRule" ADD CONSTRAINT "DetectionPolicyRule_policyRevisionId_fkey" FOREIGN KEY ("policyRevisionId") REFERENCES "DetectionPolicyRevision"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "DetectionPolicyRule" ADD CONSTRAINT "DetectionPolicyRule_ruleId_ruleVersionId_fkey" FOREIGN KEY ("ruleId", "ruleVersionId") REFERENCES "DetectionRuleVersion"("ruleId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "DetectionJob" ADD CONSTRAINT "DetectionJob_endpointId_eventId_fkey" FOREIGN KEY ("endpointId", "eventId") REFERENCES "Event"("endpointId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "DetectionJob" ADD CONSTRAINT "DetectionJob_policyRevisionId_fkey" FOREIGN KEY ("policyRevisionId") REFERENCES "DetectionPolicyRevision"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Detection" ADD CONSTRAINT "Detection_endpointId_eventId_policyRevisionId_fkey" FOREIGN KEY ("endpointId", "eventId", "policyRevisionId") REFERENCES "DetectionJob"("endpointId", "eventId", "policyRevisionId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Detection" ADD CONSTRAINT "Detection_policyRevisionId_ruleVersionId_fkey" FOREIGN KEY ("policyRevisionId", "ruleVersionId") REFERENCES "DetectionPolicyRule"("policyRevisionId", "ruleVersionId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Keep the Prisma-visible simple relation and also enforce the endpoint pair.
-- The column-specific action preserves the required Alert.endpointId.
ALTER TABLE "Alert" ADD CONSTRAINT "Alert_source_event_endpoint_fkey"
  FOREIGN KEY ("endpointId", "sourceEventId") REFERENCES "Event"("endpointId", id)
  ON DELETE SET NULL ("sourceEventId") ON UPDATE RESTRICT;
ALTER TABLE "Alert" ADD CONSTRAINT "Alert_detection_requires_source"
  CHECK ("detectionId" IS NULL OR "sourceEventId" IS NOT NULL);

CREATE FUNCTION guardian_generated_alert_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."detectionId" IS NULL THEN RETURN OLD; END IF;
  ELSIF NEW."detectionId" IS NOT DISTINCT FROM OLD."detectionId"
      AND (OLD."detectionId" IS NULL OR (NEW.id, NEW."endpointId", NEW."sourceEventId")
          IS NOT DISTINCT FROM (OLD.id, OLD."endpointId", OLD."sourceEventId")) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Generated alert identity is immutable' USING ERRCODE = '23514';
END $$;

CREATE TRIGGER "Alert_generated_identity" BEFORE UPDATE OR DELETE ON "Alert"
  FOR EACH ROW EXECUTE FUNCTION guardian_generated_alert_identity();

ALTER TABLE "DetectionRule" ADD CHECK (key ~ '^builtin[.][a-z0-9]+([.-][a-z0-9]+)*$');
ALTER TABLE "DetectionRuleVersion" ADD CHECK (version > 0 AND jsonb_typeof(definition) = 'object'
  AND octet_length(definition::text) <= 18000);
ALTER TABLE "DetectionPolicyRevision" ADD CHECK (revision > 0);
ALTER TABLE "DetectionPolicyActivation" ADD CHECK (key = 'global');
ALTER TABLE "Detection" ADD CHECK (jsonb_typeof(evidence) = 'object' AND octet_length(evidence::text) <= 8192);
ALTER TABLE "DetectionJob" ADD CHECK (
  "maxAttempts" BETWEEN 1 AND 20 AND attempts BETWEEN 0 AND "maxAttempts"
  AND (status = 'PROCESSING') = ("leaseToken" IS NOT NULL)
  AND (status = 'PROCESSING') = ("leaseExpiresAt" IS NOT NULL)
  AND (status IN ('COMPLETED', 'FAILED')) = ("completedAt" IS NOT NULL)
  AND (status = 'COMPLETED') = ("matchCount" IS NOT NULL)
  AND (status = 'COMPLETED') = ("nonmatchCount" IS NOT NULL)
  AND ("matchCount" IS NULL OR "matchCount" >= 0)
  AND ("nonmatchCount" IS NULL OR "nonmatchCount" >= 0)
  AND (status IN ('RETRY', 'FAILED')) = (failure IS NOT NULL)
);

CREATE UNIQUE INDEX "DetectionJob_automatic_event_key" ON "DetectionJob" ("eventId") WHERE mode = 'AUTOMATIC';
CREATE INDEX "DetectionJob_ready_idx" ON "DetectionJob" ("availableAt", id) WHERE status IN ('PENDING', 'RETRY');
CREATE INDEX "DetectionJob_expired_lease_idx" ON "DetectionJob" ("leaseExpiresAt", id) WHERE status = 'PROCESSING';

CREATE FUNCTION guardian_detection_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% records are immutable', TG_TABLE_NAME USING ERRCODE = '23514';
END $$;

CREATE TRIGGER "DetectionRule_immutable" BEFORE UPDATE OR DELETE ON "DetectionRule"
  FOR EACH ROW EXECUTE FUNCTION guardian_detection_immutable();
CREATE TRIGGER "DetectionRuleVersion_immutable" BEFORE UPDATE OR DELETE ON "DetectionRuleVersion"
  FOR EACH ROW EXECUTE FUNCTION guardian_detection_immutable();
CREATE TRIGGER "Detection_immutable_update" BEFORE UPDATE ON "Detection"
  FOR EACH ROW EXECUTE FUNCTION guardian_detection_immutable();
CREATE TRIGGER "DetectionPolicyRule_immutable" BEFORE UPDATE OR DELETE ON "DetectionPolicyRule"
  FOR EACH ROW EXECUTE FUNCTION guardian_detection_immutable();

CREATE FUNCTION guardian_detection_policy_seal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."sealedAt" IS NULL THEN RETURN NEW; END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD."sealedAt" IS NULL AND NEW."sealedAt" IS NOT NULL
        AND (NEW.id, NEW.revision, NEW."createdAt") = (OLD.id, OLD.revision, OLD."createdAt") THEN
      NEW."sealedAt" := clock_timestamp();
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'Policy revisions allow only draft creation and one-way sealing' USING ERRCODE = '23514';
END $$;

CREATE TRIGGER "DetectionPolicyRevision_seal" BEFORE INSERT OR UPDATE OR DELETE ON "DetectionPolicyRevision"
  FOR EACH ROW EXECUTE FUNCTION guardian_detection_policy_seal();

CREATE FUNCTION guardian_detection_policy_reference() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  sealed timestamptz;
BEGIN
  SELECT "sealedAt" INTO sealed FROM "DetectionPolicyRevision"
    WHERE id = NEW."policyRevisionId" FOR SHARE;
  IF (TG_TABLE_NAME = 'DetectionPolicyRule' AND sealed IS NOT NULL)
      OR (TG_TABLE_NAME <> 'DetectionPolicyRule' AND sealed IS NULL) THEN
    RAISE EXCEPTION 'Policy revision is in the wrong sealing state' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "DetectionPolicyRule_draft" BEFORE INSERT ON "DetectionPolicyRule"
  FOR EACH ROW EXECUTE FUNCTION guardian_detection_policy_reference();
CREATE TRIGGER "DetectionPolicyActivation_sealed" BEFORE INSERT OR UPDATE ON "DetectionPolicyActivation"
  FOR EACH ROW EXECUTE FUNCTION guardian_detection_policy_reference();
CREATE TRIGGER "DetectionJob_sealed" BEFORE INSERT ON "DetectionJob"
  FOR EACH ROW EXECUTE FUNCTION guardian_detection_policy_reference();

CREATE FUNCTION guardian_detection_job_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW."endpointId", NEW."eventId", NEW."policyRevisionId", NEW.mode, NEW."createdAt")
      IS DISTINCT FROM (OLD.id, OLD."endpointId", OLD."eventId", OLD."policyRevisionId", OLD.mode, OLD."createdAt") THEN
    RAISE EXCEPTION 'Job identity is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "DetectionJob_identity" BEFORE UPDATE ON "DetectionJob"
  FOR EACH ROW EXECUTE FUNCTION guardian_detection_job_identity();

COMMIT;
