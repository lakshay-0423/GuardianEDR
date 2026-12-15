BEGIN;

ALTER TABLE "Event"
    ADD COLUMN "producerEventId" UUID,
    ADD COLUMN "schemaVersion" INTEGER,
    ADD COLUMN "category" VARCHAR(32),
    ADD COLUMN "source" VARCHAR(64),
    ADD CONSTRAINT "Event_envelope_metadata_check" CHECK (
        ("producerEventId" IS NULL AND "schemaVersion" IS NULL AND "category" IS NULL AND "source" IS NULL)
        OR ("producerEventId" IS NOT NULL AND "schemaVersion" IS NOT NULL AND "category" IS NOT NULL AND "source" IS NOT NULL)
    );

CREATE UNIQUE INDEX "Event_endpointId_producerEventId_key" ON "Event"("endpointId", "producerEventId");

COMMIT;
