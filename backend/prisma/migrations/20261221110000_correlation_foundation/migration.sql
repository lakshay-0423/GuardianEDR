BEGIN;

-- CreateEnum
CREATE TYPE "CorrelationCategory" AS ENUM ('PROCESS', 'FILE', 'NETWORK', 'WINDOWS_SECURITY');

-- CreateEnum
CREATE TYPE "CorrelationEventType" AS ENUM ('PROCESS_STARTED', 'PROCESS_TERMINATED', 'FILE_CREATED', 'FILE_MODIFIED', 'FILE_DELETED', 'FILE_RENAMED', 'NETWORK_CONNECTION_OBSERVED', 'SECURITY_EVENT_OBSERVED');

-- CreateEnum
CREATE TYPE "CorrelationRelationship" AS ENUM ('POSSIBLY_SAME_PROCESS_INSTANCE', 'POSSIBLE_PARENT_CHILD', 'SHARED_EXECUTABLE_NAME');

-- CreateEnum
CREATE TYPE "CorrelationFailure" AS ENUM ('TRANSIENT', 'LEASE_EXPIRED', 'INVALID_ANCHOR', 'CANDIDATE_LIMIT');

-- CreateTable
CREATE TABLE "CorrelationRule" (
    "id" UUID NOT NULL,
    "key" VARCHAR(100) NOT NULL,

    CONSTRAINT "CorrelationRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CorrelationRuleVersion" (
    "id" UUID NOT NULL,
    "ruleId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "anchorCategory" "CorrelationCategory" NOT NULL,
    "anchorType" "CorrelationEventType" NOT NULL,
    "candidateCategory" "CorrelationCategory" NOT NULL,
    "candidateType" "CorrelationEventType" NOT NULL,
    "relationship" "CorrelationRelationship" NOT NULL,
    "windowMs" INTEGER NOT NULL,
    "maxCandidates" INTEGER NOT NULL,
    "maxEvidenceBytes" INTEGER NOT NULL,
    "severity" "AlertSeverity" NOT NULL,
    "confidence" "DetectionConfidence" NOT NULL,
    "severityRationale" VARCHAR(500) NOT NULL,
    "confidenceRationale" VARCHAR(500) NOT NULL,
    "limitations" VARCHAR(1000) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CorrelationRuleVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CorrelationJob" (
    "id" UUID NOT NULL,
    "endpointId" UUID NOT NULL,
    "ownerId" UUID NOT NULL,
    "anchorEventId" UUID NOT NULL,
    "ruleVersionId" UUID NOT NULL,
    "status" "DetectionJobStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseToken" UUID,
    "leaseExpiresAt" TIMESTAMPTZ(3),
    "finishedAt" TIMESTAMPTZ(3),
    "failure" "CorrelationFailure",

    CONSTRAINT "CorrelationJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CorrelationFinding" (
    "id" UUID NOT NULL,
    "jobId" UUID NOT NULL,
    "endpointId" UUID NOT NULL,
    "ownerId" UUID NOT NULL,
    "ruleVersionId" UUID NOT NULL,
    "firstEventId" UUID NOT NULL,
    "secondEventId" UUID NOT NULL,
    "relationship" "CorrelationRelationship" NOT NULL,
    "evaluatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CorrelationFinding_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CorrelationRule_key_key" ON "CorrelationRule"("key");

-- CreateIndex
CREATE UNIQUE INDEX "CorrelationRuleVersion_ruleId_version_key" ON "CorrelationRuleVersion"("ruleId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "CorrelationJob_anchorEventId_ruleVersionId_key" ON "CorrelationJob"("anchorEventId", "ruleVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "CorrelationJob_id_endpointId_ownerId_ruleVersionId_key" ON "CorrelationJob"("id", "endpointId", "ownerId", "ruleVersionId");

-- CreateIndex
CREATE INDEX "CorrelationFinding_ownerId_evaluatedAt_id_idx" ON "CorrelationFinding"("ownerId", "evaluatedAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "CorrelationFinding_identity_key" ON "CorrelationFinding"("endpointId", "ruleVersionId", "firstEventId", "secondEventId");

-- CreateIndex
CREATE UNIQUE INDEX "Endpoint_id_ownerId_key" ON "Endpoint"("id", "ownerId");

-- CreateIndex
CREATE INDEX "Event_correlation_candidates_idx" ON "Event"("endpointId", "category", "eventType", "occurredAt", "id");

-- AddForeignKey
ALTER TABLE "CorrelationRuleVersion" ADD CONSTRAINT "CorrelationRuleVersion_ruleId_fkey" FOREIGN KEY ("ruleId") REFERENCES "CorrelationRule"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CorrelationJob" ADD CONSTRAINT "CorrelationJob_endpointId_ownerId_fkey" FOREIGN KEY ("endpointId", "ownerId") REFERENCES "Endpoint"("id", "ownerId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "CorrelationJob" ADD CONSTRAINT "CorrelationJob_endpointId_anchorEventId_fkey" FOREIGN KEY ("endpointId", "anchorEventId") REFERENCES "Event"("endpointId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "CorrelationJob" ADD CONSTRAINT "CorrelationJob_ruleVersionId_fkey" FOREIGN KEY ("ruleVersionId") REFERENCES "CorrelationRuleVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CorrelationFinding" ADD CONSTRAINT "CorrelationFinding_jobId_endpointId_ownerId_ruleVersionId_fkey" FOREIGN KEY ("jobId", "endpointId", "ownerId", "ruleVersionId") REFERENCES "CorrelationJob"("id", "endpointId", "ownerId", "ruleVersionId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "CorrelationFinding" ADD CONSTRAINT "CorrelationFinding_endpointId_firstEventId_fkey" FOREIGN KEY ("endpointId", "firstEventId") REFERENCES "Event"("endpointId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "CorrelationFinding" ADD CONSTRAINT "CorrelationFinding_endpointId_secondEventId_fkey" FOREIGN KEY ("endpointId", "secondEventId") REFERENCES "Event"("endpointId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE INDEX "CorrelationJob_ruleVersionId_idx" ON "CorrelationJob" ("ruleVersionId");
CREATE INDEX "CorrelationJob_ready_idx" ON "CorrelationJob" ("availableAt", "id")
  WHERE status IN ('PENDING', 'RETRY');
CREATE INDEX "CorrelationJob_expired_idx" ON "CorrelationJob" ("leaseExpiresAt", "id")
  WHERE status = 'PROCESSING';

CREATE FUNCTION guardian_correlation_category(kind "CorrelationEventType") RETURNS "CorrelationCategory"
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT (CASE kind
    WHEN 'PROCESS_STARTED' THEN 'PROCESS'
    WHEN 'PROCESS_TERMINATED' THEN 'PROCESS'
    WHEN 'FILE_CREATED' THEN 'FILE'
    WHEN 'FILE_MODIFIED' THEN 'FILE'
    WHEN 'FILE_DELETED' THEN 'FILE'
    WHEN 'FILE_RENAMED' THEN 'FILE'
    WHEN 'NETWORK_CONNECTION_OBSERVED' THEN 'NETWORK'
    WHEN 'SECURITY_EVENT_OBSERVED' THEN 'WINDOWS_SECURITY'
  END)::"CorrelationCategory"
$$;

ALTER TABLE "CorrelationRule" ADD CHECK (key ~ '^builtin\.[a-z0-9][a-z0-9.-]{0,91}$');
ALTER TABLE "CorrelationRuleVersion" ADD CHECK (
  version > 0 AND "anchorCategory" = guardian_correlation_category("anchorType")
  AND "candidateCategory" = guardian_correlation_category("candidateType")
  AND "anchorCategory" <> 'FILE' AND "candidateCategory" <> 'FILE'
  AND "windowMs" BETWEEN 1 AND 30000 AND "maxCandidates" BETWEEN 1 AND 64
  AND "maxEvidenceBytes" BETWEEN 256 AND 1024 AND confidence = 'LOW'
  AND length(btrim("severityRationale")) > 0 AND length(btrim("confidenceRationale")) > 0
  AND length(btrim(limitations)) > 0
);
ALTER TABLE "CorrelationJob" ADD CHECK (
  attempts BETWEEN 0 AND 10 AND
  CASE status
    WHEN 'PENDING' THEN attempts = 0 AND "leaseToken" IS NULL AND "leaseExpiresAt" IS NULL
      AND "finishedAt" IS NULL AND failure IS NULL
    WHEN 'PROCESSING' THEN attempts > 0 AND "leaseToken" IS NOT NULL AND "leaseExpiresAt" IS NOT NULL
      AND "finishedAt" IS NULL AND failure IS NULL
    WHEN 'RETRY' THEN attempts BETWEEN 1 AND 9 AND "leaseToken" IS NULL AND "leaseExpiresAt" IS NULL
      AND "finishedAt" IS NULL AND failure IN ('TRANSIENT', 'LEASE_EXPIRED') AND failure IS NOT NULL
    WHEN 'COMPLETED' THEN attempts > 0 AND "leaseToken" IS NULL AND "leaseExpiresAt" IS NULL
      AND "finishedAt" IS NOT NULL AND failure IS NULL
    WHEN 'FAILED' THEN attempts > 0 AND "leaseToken" IS NULL AND "leaseExpiresAt" IS NULL
      AND "finishedAt" IS NOT NULL AND failure IS NOT NULL
  END
);
ALTER TABLE "CorrelationFinding" ADD CHECK ("firstEventId" < "secondEventId");

CREATE FUNCTION guardian_correlation_pin_job() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.id, NEW."endpointId", NEW."ownerId", NEW."anchorEventId", NEW."ruleVersionId")
       IS DISTINCT FROM (OLD.id, OLD."endpointId", OLD."ownerId", OLD."anchorEventId", OLD."ruleVersionId")
       OR OLD.status IN ('COMPLETED', 'FAILED') THEN
      RAISE EXCEPTION 'Correlation job provenance or terminal state is immutable' USING ERRCODE = '23514';
    END IF;
  ELSIF NOT EXISTS (
    SELECT 1 FROM "Event" e JOIN "CorrelationRuleVersion" r ON r.id = NEW."ruleVersionId"
    WHERE e.id = NEW."anchorEventId" AND e."endpointId" = NEW."endpointId" AND e."schemaVersion" = 1
      AND e.category = r."anchorCategory"::text AND e."eventType" = r."anchorType"::text
  ) THEN
    RAISE EXCEPTION 'Correlation anchor is outside rule scope' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CorrelationJob_pin" BEFORE INSERT OR UPDATE ON "CorrelationJob"
  FOR EACH ROW EXECUTE FUNCTION guardian_correlation_pin_job();

CREATE FUNCTION guardian_correlation_check_finding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  anchor_id uuid;
BEGIN
  SELECT j."anchorEventId" INTO anchor_id FROM "CorrelationJob" j
  WHERE j.id = NEW."jobId" AND j."endpointId" = NEW."endpointId" AND j."ownerId" = NEW."ownerId"
    AND j."ruleVersionId" = NEW."ruleVersionId" AND j.status = 'PROCESSING'
    AND j."leaseExpiresAt" > clock_timestamp()
  FOR UPDATE;
  IF anchor_id IS NULL OR anchor_id NOT IN (NEW."firstEventId", NEW."secondEventId") OR NOT EXISTS (
    SELECT 1
    FROM "Event" a JOIN "Event" b ON b."endpointId" = a."endpointId"
    JOIN "CorrelationRuleVersion" r ON r.id = NEW."ruleVersionId"
    WHERE a.id = anchor_id AND a."endpointId" = NEW."endpointId"
      AND b.id = CASE WHEN anchor_id = NEW."firstEventId" THEN NEW."secondEventId" ELSE NEW."firstEventId" END
      AND a."schemaVersion" = 1 AND b."schemaVersion" = 1
      AND a.category = r."anchorCategory"::text AND a."eventType" = r."anchorType"::text
      AND b.category = r."candidateCategory"::text AND b."eventType" = r."candidateType"::text
      AND NEW.relationship = r.relationship
      AND abs(extract(epoch FROM (a."occurredAt" - b."occurredAt"))) * 1000 <= r."windowMs"
      AND octet_length(jsonb_build_object('firstEventId', NEW."firstEventId",
        'secondEventId', NEW."secondEventId", 'relationship', NEW.relationship)::text) <= r."maxEvidenceBytes"
  ) THEN
    RAISE EXCEPTION 'Correlation finding is outside job or rule scope' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CorrelationFinding_scope" BEFORE INSERT ON "CorrelationFinding"
  FOR EACH ROW EXECUTE FUNCTION guardian_correlation_check_finding();

CREATE TRIGGER "CorrelationRule_immutable" BEFORE UPDATE OR DELETE ON "CorrelationRule"
  FOR EACH ROW EXECUTE FUNCTION guardian_detection_immutable();
CREATE TRIGGER "CorrelationRuleVersion_immutable" BEFORE UPDATE OR DELETE ON "CorrelationRuleVersion"
  FOR EACH ROW EXECUTE FUNCTION guardian_detection_immutable();
CREATE TRIGGER "CorrelationFinding_immutable" BEFORE UPDATE OR DELETE ON "CorrelationFinding"
  FOR EACH ROW EXECUTE FUNCTION guardian_detection_immutable();

COMMIT;
