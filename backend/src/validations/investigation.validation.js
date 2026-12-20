const { z } = require('zod');
const { AlertSeverity, AlertStatus, DetectionConfidence } = require('@prisma/client');
const { eventLogQuerySchema } = require('./event.validation');

const integer = (max, fallback) => z.string().regex(/^[1-9]\d{0,3}$/)
  .transform(Number).pipe(z.number().int().max(max)).default(fallback);
const { category, eventType, from, to } = eventLogQuerySchema.shape;
const common = {
  endpointId: z.uuid().optional(), category, severity: z.enum(AlertSeverity).optional(),
  confidence: z.enum(DetectionConfidence).optional(), ruleId: z.uuid().optional(),
  from, to, page: integer(1000, 1), limit: integer(100, 25),
};
const validRange = (start, end) => !start || !end || start < end;
const alertFilters = z.strictObject({ ...common, status: z.enum(AlertStatus).optional() })
  .refine((q) => validRange(q.from, q.to), { path: ['to'], message: 'End must follow start' });
const detectionFilters = z.strictObject({
  ...common, eventType, ruleVersionId: z.uuid().optional(), occurredFrom: from, occurredTo: to,
  alerted: z.enum(['true', 'false']).transform((value) => value === 'true').optional(),
}).refine((q) => validRange(q.from, q.to) && validRange(q.occurredFrom, q.occurredTo),
  { message: 'Range ends must follow starts' });
const overviewFilters = z.strictObject({ days: z.enum(['1', '7', '30', '90']).transform(Number).default(7) });
const idParams = z.strictObject({ id: z.uuid() });

module.exports = { alertFilters, detectionFilters, overviewFilters, idParams };
