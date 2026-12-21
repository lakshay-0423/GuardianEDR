BEGIN;

-- CreateEnum
CREATE TYPE "InvestigationCaseStatus" AS ENUM ('OPEN', 'IN_PROGRESS', 'CLOSED');

-- CreateEnum
CREATE TYPE "CaseFindingKind" AS ENUM ('ALERT', 'DETECTION', 'CORRELATION_FINDING');

-- CreateEnum
CREATE TYPE "CaseActivityType" AS ENUM ('CREATED', 'STATUS_CHANGED', 'FINDING_LINKED', 'FINDING_UNLINKED');

-- CreateTable
CREATE TABLE "InvestigationCase" (
    "id" UUID NOT NULL,
    "ownerId" UUID NOT NULL,
    "creatorId" UUID NOT NULL,
    "endpointId" UUID NOT NULL,
    "requestId" UUID NOT NULL,
    "title" VARCHAR(160) NOT NULL,
    "description" VARCHAR(2000),
    "status" "InvestigationCaseStatus" NOT NULL DEFAULT 'OPEN',
    "revision" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "InvestigationCase_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CaseFinding" (
    "id" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "endpointId" UUID NOT NULL,
    "kind" "CaseFindingKind" NOT NULL,
    "alertId" UUID,
    "detectionId" UUID,
    "correlationId" UUID,
    "linkedRevision" INTEGER NOT NULL,
    "linkedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "unlinkedRevision" INTEGER,
    "unlinkedAt" TIMESTAMPTZ(3),

    CONSTRAINT "CaseFinding_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CaseActivity" (
    "id" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "actorId" UUID NOT NULL,
    "requestId" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "type" "CaseActivityType" NOT NULL,
    "previousStatus" "InvestigationCaseStatus",
    "status" "InvestigationCaseStatus",
    "associationId" UUID,
    "occurredAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CaseActivity_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "InvestigationCase_ownerId_createdAt_id_idx" ON "InvestigationCase"("ownerId", "createdAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "InvestigationCase_ownerId_requestId_key" ON "InvestigationCase"("ownerId", "requestId");

-- CreateIndex
CREATE UNIQUE INDEX "InvestigationCase_id_ownerId_key" ON "InvestigationCase"("id", "ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "InvestigationCase_id_endpointId_key" ON "InvestigationCase"("id", "endpointId");

-- CreateIndex
CREATE INDEX "CaseFinding_caseId_linkedRevision_idx" ON "CaseFinding"("caseId", "linkedRevision");
CREATE INDEX "CaseFinding_active_page_idx" ON "CaseFinding"("caseId", "linkedAt" DESC, id DESC) WHERE "unlinkedAt" IS NULL;

-- CreateIndex
CREATE UNIQUE INDEX "CaseFinding_caseId_id_key" ON "CaseFinding"("caseId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "CaseActivity_caseId_requestId_key" ON "CaseActivity"("caseId", "requestId");

-- CreateIndex
CREATE UNIQUE INDEX "CaseActivity_caseId_revision_key" ON "CaseActivity"("caseId", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "Alert_endpointId_id_key" ON "Alert"("endpointId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "CorrelationFinding_endpointId_id_key" ON "CorrelationFinding"("endpointId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Detection_endpointId_id_key" ON "Detection"("endpointId", "id");

-- AddForeignKey
ALTER TABLE "InvestigationCase" ADD CONSTRAINT "InvestigationCase_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "InvestigationCase" ADD CONSTRAINT "InvestigationCase_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "InvestigationCase" ADD CONSTRAINT "InvestigationCase_endpointId_ownerId_fkey" FOREIGN KEY ("endpointId", "ownerId") REFERENCES "Endpoint"("id", "ownerId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "CaseFinding" ADD CONSTRAINT "CaseFinding_caseId_endpointId_fkey" FOREIGN KEY ("caseId", "endpointId") REFERENCES "InvestigationCase"("id", "endpointId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "CaseFinding" ADD CONSTRAINT "CaseFinding_endpointId_alertId_fkey" FOREIGN KEY ("endpointId", "alertId") REFERENCES "Alert"("endpointId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "CaseFinding" ADD CONSTRAINT "CaseFinding_endpointId_detectionId_fkey" FOREIGN KEY ("endpointId", "detectionId") REFERENCES "Detection"("endpointId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "CaseFinding" ADD CONSTRAINT "CaseFinding_endpointId_correlationId_fkey" FOREIGN KEY ("endpointId", "correlationId") REFERENCES "CorrelationFinding"("endpointId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "CaseActivity" ADD CONSTRAINT "CaseActivity_caseId_actorId_fkey" FOREIGN KEY ("caseId", "actorId") REFERENCES "InvestigationCase"("id", "ownerId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "CaseActivity" ADD CONSTRAINT "CaseActivity_caseId_associationId_fkey" FOREIGN KEY ("caseId", "associationId") REFERENCES "CaseFinding"("caseId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "InvestigationCase" ADD CHECK (
  "creatorId" = "ownerId" AND revision >= 0 AND length(btrim(title)) > 0
  AND (description IS NULL OR length(btrim(description)) > 0)
);
ALTER TABLE "CaseFinding" ADD CHECK (
  ("kind" = 'ALERT' AND "alertId" IS NOT NULL AND "detectionId" IS NULL AND "correlationId" IS NULL)
  OR ("kind" = 'DETECTION' AND "alertId" IS NULL AND "detectionId" IS NOT NULL AND "correlationId" IS NULL)
  OR ("kind" = 'CORRELATION_FINDING' AND "alertId" IS NULL AND "detectionId" IS NULL AND "correlationId" IS NOT NULL)
), ADD CHECK ("linkedRevision" >= 0 AND (
  ("unlinkedAt" IS NULL AND "unlinkedRevision" IS NULL)
  OR ("unlinkedAt" IS NOT NULL AND "unlinkedRevision" > "linkedRevision" AND "unlinkedRevision" IS NOT NULL)
));
CREATE UNIQUE INDEX "CaseFinding_active_alert_key" ON "CaseFinding" ("caseId", "alertId")
  WHERE "unlinkedAt" IS NULL AND "alertId" IS NOT NULL;
CREATE UNIQUE INDEX "CaseFinding_active_detection_key" ON "CaseFinding" ("caseId", "detectionId")
  WHERE "unlinkedAt" IS NULL AND "detectionId" IS NOT NULL;
CREATE UNIQUE INDEX "CaseFinding_active_correlation_key" ON "CaseFinding" ("caseId", "correlationId")
  WHERE "unlinkedAt" IS NULL AND "correlationId" IS NOT NULL;

ALTER TABLE "CaseActivity" ADD CHECK ((
  (type = 'CREATED' AND revision = 0 AND status = 'OPEN' AND "previousStatus" IS NULL AND "associationId" IS NULL)
  OR (type = 'STATUS_CHANGED' AND revision > 0 AND "associationId" IS NULL AND (
    ("previousStatus" = 'OPEN' AND status IN ('IN_PROGRESS', 'CLOSED'))
    OR ("previousStatus" = 'IN_PROGRESS' AND status = 'CLOSED')
    OR ("previousStatus" = 'CLOSED' AND status = 'OPEN')
  ))
  OR (type IN ('FINDING_LINKED', 'FINDING_UNLINKED') AND revision > 0
    AND "associationId" IS NOT NULL AND "previousStatus" IS NULL AND status IS NULL)
) IS TRUE);

CREATE FUNCTION guardian_case_provenance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - ARRAY['status', 'revision', 'updatedAt'])
     IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'revision', 'updatedAt'])
     OR NEW.revision <> OLD.revision + 1
     OR (NEW.status <> OLD.status AND NOT (
       (OLD.status = 'OPEN' AND NEW.status IN ('IN_PROGRESS', 'CLOSED'))
       OR (OLD.status = 'IN_PROGRESS' AND NEW.status = 'CLOSED')
       OR (OLD.status = 'CLOSED' AND NEW.status = 'OPEN')
     )) THEN
    RAISE EXCEPTION 'Invalid case provenance or revision change' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "InvestigationCase_provenance" BEFORE UPDATE ON "InvestigationCase"
  FOR EACH ROW EXECUTE FUNCTION guardian_case_provenance();
CREATE TRIGGER "InvestigationCase_no_delete" BEFORE DELETE ON "InvestigationCase"
  FOR EACH ROW EXECUTE FUNCTION guardian_detection_immutable();

CREATE FUNCTION guardian_case_finding_provenance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."unlinkedAt" IS NOT NULL OR NEW."unlinkedAt" IS NULL
     OR (to_jsonb(NEW) - ARRAY['unlinkedAt','unlinkedRevision'])
       IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['unlinkedAt','unlinkedRevision']) THEN
    RAISE EXCEPTION 'Case finding provenance is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CaseFinding_provenance" BEFORE UPDATE ON "CaseFinding"
  FOR EACH ROW EXECUTE FUNCTION guardian_case_finding_provenance();
CREATE TRIGGER "CaseFinding_no_delete" BEFORE DELETE ON "CaseFinding"
  FOR EACH ROW EXECUTE FUNCTION guardian_detection_immutable();
CREATE TRIGGER "CaseActivity_immutable" BEFORE UPDATE OR DELETE ON "CaseActivity"
  FOR EACH ROW EXECUTE FUNCTION guardian_detection_immutable();
CREATE TRIGGER "CaseActivity_no_truncate" BEFORE TRUNCATE ON "CaseActivity"
  FOR EACH STATEMENT EXECUTE FUNCTION guardian_detection_immutable();
CREATE TRIGGER "CaseFinding_no_truncate" BEFORE TRUNCATE ON "CaseFinding"
  FOR EACH STATEMENT EXECUTE FUNCTION guardian_detection_immutable();

COMMIT;
