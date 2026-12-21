BEGIN;

ALTER TYPE "CaseActivityType" ADD VALUE 'NOTE_ADDED';

CREATE TABLE "CaseNote" (
  id UUID NOT NULL,
  "caseId" UUID NOT NULL,
  "authorId" UUID NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  text VARCHAR(2000) NOT NULL CHECK (length(btrim(text)) > 0),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CaseNote_pkey" PRIMARY KEY (id),
  CONSTRAINT "CaseNote_caseId_authorId_fkey" FOREIGN KEY ("caseId", "authorId")
    REFERENCES "InvestigationCase" (id, "ownerId") ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE UNIQUE INDEX "CaseNote_caseId_id_key" ON "CaseNote" ("caseId", id);
CREATE UNIQUE INDEX "CaseNote_caseId_revision_key" ON "CaseNote" ("caseId", revision);

ALTER TABLE "CaseActivity" ADD COLUMN "noteId" UUID;
ALTER TABLE "CaseActivity" ADD CONSTRAINT "CaseActivity_caseId_noteId_fkey"
  FOREIGN KEY ("caseId", "noteId") REFERENCES "CaseNote" ("caseId", id) ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE UNIQUE INDEX "CaseActivity_caseId_noteId_key" ON "CaseActivity" ("caseId", "noteId");

ALTER TABLE "CaseActivity" DROP CONSTRAINT "CaseActivity_check",
  ADD CONSTRAINT "CaseActivity_shape" CHECK ((
    ("noteId" IS NOT NULL AND type::text = 'NOTE_ADDED' AND revision > 0
      AND status IS NULL AND "previousStatus" IS NULL AND "associationId" IS NULL)
    OR ("noteId" IS NULL AND (
      (type = 'CREATED' AND revision = 0 AND status = 'OPEN' AND "previousStatus" IS NULL AND "associationId" IS NULL)
      OR (type = 'STATUS_CHANGED' AND revision > 0 AND "associationId" IS NULL AND (
        ("previousStatus" = 'OPEN' AND status IN ('IN_PROGRESS', 'CLOSED'))
        OR ("previousStatus" = 'IN_PROGRESS' AND status = 'CLOSED')
        OR ("previousStatus" = 'CLOSED' AND status = 'OPEN')))
      OR (type IN ('FINDING_LINKED', 'FINDING_UNLINKED') AND revision > 0
        AND "associationId" IS NOT NULL AND "previousStatus" IS NULL AND status IS NULL)
    ))
  ) IS TRUE);

CREATE TRIGGER "CaseNote_immutable" BEFORE UPDATE OR DELETE ON "CaseNote"
  FOR EACH ROW EXECUTE FUNCTION guardian_detection_immutable();
CREATE TRIGGER "CaseNote_no_truncate" BEFORE TRUNCATE ON "CaseNote"
  FOR EACH STATEMENT EXECUTE FUNCTION guardian_detection_immutable();

COMMIT;
