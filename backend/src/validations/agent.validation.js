const { z } = require('zod');

const agentRegisterSchema = z.object({
  hostname: z.string().trim().min(1).max(255),
  operatingSystem: z.string().trim().min(1).max(100),
  architecture: z.string().trim().min(1).max(50),
  username: z.string().trim().min(1).max(255),
  agentVersion: z.string().trim().min(1).max(100),
  deviceUuid: z.string().uuid(),
}).strict();

const agentHeartbeatSchema = z.object({
  cpuUsage: z.number().min(0).max(100).nullish(),
  memoryUsage: z.number().min(0).max(100).nullish(),
  timestamp: z.string().max(40).pipe(z.iso.datetime({ offset: true })).optional(),
  streamId: z.uuid().transform((value) => value.toLowerCase()).optional(),
  sequence: z.number().int().min(1).max(2147483647).optional(),
}).strict().refine(
  ({ streamId, sequence }) => (streamId === undefined) === (sequence === undefined),
  { message: 'streamId and sequence must be supplied together', path: ['sequence'] },
);

module.exports = {
  agentHeartbeatSchema,
  agentRegisterSchema,
};
