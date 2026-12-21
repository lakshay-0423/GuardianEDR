const { z } = require('zod');
const { isIP } = require('node:net');
const MAX_TELEMETRY_BATCH_EVENTS = 100;

const boundedText = (length) => z.string().max(length).refine((value) => !value.includes('\0'), 'NUL characters are unsupported');
const nullableText = (length) => boundedText(length).nullable();
const pid = z.number().int().min(1).max(2147483647);
const processPayload = (text, identifier) => z.object({
  processId: identifier,
  processName: text(255),
  executablePath: text(32767),
  parentProcessId: identifier.nullable(),
  parentProcessName: text(255),
  commandLine: text(32767),
  username: text(255),
}).strict();

const fileFields = {
  path: z.string().min(1).pipe(boundedText(32767)),
  fileName: z.string().min(1).pipe(boundedText(255)),
  extension: boundedText(255),
  fileSizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
};
const filePayload = z.object({ ...fileFields, previousPath: z.null() }).strict();
const fileDelete = z.object({ ...fileFields, fileSizeBytes: z.null(), previousPath: z.null() }).strict();
const fileRename = z.object({ ...fileFields, previousPath: fileFields.path }).strict();
const address = z.string().max(64).refine((value) => {
  if (isIP(value) === 0) return false;
  const scope = value.split('%')[1];
  return scope === undefined || (/^[0-9]{1,10}$/.test(scope) && Number(scope) <= 4294967295);
}, 'Expected an IP address with an optional numeric Windows scope');
const port = z.number().int().min(0).max(65535);
const networkPayload = z.object({
  localAddress: address,
  localPort: port,
  remoteAddress: address.nullable(),
  remotePort: port.nullable(),
  protocol: z.enum(['TCP', 'UDP']),
  direction: z.null(),
  processId: pid.nullable(),
  observationKind: z.enum(['TCP_LISTENER', 'TCP_CONNECTION', 'UDP_ENDPOINT']),
  state: z.enum(['Closed', 'Listen', 'SynSent', 'SynReceived', 'Established', 'FinWait1', 'FinWait2',
    'CloseWait', 'Closing', 'LastAck', 'TimeWait', 'DeleteTcb']).nullable(),
  processName: nullableText(255),
  addressFamily: z.enum(['IPv4', 'IPv6']),
}).strict().refine((item) => {
  const family = item.addressFamily === 'IPv4' ? 4 : 6;
  if (isIP(item.localAddress) !== family || (item.remoteAddress !== null && isIP(item.remoteAddress) !== family)
    || (item.remoteAddress === null) !== (item.remotePort === null)
    || (item.processId === null && item.processName !== null)) return false;
  if (item.observationKind === 'UDP_ENDPOINT')
    return item.protocol === 'UDP' && item.state === null && item.remoteAddress === null;
  if (item.protocol !== 'TCP') return false;
  if (item.observationKind === 'TCP_LISTENER') return item.state === 'Listen' && item.remoteAddress === null;
  return item.state !== 'Listen' && item.remotePort !== 0;
}, 'Network payload conflicts with the Windows observation contract');
const utcTimestamp = z.string().max(24).pipe(z.iso.datetime())
  .refine((value) => /T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value), 'Expected UTC seconds with up to three fractional digits');
const withinFutureLimit = (value) => +value <= Date.now() + 300000;
const securityPayload = z.object({
  channel: z.literal('Security'),
  provider: z.literal('Microsoft-Windows-Security-Auditing'),
  eventId: z.literal(4688),
  recordId: z.string().regex(/^(0|[1-9][0-9]{0,19})$/).pipe(
    z.string().refine((value) => BigInt(value) <= 18446744073709551615n),
  ).nullable(),
  eventVersion: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  processId: pid,
  processName: boundedText(255).refine((value) => value.trim() !== '' && !/[\\/]/.test(value)),
  parentProcessId: pid.nullable(),
  parentProcessName: boundedText(255).refine((value) => value.trim() !== '' && !/[\\/]/.test(value)).nullable(),
  observedAt: utcTimestamp,
}).strict().refine((value) => value.eventVersion === 2 || value.parentProcessName === null);

