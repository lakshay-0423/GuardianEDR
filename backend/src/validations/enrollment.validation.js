const { z } = require('zod');
const { tokenPattern } = require('../utils/enrollmentTokens');

const enrollmentTokenSchema = z.string().length(43).regex(tokenPattern);
const createEnrollmentTokenSchema = z.object({
  expiresInMinutes: z.number().int().min(1).max(1440).default(15),
  label: z.string().trim().min(1).max(80).optional(),
}).strict();
const enrollmentTokenIdSchema = z.object({ id: z.string().uuid() }).strict();

module.exports = { createEnrollmentTokenSchema, enrollmentTokenIdSchema, enrollmentTokenSchema };
