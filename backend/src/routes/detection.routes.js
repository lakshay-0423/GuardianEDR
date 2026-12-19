const express = require('express');
const { z } = require('zod');
const authenticate = require('../middleware/authenticate');
const validateBody = require('../middleware/validate');
const { validateQuery } = require('../middleware/validate');
const asyncHandler = require('../utils/asyncHandler');
const { productionSchema } = require('../validations/telemetry.validation');
const { templates } = require('../services/ownerDetectionTemplates');
const service = require('../services/ownerDetection.service');

const uuid = z.uuid().transform((value) => value.toLowerCase());
const positive = (max, fallback) => z.string().regex(/^[1-9]\d{0,3}$/)
  .transform(Number).pipe(z.number().max(max)).default(fallback);
const page = z.strictObject({ page: positive(1000, 1), limit: positive(100, 25) });
const rule = z.strictObject({
  label: z.string().trim().min(1).max(48).refine((value) => !/[\x00-\x1f]/.test(value)),
  template: z.string().max(64),
  indicators: z.record(z.string().max(32), z.union([z.string().max(512), z.number().int(), z.array(z.string().max(255)).max(8)])),
});
const membership = z.strictObject({ ruleVersionId: uuid, enabled: z.boolean(), createAlert: z.boolean() })
  .refine(({ enabled, createAlert }) => enabled || !createAlert, 'Disabled rules cannot generate alerts');
const revision = z.strictObject({
  expectedRevisionId: uuid.nullable(), requestId: uuid, enabled: z.boolean(),
  rules: z.array(membership).max(32).refine((rules) => new Set(rules.map(({ ruleVersionId }) => ruleVersionId)).size === rules.length,
    'Rule versions must be distinct'),
});
const simulation = z.strictObject({ ruleVersionId: uuid, event: productionSchema });

const router = express.Router();
router.use(authenticate);
const read = (operation) => asyncHandler(async (req, res) => res.json({
  success: true, data: await operation(req.auth.userId, req.validatedQuery),
}));
const write = (operation, status = 200) => asyncHandler(async (req, res) => res.status(status).json({
  success: true, data: await operation(req.auth.userId, req.body),
}));
router.get('/templates', read(() => templates));
router.get('/rules', validateQuery(page), read(service.listRules));
router.post('/rules', validateBody(rule), write(service.createRule, 201));
router.post('/preview', validateBody(simulation), write(service.preview));
router.get('/policy', read(service.effective));
router.post('/policy', validateBody(revision), write(service.activate));
router.get('/history', validateQuery(page), read(service.listRevisions));
router.get('/audit', validateQuery(page), read(service.listAudit));

module.exports = router;
