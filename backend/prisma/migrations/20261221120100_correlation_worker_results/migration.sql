BEGIN;

ALTER TABLE "CorrelationJob" DROP CONSTRAINT "CorrelationJob_check";
ALTER TABLE "CorrelationJob" ADD COLUMN result JSONB,
  ADD CONSTRAINT "CorrelationJob_runtime_state" CHECK (attempts BETWEEN 0 AND 10 AND
    CASE status
      WHEN 'PENDING' THEN attempts = 0 AND "leaseToken" IS NULL AND "leaseExpiresAt" IS NULL
        AND "finishedAt" IS NULL AND failure IS NULL
      WHEN 'PROCESSING' THEN attempts > 0 AND "leaseToken" IS NOT NULL AND "leaseExpiresAt" IS NOT NULL
        AND "finishedAt" IS NULL AND failure IS NULL
      WHEN 'RETRY' THEN attempts BETWEEN 1 AND 9 AND "leaseToken" IS NULL AND "leaseExpiresAt" IS NULL
        AND "finishedAt" IS NULL AND failure IN ('TRANSIENT', 'LEASE_EXPIRED', 'CANDIDATE_UNAVAILABLE') AND failure IS NOT NULL
      WHEN 'COMPLETED' THEN attempts > 0 AND "leaseToken" IS NULL AND "leaseExpiresAt" IS NULL
        AND "finishedAt" IS NOT NULL AND failure IS NULL
      WHEN 'FAILED' THEN attempts > 0 AND "leaseToken" IS NULL AND "leaseExpiresAt" IS NULL
        AND "finishedAt" IS NOT NULL AND failure IS NOT NULL
    END
  ),
  ADD CHECK (result IS NULL OR (status = 'COMPLETED' AND jsonb_typeof(result) = 'object' AND octet_length(result::text) <= 512));

ALTER TABLE "CorrelationFinding" ADD COLUMN evidence JSON,
  ADD CHECK (evidence IS NULL OR (json_typeof(evidence) = 'object' AND octet_length(evidence::text) <= 1024));

CREATE INDEX "CorrelationJob_owner_active_idx" ON "CorrelationJob" ("ownerId")
  WHERE status IN ('PENDING', 'RETRY', 'PROCESSING');
CREATE INDEX "CorrelationJob_failed_idx" ON "CorrelationJob" (failure)
  WHERE status = 'FAILED';

COMMIT;
