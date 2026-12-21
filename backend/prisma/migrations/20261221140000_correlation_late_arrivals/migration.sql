BEGIN;

ALTER TABLE "CorrelationJob"
  ADD COLUMN generation INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "triggerEventId" UUID,
  ADD CONSTRAINT "CorrelationJob_generation_shape" CHECK (
    (generation = 0 AND "triggerEventId" IS NULL)
    OR (generation = 1 AND "triggerEventId" IS NOT NULL AND "triggerEventId" <> "anchorEventId")
  ),
  ADD CONSTRAINT "CorrelationJob_endpointId_triggerEventId_fkey"
    FOREIGN KEY ("endpointId", "triggerEventId") REFERENCES "Event" ("endpointId", id) ON DELETE RESTRICT ON UPDATE RESTRICT;

CREATE UNIQUE INDEX "CorrelationJob_anchor_version_generation_key"
  ON "CorrelationJob" ("anchorEventId", "ruleVersionId", generation);
DROP INDEX "CorrelationJob_anchorEventId_ruleVersionId_key";

DROP INDEX "CorrelationFinding_identity_key";
CREATE UNIQUE INDEX "CorrelationFinding_identity_key"
  ON "CorrelationFinding" ("endpointId", "ruleVersionId", "firstEventId", "secondEventId", relationship);

CREATE OR REPLACE FUNCTION guardian_correlation_pin_job() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.id, NEW."endpointId", NEW."ownerId", NEW."anchorEventId", NEW."ruleVersionId", NEW.generation, NEW."triggerEventId")
       IS DISTINCT FROM
       (OLD.id, OLD."endpointId", OLD."ownerId", OLD."anchorEventId", OLD."ruleVersionId", OLD.generation, OLD."triggerEventId")
       OR OLD.status IN ('COMPLETED', 'FAILED') THEN
      RAISE EXCEPTION 'Correlation job provenance or terminal state is immutable' USING ERRCODE = '23514';
    END IF;
  ELSIF NOT EXISTS (
    SELECT 1 FROM "Event" e JOIN "CorrelationRuleVersion" r ON r.id = NEW."ruleVersionId"
    WHERE e.id = NEW."anchorEventId" AND e."endpointId" = NEW."endpointId" AND e."schemaVersion" = 1
      AND e.category = r."anchorCategory"::text AND e."eventType" = r."anchorType"::text
  ) THEN
    RAISE EXCEPTION 'Correlation anchor is outside rule scope' USING ERRCODE = '23514';
  ELSIF NEW.generation = 1 AND NOT EXISTS (
    SELECT 1 FROM "CorrelationJob" original
    JOIN "Event" a ON a.id = original."anchorEventId" AND a."endpointId" = original."endpointId"
    JOIN "Event" b ON b.id = NEW."triggerEventId" AND b."endpointId" = a."endpointId"
    JOIN "CorrelationRuleVersion" r ON r.id = original."ruleVersionId"
    WHERE original."anchorEventId" = NEW."anchorEventId" AND original."ruleVersionId" = NEW."ruleVersionId"
      AND original."ownerId" = NEW."ownerId" AND original.generation = 0
      AND b."schemaVersion" = 1 AND b.category = r."candidateCategory"::text
      AND b."eventType" = r."candidateType"::text
      AND abs(extract(epoch FROM (a."occurredAt" - b."occurredAt"))) * 1000 <= r."windowMs"
  ) THEN
    RAISE EXCEPTION 'Correlation reconciliation trigger is outside rule scope' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

COMMIT;
