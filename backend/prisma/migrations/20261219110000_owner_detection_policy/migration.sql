BEGIN;

-- DropIndex
DROP INDEX "DetectionPolicyRevision_revision_key";

-- AlterTable
ALTER TABLE "DetectionRule" ADD COLUMN     "label" VARCHAR(48),
ADD COLUMN     "ownerId" UUID;

-- AlterTable
ALTER TABLE "DetectionPolicyRevision" ADD COLUMN     "enabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "ownerId" UUID,
ADD COLUMN     "requestId" UUID;

-- AlterTable
ALTER TABLE "DetectionPolicyRule" ADD COLUMN     "enabled" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE "OwnerDetectionActivation" (
    "ownerId" UUID NOT NULL,
    "policyRevisionId" UUID NOT NULL,

    CONSTRAINT "OwnerDetectionActivation_pkey" PRIMARY KEY ("ownerId")
);

-- CreateTable
CREATE TABLE "DetectionConfigurationAudit" (
    "id" UUID NOT NULL,
    "ownerId" UUID NOT NULL,
    "actorId" UUID NOT NULL,
    "action" VARCHAR(32) NOT NULL,
    "previousRevisionId" UUID,
    "newRevisionId" UUID,
    "ruleIds" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DetectionConfigurationAudit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DetectionConfigurationAudit_ownerId_createdAt_id_idx" ON "DetectionConfigurationAudit"("ownerId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "DetectionRule_ownerId_createdAt_id_idx" ON "DetectionRule"("ownerId", "createdAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "DetectionPolicyRevision_ownerId_revision_key" ON "DetectionPolicyRevision"("ownerId", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "DetectionPolicyRevision_ownerId_requestId_key" ON "DetectionPolicyRevision"("ownerId", "requestId");

-- CreateIndex
CREATE UNIQUE INDEX "DetectionPolicyRevision_ownerId_id_key" ON "DetectionPolicyRevision"("ownerId", "id");

-- AddForeignKey
ALTER TABLE "DetectionRule" ADD CONSTRAINT "DetectionRule_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DetectionPolicyRevision" ADD CONSTRAINT "DetectionPolicyRevision_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OwnerDetectionActivation" ADD CONSTRAINT "OwnerDetectionActivation_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OwnerDetectionActivation" ADD CONSTRAINT "OwnerDetectionActivation_ownerId_policyRevisionId_fkey" FOREIGN KEY ("ownerId", "policyRevisionId") REFERENCES "DetectionPolicyRevision"("ownerId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "DetectionConfigurationAudit" ADD CONSTRAINT "DetectionConfigurationAudit_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE UNIQUE INDEX "DetectionPolicyRevision_global_revision_key" ON "DetectionPolicyRevision"(revision) WHERE "ownerId" IS NULL;
ALTER TABLE "DetectionPolicyRevision" ADD CHECK (("ownerId" IS NULL) = ("requestId" IS NULL));
ALTER TABLE "DetectionRule" ADD CHECK (("ownerId" IS NULL) = (label IS NULL));
ALTER TABLE "DetectionPolicyRule" ADD CHECK (enabled OR NOT "createAlert");
ALTER TABLE "DetectionConfigurationAudit" ADD CHECK ("actorId" = "ownerId" AND
  action IN ('RULE_CREATED', 'POLICY_ACTIVATED') AND jsonb_typeof("ruleIds") = 'array'
  AND jsonb_array_length("ruleIds") <= 32);

CREATE TRIGGER "DetectionConfigurationAudit_append_only" BEFORE UPDATE OR DELETE ON "DetectionConfigurationAudit"
  FOR EACH ROW EXECUTE FUNCTION guardian_detection_immutable();

CREATE OR REPLACE FUNCTION guardian_detection_policy_seal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."sealedAt" IS NULL THEN RETURN NEW; END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD."sealedAt" IS NULL AND NEW."sealedAt" IS NOT NULL
        AND (NEW.id, NEW.revision, NEW."createdAt", NEW."ownerId", NEW."requestId", NEW.enabled)
        IS NOT DISTINCT FROM (OLD.id, OLD.revision, OLD."createdAt", OLD."ownerId", OLD."requestId", OLD.enabled) THEN
      NEW."sealedAt" := clock_timestamp();
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'Policy revisions allow only draft creation and one-way sealing' USING ERRCODE = '23514';
END $$;

CREATE OR REPLACE FUNCTION guardian_detection_policy_reference() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  sealed timestamptz;
  policy_owner uuid;
  resource_owner uuid;
BEGIN
  SELECT "sealedAt", "ownerId" INTO sealed, policy_owner FROM "DetectionPolicyRevision"
    WHERE id = NEW."policyRevisionId" FOR SHARE;
  IF (TG_TABLE_NAME = 'DetectionPolicyRule' AND sealed IS NOT NULL)
      OR (TG_TABLE_NAME <> 'DetectionPolicyRule' AND sealed IS NULL) THEN
    RAISE EXCEPTION 'Policy revision is in the wrong sealing state' USING ERRCODE = '23514';
  END IF;
  CASE TG_TABLE_NAME
    WHEN 'DetectionPolicyRule' THEN
      SELECT "ownerId" INTO resource_owner FROM "DetectionRule" WHERE id = NEW."ruleId";
    WHEN 'OwnerDetectionActivation' THEN resource_owner := NEW."ownerId";
    WHEN 'DetectionPolicyActivation' THEN resource_owner := NULL;
    WHEN 'DetectionJob' THEN
      IF policy_owner IS NULL THEN RETURN NEW; END IF;
      SELECT "ownerId" INTO resource_owner FROM "Endpoint" WHERE id = NEW."endpointId";
  END CASE;
  IF resource_owner IS DISTINCT FROM policy_owner THEN
    RAISE EXCEPTION 'Detection policy owner mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "OwnerDetectionActivation_sealed" BEFORE INSERT OR UPDATE ON "OwnerDetectionActivation"
  FOR EACH ROW EXECUTE FUNCTION guardian_detection_policy_reference();

COMMIT;
