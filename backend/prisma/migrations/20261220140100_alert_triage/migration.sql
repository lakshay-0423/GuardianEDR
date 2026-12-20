BEGIN;

CREATE TYPE "AlertDisposition" AS ENUM (
  'UNREVIEWED', 'SUSPICIOUS', 'BENIGN_EXPECTED_ACTIVITY', 'FALSE_POSITIVE', 'CONFIRMED_THREAT', 'INCONCLUSIVE'
);

CREATE TABLE "AlertNote" (
  "id" UUID PRIMARY KEY,
  "alertId" UUID NOT NULL REFERENCES "Alert"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "ownerId" UUID NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "authorId" UUID NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "requestId" UUID NOT NULL,
  "position" INTEGER NOT NULL CHECK ("position" > 0),
  "text" VARCHAR(2000) NOT NULL CHECK (length(btrim("text")) > 0),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  CHECK ("authorId" = "ownerId"),
  UNIQUE ("alertId", "requestId"),
  UNIQUE ("alertId", "position")
);

ALTER TABLE "AlertStatusTransition"
  ADD COLUMN "sequence" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "noteId" UUID UNIQUE REFERENCES "AlertNote"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD COLUMN "previousDisposition" "AlertDisposition",
  ADD COLUMN "disposition" "AlertDisposition",
  ALTER COLUMN "revision" DROP NOT NULL,
  ALTER COLUMN "status" DROP NOT NULL,
  DROP CONSTRAINT "AlertActivity_shape",
  DROP CONSTRAINT "AlertStatusTransition_alertId_revision_key";

-- The transaction holds an exclusive table lock while populating the new ordering field.
ALTER TABLE "AlertStatusTransition" DISABLE TRIGGER "AlertStatusTransition_immutable";
UPDATE "AlertStatusTransition" SET "sequence" = "revision";
ALTER TABLE "AlertStatusTransition" ENABLE TRIGGER "AlertStatusTransition_immutable";

ALTER TABLE "AlertStatusTransition"
  ADD CONSTRAINT "AlertStatusTransition_alertId_sequence_key" UNIQUE ("alertId", "sequence"),
  ADD CONSTRAINT "AlertActivity_shape" CHECK ((
    ("type" = 'ALERT_CREATED' AND "actorType" = 'SYSTEM' AND "actorId" IS NULL AND "sequence" = 0
      AND "revision" = 0 AND "requestId" = "alertId" AND "previousStatus" IS NULL AND "status" IS NOT NULL
      AND "reason" IS NULL AND "noteId" IS NULL AND "previousDisposition" IS NULL AND "disposition" IS NULL)
    OR
    ("actorType" = 'USER' AND "actorId" = "ownerId" AND "sequence" > 0 AND (
      ("type" = 'STATUS_CHANGED' AND "revision" > 0 AND "previousStatus" IS NOT NULL AND "status" IS NOT NULL
        AND "noteId" IS NULL AND "previousDisposition" IS NULL AND "disposition" IS NULL)
      OR
      ("type" = 'NOTE_ADDED' AND "revision" IS NULL AND "previousStatus" IS NULL AND "status" IS NULL
        AND "noteId" IS NOT NULL AND "reason" IS NULL AND "previousDisposition" IS NULL AND "disposition" IS NULL)
      OR
      ("type" = 'DISPOSITION_CHANGED' AND "revision" > 0 AND "previousStatus" IS NULL AND "status" IS NULL
        AND "noteId" IS NULL AND length(btrim("reason")) > 0 AND "previousDisposition" <> "disposition")
    ))
  ) IS TRUE);

CREATE FUNCTION guardian_alert_activity_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM "Alert" WHERE id = NEW."alertId" FOR UPDATE;
  SELECT COALESCE(max("sequence") + 1, CASE WHEN NEW."type" = 'ALERT_CREATED' THEN 0 ELSE 1 END)
    INTO NEW."sequence" FROM "AlertStatusTransition" WHERE "alertId" = NEW."alertId";
  IF NEW."type" = 'NOTE_ADDED' AND NOT EXISTS (
    SELECT 1 FROM "AlertNote" n WHERE n.id = NEW."noteId" AND n."alertId" = NEW."alertId"
      AND n."ownerId" = NEW."ownerId" AND n."authorId" = NEW."actorId" AND n."requestId" = NEW."requestId"
  ) THEN
    RAISE EXCEPTION 'Alert note activity does not match note' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "AlertActivity_order" BEFORE INSERT ON "AlertStatusTransition"
  FOR EACH ROW EXECUTE FUNCTION guardian_alert_activity_order();
CREATE TRIGGER "AlertNote_immutable" BEFORE UPDATE OR DELETE ON "AlertNote"
  FOR EACH ROW EXECUTE FUNCTION guardian_detection_immutable();
CREATE TRIGGER "AlertNote_no_truncate" BEFORE TRUNCATE ON "AlertNote"
  FOR EACH STATEMENT EXECUTE FUNCTION guardian_detection_immutable();

COMMIT;
