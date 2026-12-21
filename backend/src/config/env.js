const { z } = require('zod');
const { isIP } = require('node:net');
const { MAX_TELEMETRY_BATCH_EVENTS } = require('../validations/telemetry.validation');
const integer = (minimum, maximum, fallback) => z.coerce.number().int().min(minimum).max(maximum).default(fallback);
const flag = () => z.stringbool({ truthy: ['true'], falsy: ['false'] }).default(false);
const uuid = z.uuid();
const correlationRules = z.string().max(600).default('').transform((value) => value.trim()
  ? value.toLowerCase().split(',').map((entry) => entry.trim().split(':')) : [])
  .pipe(z.array(z.tuple([uuid, uuid])).max(8))
  .refine((pairs) => new Set(pairs.map((pair) => pair.join(':'))).size === pairs.length, 'Duplicate owner/version entry');
const validOrigin = (value) => {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && value === url.origin;
  } catch { return false; }
};

const environmentSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  CORS_ORIGIN: z.string().url().default('http://localhost:3000'),
  DATABASE_URL: z.string().url().optional(),
  JWT_SECRET: z.string().min(32).optional(),
  JWT_ACCESS_SECRET: z.string().min(32).optional(),
  JWT_REFRESH_SECRET: z.string().min(32).optional(),
  JWT_ACCESS_EXPIRES_IN: z.string().regex(/^\d+[smhd]$/).default('15m'),
  JWT_REFRESH_EXPIRES_IN: z.string().regex(/^\d+[smhd]$/).default('7d'),
  BCRYPT_SALT_ROUNDS: z.coerce.number().int().min(10).max(14).default(12),
  AGENT_JWT_SECRET: z.string().min(32).optional(),
  AGENT_HEARTBEAT_INTERVAL_SECONDS: z.coerce.number().int().min(30).max(86400).default(300),
  AGENT_ACCESS_SECONDS: integer(30, 1800, 900),
  AGENT_RENEWAL_DAYS: integer(1, 90, 30),
  ENDPOINT_OFFLINE_THRESHOLD_SECONDS: z.coerce.number().int().min(1).max(604800).default(900),
  ENDPOINT_STATUS_CHECK_INTERVAL_SECONDS: z.coerce.number().int().min(1).max(3600).default(60),
  DETECTION_SCHEDULING_ENABLED: z.stringbool({ truthy: ['true'], falsy: ['false'] }).default(false),
  DETECTION_WORKER_ENABLED: z.stringbool({ truthy: ['true'], falsy: ['false'] }).default(false),
  DETECTION_POLL_MS: integer(50, 60000, 1000),
  DETECTION_CLAIM_BATCH: integer(1, 16, 4),
  DETECTION_CONCURRENCY: integer(1, 8, 2),
  DETECTION_LEASE_MS: integer(1000, 300000, 30000),
  DETECTION_MAX_ATTEMPTS: integer(1, 20, 5),
  DETECTION_BACKOFF_BASE_MS: integer(50, 30000, 500),
  DETECTION_BACKOFF_MAX_MS: integer(50, 300000, 30000),
  CORRELATION_SCHEDULING_ENABLED: flag(),
  CORRELATION_WORKER_ENABLED: flag(),
  CORRELATION_OWNER_VERSIONS: correlationRules,
  CORRELATION_POLL_MS: integer(100, 60000, 1000),
  CORRELATION_CONCURRENCY: integer(1, 2, 1),
  CORRELATION_LEASE_MS: integer(1000, 300000, 30000),
  CORRELATION_SETTLE_MS: integer(0, 30000, 2000),
  CORRELATION_OWNER_PENDING_LIMIT: integer(MAX_TELEMETRY_BATCH_EVENTS, 2048, 1024),
  ENROLLMENT_ALLOW_LOOPBACK_HTTP: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  ENROLLMENT_TRUSTED_PROXY_IP: z.string().refine((value) => isIP(value) !== 0, 'Expected a proxy IP address').optional(),
  WS_ALLOWED_ORIGINS: z.string().default('http://localhost:5173,http://127.0.0.1:5173')
    .transform((value) => value.split(',').map((origin) => origin.trim()))
    .refine((origins) => origins.length <= 32 && origins.every(validOrigin), 'Expected exact HTTP(S) origins'),
  WS_TICKET_SECONDS: integer(1, 60, 30),
  WS_TICKET_LIMIT: integer(1, 10000, 512),
  WS_USER_TICKETS: integer(1, 100, 8),
  WS_TICKETS_PER_MINUTE: integer(1, 120, 24),
  WS_CONNECTION_LIMIT: integer(1, 2000, 256),
  WS_PENDING_LIMIT: integer(1, 200, 32),
  WS_USER_CONNECTIONS: integer(1, 50, 5),
  WS_AUTH_TIMEOUT_MS: integer(100, 10000, 5000),
  WS_MAX_PAYLOAD_BYTES: integer(256, 16384, 4096),
  WS_MAX_BUFFER_BYTES: integer(256, 1048576, 262144),
  WS_PING_INTERVAL_MS: integer(100, 60000, 30000),
  WS_MAX_AGE_SECONDS: integer(1, 86400, 1800),
}).superRefine((environment, context) => {
  if (environment.CORRELATION_SCHEDULING_ENABLED && !environment.CORRELATION_OWNER_VERSIONS.length) {
    context.addIssue({ code: 'custom', path: ['CORRELATION_OWNER_VERSIONS'], message: 'Configure at least one owner and version before scheduling' });
  }
  const ownerPins = new Map();
  for (const [owner] of environment.CORRELATION_OWNER_VERSIONS) ownerPins.set(owner, (ownerPins.get(owner) ?? 0) + 1);
  if (MAX_TELEMETRY_BATCH_EVENTS * Math.max(0, ...ownerPins.values()) > environment.CORRELATION_OWNER_PENDING_LIMIT) {
    context.addIssue({ code: 'custom', path: ['CORRELATION_OWNER_PENDING_LIMIT'], message: 'Must cover one full batch at maximum configured rule fan-out' });
  }
  if (environment.DETECTION_BACKOFF_BASE_MS > environment.DETECTION_BACKOFF_MAX_MS) {
    context.addIssue({ code: 'custom', path: ['DETECTION_BACKOFF_MAX_MS'], message: 'Must cover the base retry delay' });
  }
  if (environment.ENDPOINT_OFFLINE_THRESHOLD_SECONDS
    < 2 * environment.AGENT_HEARTBEAT_INTERVAL_SECONDS + environment.ENDPOINT_STATUS_CHECK_INTERVAL_SECONDS) {
    context.addIssue({
      code: 'custom',
      path: ['ENDPOINT_OFFLINE_THRESHOLD_SECONDS'],
      message: 'Offline threshold must cover two heartbeat intervals and one status check interval',
    });
  }
  if (environment.NODE_ENV === 'production' && environment.WS_ALLOWED_ORIGINS?.some((origin) => !origin.startsWith('https://'))) {
    context.addIssue({ code: 'custom', path: ['WS_ALLOWED_ORIGINS'], message: 'Production origins must use HTTPS' });
  }
  if (!environment.JWT_ACCESS_SECRET && !environment.JWT_SECRET) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['JWT_ACCESS_SECRET'],
      message: 'JWT_ACCESS_SECRET or JWT_SECRET is required',
    });
  }

  if (!environment.JWT_REFRESH_SECRET && !environment.JWT_SECRET) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['JWT_REFRESH_SECRET'],
      message: 'JWT_REFRESH_SECRET or JWT_SECRET is required',
    });
  }
});

const parsedEnvironment = environmentSchema.safeParse(process.env);

if (!parsedEnvironment.success) {
  throw new Error(`Invalid environment configuration: ${parsedEnvironment.error.message}`);
}

module.exports = Object.freeze({
  ...parsedEnvironment.data,
  JWT_ACCESS_SECRET: parsedEnvironment.data.JWT_ACCESS_SECRET ?? parsedEnvironment.data.JWT_SECRET,
  JWT_REFRESH_SECRET: parsedEnvironment.data.JWT_REFRESH_SECRET ?? parsedEnvironment.data.JWT_SECRET,
});
