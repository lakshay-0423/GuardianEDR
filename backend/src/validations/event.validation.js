const { z } = require('zod');
const { processTypes } = require('./telemetry.validation');
const fileTypes = ['FILE_CREATED', 'FILE_MODIFIED', 'FILE_DELETED', 'FILE_RENAMED'];
const instant = z.string().max(24).pipe(z.iso.datetime()).transform((value) => new Date(value));

const eventLogQuerySchema = z.object({
  endpointId: z.string().uuid().optional(),
  category: z.enum(['PROCESS', 'FILE']).optional(),
  eventType: z.enum([...processTypes, ...fileTypes]).optional(),
  from: instant.optional(),
  to: instant.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  page: z.coerce.number().int().min(1).max(10000).default(1),
}).strict().refine(({ from, to }) => !from || !to || from < to, { path: ['to'], message: 'End must follow start' })
  .refine(({ category, eventType }) => !category || !eventType ||
    (category === 'FILE' ? fileTypes : processTypes).includes(eventType),
  { path: ['eventType'], message: 'Event type must match category' });

module.exports = { eventLogQuerySchema };
