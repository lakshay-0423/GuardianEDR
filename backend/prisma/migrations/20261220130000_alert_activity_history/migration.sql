BEGIN;

CREATE TYPE "AlertActivityType" AS ENUM ('ALERT_CREATED', 'STATUS_CHANGED');
CREATE TYPE "AlertActivityActorType" AS ENUM ('USER', 'SYSTEM');

ALTER TABLE "AlertStatusTransition"
  ADD COLUMN "type" "AlertActivityType" NOT NULL DEFAULT 'STATUS_CHANGED',
  ADD COLUMN "actorType" "AlertActivityActorType" NOT NULL DEFAULT 'USER',
  ALTER COLUMN "actorId" DROP NOT NULL,
  ALTER COLUMN "previousStatus" DROP NOT NULL,
  DROP CONSTRAINT "AlertStatusTransition_revision_check",
  ADD CONSTRAINT "AlertActivity_shape" CHECK (
    ("type" = 'ALERT_CREATED' AND "actorType" = 'SYSTEM' AND "actorId" IS NULL
      AND "revision" = 0 AND "requestId" = "alertId" AND "previousStatus" IS NULL AND "reason" IS NULL)
    OR
    ("type" = 'STATUS_CHANGED' AND "actorType" = 'USER' AND "actorId" IS NOT NULL
      AND "actorId" = "ownerId" AND "revision" > 0 AND "previousStatus" IS NOT NULL)
  );

-- Protect the creation operation ID from an arbitrary client request ID on a status change.
ALTER TABLE "AlertStatusTransition" DROP CONSTRAINT "AlertStatusTransition_alertId_requestId_key",
  ADD CONSTRAINT "AlertStatusTransition_alertId_type_requestId_key" UNIQUE ("alertId", "type", "requestId");

CREATE FUNCTION guardian_alert_record_creation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  alert_owner uuid;
BEGIN
  SELECT "ownerId" INTO alert_owner FROM "Endpoint" WHERE "id" = NEW."endpointId" FOR SHARE;
  IF alert_owner IS NOT NULL THEN
    INSERT INTO "AlertStatusTransition"
      ("id", "alertId", "ownerId", "actorType", "type", "requestId", "revision", "status", "changedAt")
    VALUES (gen_random_uuid(), NEW."id", alert_owner, 'SYSTEM', 'ALERT_CREATED', NEW."id", 0, NEW."status", clock_timestamp());
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "Alert_record_creation"
  AFTER INSERT ON "Alert"
  FOR EACH ROW EXECUTE FUNCTION guardian_alert_record_creation();

CREATE TRIGGER "AlertStatusTransition_no_truncate"
  BEFORE TRUNCATE ON "AlertStatusTransition"
  FOR EACH STATEMENT EXECUTE FUNCTION guardian_detection_immutable();

COMMIT;
