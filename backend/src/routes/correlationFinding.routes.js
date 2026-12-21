const { z } = require('zod');
const { CorrelationRelationship } = require('@prisma/client');
const router = require('express').Router();
const prisma = require('../config/prisma');
const authenticate = require('../middleware/authenticate');
const { validateQuery, validateParams } = require('../middleware/validate');
const { getDashboardEndpointFilter } = require('../services/endpointAccess.service');
const asyncHandler = require('../utils/asyncHandler');
const HttpError = require('../utils/httpError');

const positive = (max, fallback) => z.string().regex(/^[1-9]\d{0,2}$/).transform(Number).pipe(z.number().max(max)).default(fallback);
const filters = z.strictObject({
  page: positive(100, 1), limit: positive(50, 20), endpointId: z.uuid().optional(),
  relationship: z.enum(CorrelationRelationship).optional(),
  from: z.iso.datetime({ offset: true }).optional(), to: z.iso.datetime({ offset: true }).optional(),
}).refine(({ from, to }) => !from || !to || Date.parse(from) <= Date.parse(to), 'Invalid evaluation range');
const scope = (ownerId) => ({ ownerId, job: { endpoint: { is: getDashboardEndpointFilter(ownerId) } } });
const ruleFields = { id: true, rule: { select: { key: true } }, version: true, severity: true, confidence: true };
const entry = { id: true, relationship: true, evaluatedAt: true, endpointId: true, job: { select: {
  endpoint: { select: { id: true, hostname: true } }, ruleVersion: { select: ruleFields },
} } };
const event = { id: true, category: true, source: true, eventType: true, occurredAt: true, createdAt: true };
const shape = ({ job, ...finding }) => ({ ...finding, endpoint: job.endpoint, rule: job.ruleVersion });
const evidenceFields = ['anchorId', 'eventId', 'deltaMs', 'outcome', 'identity', 'strength', 'code', 'supporting', 'missing', 'conflicting', 'detailsOmitted'];
const atom = (value) => typeof value === 'string' ? value.slice(0, 120)
  : (typeof value === 'boolean' || Number.isFinite(value) ? value : null);
const projectEvidence = (data) => data && Object.fromEntries(evidenceFields.filter((field) => Object.hasOwn(data, field))
  .map((field) => [field, Array.isArray(data[field]) ? data[field].slice(0, 24).map(atom) : atom(data[field])]));

router.use(authenticate);
router.get('/', validateQuery(filters), asyncHandler(async (req, res) => {
  const { page, limit, endpointId, relationship, from, to } = req.validatedQuery;
  const rows = await prisma.correlationFinding.findMany({
    where: { ...scope(req.auth.userId), endpointId, relationship,
      ...(from || to ? { evaluatedAt: { gte: from && new Date(from), lte: to && new Date(to) } } : {}) },
    select: entry, orderBy: [{ evaluatedAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * limit, take: limit + 1,
  });
  res.json({ success: true, data: { entries: rows.slice(0, limit).map(shape), page, limit, hasMore: rows.length > limit } });
}));
router.get('/:id', validateParams(z.strictObject({ id: z.uuid() })), asyncHandler(async (req, res) => {
  const row = await prisma.correlationFinding.findFirst({ where: { id: req.params.id, ...scope(req.auth.userId) }, select: {
    ...entry, evidence: true, first: { select: event }, second: { select: event },
    job: { select: { ...entry.job.select, result: true, ruleVersion: { select: {
      ...ruleFields, windowMs: true, limitations: true, investigationGuidance: true, severityRationale: true, confidenceRationale: true,
    } } } },
  } });
  if (!row) throw new HttpError(404, 'Correlation finding not found');
  res.json({ success: true, data: {
    ...shape(row), evidence: projectEvidence(row.evidence),
    coverage: row.job.result ? { incomplete: row.job.result.incomplete === true,
      omitted: Number.isSafeInteger(row.job.result.omitted) ? row.job.result.omitted : null } : null,
  } });
}));

module.exports = router;
