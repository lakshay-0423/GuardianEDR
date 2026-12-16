const { z } = require('zod');
const { processTypes } = require('./telemetry.validation');
const fileTypes = ['FILE_CREATED', 'FILE_MODIFIED', 'FILE_DELETED', 'FILE_RENAMED'];
const networkTypes = ['NETWORK_CONNECTION_OBSERVED'];
const securityTypes = ['SECURITY_EVENT_OBSERVED'];
const categoryTypes = { PROCESS: processTypes, FILE: fileTypes, NETWORK: networkTypes, WINDOWS_SECURITY: securityTypes };
const instant = z.string().max(24).pipe(z.iso.datetime()).transform((value) => new Date(value));

const eventLogQuerySchema = z.object({
  endpointId: z.string().uuid().optional(),
  category: z.enum(['PROCESS', 'FILE', 'NETWORK', 'WINDOWS_SECURITY']).optional(),
  eventType: z.enum([...processTypes, ...fileTypes, ...networkTypes, ...securityTypes]).optional(),
  protocol: z.enum(['TCP', 'UDP']).optional(),
  observationKind: z.enum(['TCP_LISTENER', 'TCP_CONNECTION', 'UDP_ENDPOINT']).optional(),
  eventVersion: z.enum(['0', '1', '2']).transform(Number).optional(),
  from: instant.optional(),
  to: instant.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  page: z.coerce.number().int().min(1).max(10000).default(1),
}).strict().refine(({ from, to }) => !from || !to || from < to, { path: ['to'], message: 'End must follow start' })
  .refine(({ category, eventType }) => !category || !eventType ||
    categoryTypes[category].includes(eventType),
  { path: ['eventType'], message: 'Event type must match category' })
  .refine(({ category, protocol, observationKind }) => category === 'NETWORK' || (!protocol && !observationKind),
    { path: ['category'], message: 'Network filters require the NETWORK category' })
  .refine(({ category, eventVersion }) => category === 'WINDOWS_SECURITY' || eventVersion === undefined,
    { path: ['category'], message: 'Event version requires the WINDOWS_SECURITY category' });

module.exports = { eventLogQuerySchema };