const processTypes = ['PROCESS_STARTED', 'PROCESS_TERMINATED'];
const registry = new Map([[1, new Map([
  ['PROCESS', {
    enabled: true,
    sources: ['windows.wmi', 'windows.process_snapshot'],
    types: new Map(processTypes.map((type) => [type, processPayload(nullableText, pid)])),
  }],
  ['FILE', {
    enabled: true, sources: ['windows.filesystemwatcher'],
    types: new Map([
      ['FILE_CREATED', filePayload], ['FILE_MODIFIED', filePayload],
      ['FILE_DELETED', fileDelete], ['FILE_RENAMED', fileRename],
    ]),
  }],
  ['NETWORK', {
    enabled: true, sources: ['windows.network'],
    types: new Map([['NETWORK_CONNECTION_OBSERVED', networkPayload]]),
  }],
  ['WINDOWS_SECURITY', {
    enabled: true, sources: ['windows.eventlog.security'],
    types: new Map([['SECURITY_EVENT_OBSERVED', securityPayload]]),
  }],
])]]);

const occurrence = utcTimestamp
  .transform((value) => new Date(value))
  .refine(withinFutureLimit, 'Occurrence exceeds the five-minute future tolerance');
const envelope = z.object({
  eventId: z.uuid().transform((value) => value.toLowerCase()),
  schemaVersion: z.number().int(),
  category: z.string().min(1).max(32),
  eventType: z.string().min(1).max(100),
  source: z.string().min(1).max(64),
  occurredAt: occurrence,
  payload: z.unknown(),
}).strict();
const legacy = z.object({
  eventType: z.enum(processTypes),
  timestamp: z.string().max(40).pipe(z.iso.datetime({ offset: true }))
    .transform((value) => new Date(value)).refine(withinFutureLimit),
  payload: processPayload((length) => z.string().trim().pipe(boundedText(length)).nullable(),
    z.number().int().positive()),
}).strict();

const normalizedSchema = (production) => envelope.transform((input, context) => {
  const version = registry.get(input.schemaVersion);
  const family = version?.get(input.category);
  const schema = family?.types.get(input.eventType);
  const issue = (field, message) => {
    context.addIssue({ code: 'custom', path: [field], message });
    return z.NEVER;
  };
  if (!version) return issue('schemaVersion', 'Unsupported schema version');
  if (!family) return issue('category', 'Unsupported telemetry category');
  if (!schema) return issue('eventType', 'Event type is unsupported for this category');
  if (!family.sources.includes(input.source)) return issue('source', 'Unsupported source for this category');
  if (production && !family.enabled) return issue('category', 'Ingestion is disabled for this category');
  const result = schema.safeParse(input.payload);
  if (!result.success) return issue('payload', 'Invalid telemetry payload for this event type');
  if (input.category === 'WINDOWS_SECURITY' && !withinFutureLimit(new Date(result.data.observedAt))) {
    return issue('payload', 'Invalid telemetry payload for this event type');
  }
  return { ...input, payload: result.data };
});

const productionSchema = normalizedSchema(true);
const agentTelemetrySchema = z.unknown().transform((input, context) => {
  const versioned = input && typeof input === 'object'
    && ['schemaVersion', 'eventId', 'category', 'source', 'occurredAt'].some((key) => Object.hasOwn(input, key));
  const result = (versioned ? productionSchema : legacy).safeParse(input);
  if (result.success) return result.data;
  for (const issue of result.error.issues) {
    context.addIssue({ code: 'custom', path: issue.path,
      message: issue.code === 'custom' ? issue.message : 'Invalid telemetry field' });
  }
  return z.NEVER;
});

const supportsTelemetry = (version, category, eventType, source) => {
  const family = registry.get(version)?.get(category);
  return Boolean(family?.enabled && family.types.has(eventType) && family.sources.includes(source));
};

const parsePersistedPayload = (version, category, type, payload) =>
  registry.get(version)?.get(category)?.types.get(type)?.safeParse(payload);

module.exports = { MAX_TELEMETRY_BATCH_EVENTS, agentTelemetrySchema, normalizedSchema, productionSchema, processTypes,
  supportsTelemetry, parsePersistedPayload };
