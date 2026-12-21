ALTER TABLE "CorrelationRuleVersion" ADD COLUMN "investigationGuidance" VARCHAR(1000),
  ADD CHECK ("investigationGuidance" IS NULL OR length(btrim("investigationGuidance")) > 0);
