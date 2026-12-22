const { z } = require('zod');

const id = z.uuid().transform((value) => value.toLowerCase());
const request = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('DIAGNOSTICS'),
    schemaVersion: z.literal(1),
    parameters: z.strictObject({ profile: z.literal('HEALTH') }),
    requestId: id,
    endpointId: id,
    expiresAt: z.iso.datetime({ precision: 3 }).pipe(z.coerce.date()),
  }),
]);

module.exports = { request, id };
