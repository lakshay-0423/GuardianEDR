const { z } = require('zod');
const { InvestigationCaseStatus, CaseFindingKind, CaseActivityType } = require('@prisma/client');
const router = require('express').Router();
const authenticate = require('../middleware/authenticate');
const validateBody = require('../middleware/validate');
const { validateParams, validateQuery } = validateBody;
const asyncHandler = require('../utils/asyncHandler');
const cases = require('../services/investigationCase.service');
const timeline = require('../controllers/investigationTimeline.controller');

const uuid = z.uuid().transform((value) => value.toLowerCase());
const params = z.strictObject({ id: uuid });
const associationParams = z.strictObject({ id: uuid, associationId: uuid });
const text = (max) => z.string().max(max).trim().min(1).refine((value) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value));
const kind = z.enum(CaseFindingKind);
const ref = z.strictObject({ kind, findingId: uuid });
const lifecycle = z.enum(InvestigationCaseStatus);
const limit = z.string().regex(/^[1-9]\d?$/).transform(Number).pipe(z.number().max(50)).default(20);
const page = z.string().regex(/^[1-9]\d{0,2}$/).transform(Number).pipe(z.number().max(100)).default(1);
const before = z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(z.number().max(2147483647)).optional();
const base = { requestId: uuid, expectedRevision: z.number().int().min(0).max(2147483646) };
const create = z.strictObject({ requestId: uuid, endpointId: uuid, title: text(160), description: text(2000).optional(),
  findings: z.array(ref).max(20).default([]).refine((refs) =>
    new Set(refs.map(({ kind: type, findingId }) => type + ':' + findingId)).size === refs.length, 'Duplicate finding reference') });

router.use(authenticate);
router.get('/', validateQuery(z.strictObject({ limit, page, status: lifecycle.optional(), endpointId: uuid.optional() })),
  asyncHandler(async (req, res) => res.json({ success: true, data: await cases.listCases(req.auth.userId, req.validatedQuery) })));
router.post('/', validateBody(create), asyncHandler(async (req, res) => {
  const data = await cases.createCase(req.auth.userId, req.body);
  res.status(data.replayed ? 200 : 201).json({ success: true, data });
}));
router.get('/summary', asyncHandler(async (req, res) => {
  res.json({ success: true, data: await cases.summary(req.auth.userId) });
}));
router.get('/:id', validateParams(params), asyncHandler(async (req, res) => {
  res.json({ success: true, data: await cases.getCase(req.auth.userId, req.params.id) });
}));
router.get('/:id/timeline', validateParams(params), ...timeline('case'));
router.get('/:id/findings', validateParams(params), validateQuery(z.strictObject({ limit, page, kind: kind.optional() })),
  asyncHandler(async (req, res) => res.json({
    success: true, data: await cases.listFindings(req.auth.userId, req.params.id, req.validatedQuery),
  })));
router.get('/:id/activity', validateParams(params), validateQuery(z.strictObject({
  limit, type: z.enum(CaseActivityType).optional(),
  before,
})), asyncHandler(async (req, res) => res.json({
  success: true, data: await cases.listActivity(req.auth.userId, req.params.id, req.validatedQuery),
})));
router.get('/:id/notes', validateParams(params), validateQuery(z.strictObject({ limit, before })),
  asyncHandler(async (req, res) => res.json({
    success: true, data: await cases.listNotes(req.auth.userId, req.params.id, req.validatedQuery),
  })));
router.post('/:id/notes', validateParams(params), validateBody(z.strictObject({ ...base, text: text(2000) })),
  asyncHandler(async (req, res) => {
    const data = await cases.mutateCase(req.auth.userId, req.params.id, 'NOTE_ADDED', req.body);
    res.status(data.replayed ? 200 : 201).json({ success: true, data });
  }));
router.patch('/:id/status', validateParams(params), validateBody(z.strictObject({ ...base, status: lifecycle })),
  asyncHandler(async (req, res) => res.json({
    success: true, data: await cases.mutateCase(req.auth.userId, req.params.id, 'STATUS_CHANGED', req.body),
  })));
router.post('/:id/findings', validateParams(params), validateBody(z.strictObject({ ...base, ...ref.shape })),
  asyncHandler(async (req, res) => {
    const data = await cases.mutateCase(req.auth.userId, req.params.id, 'FINDING_LINKED', req.body);
    res.status(data.replayed ? 200 : 201).json({ success: true, data });
  }));
router.delete('/:id/findings/:associationId', validateParams(associationParams), validateBody(z.strictObject(base)),
  asyncHandler(async (req, res) => res.json({
    success: true, data: await cases.mutateCase(req.auth.userId, req.params.id, 'FINDING_UNLINKED',
      { ...req.body, associationId: req.params.associationId }),
  })));

module.exports = router;
