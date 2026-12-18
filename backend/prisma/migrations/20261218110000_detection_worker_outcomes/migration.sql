ALTER TABLE "DetectionJob" ADD COLUMN "indeterminateCount" INTEGER;
ALTER TABLE "DetectionJob" ADD CONSTRAINT "DetectionJob_indeterminate_count_check"
  CHECK ("indeterminateCount" IS NULL OR (status = 'COMPLETED' AND "indeterminateCount" >= 0));

CREATE INDEX "DetectionJob_pending_age_idx" ON "DetectionJob" ("createdAt", id)
  WHERE status IN ('PENDING', 'RETRY') AND mode = 'AUTOMATIC';
