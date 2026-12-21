BEGIN;

CREATE INDEX "Alert_endpointId_createdAt_id_idx" ON "Alert" ("endpointId", "createdAt", "id");
CREATE INDEX "Event_endpointId_occurredAt_id_idx" ON "Event" ("endpointId", "occurredAt", "id");
CREATE INDEX "CaseActivity_caseId_occurredAt_id_idx" ON "CaseActivity" ("caseId", "occurredAt", "id");

COMMIT;
