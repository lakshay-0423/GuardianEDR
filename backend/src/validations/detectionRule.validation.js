const { z } = require('zod');
const { isProxy } = require('node:util').types;
const { supportsTelemetry } = require('./telemetry.validation');
const { canonicalAddress } = require('../utils/networkAddress');

const limits = Object.freeze({ bytes: 16384, nodes: 64, depth: 5, group: 16, list: 24, evidence: 8, eventTypes: 8 });
const text = (max) => z.string().max(max).refine((value) => !value.includes('\0'));
const integer = (min, max) => z.number().int().min(min).max(max);
const pid = integer(1, 2147483647);
const operators = Object.freeze({
  text: ['equals', 'notEquals', 'in', 'exists', 'contains', 'startsWith', 'endsWith'],
  enum: ['equals', 'notEquals', 'in', 'exists'],
  ip: ['equals', 'notEquals', 'in', 'exists'],
  number: ['equals', 'notEquals', 'in', 'exists', 'greaterThan', 'greaterThanOrEqual', 'lessThan', 'lessThanOrEqual'],
});
const field = (kind, value, nullable = false, types) => ({ kind, value, nullable, types });
const str = (length, nullable) => field('text', text(length), nullable);
const num = (schema, nullable) => field('number', schema, nullable);
const choice = (...values) => field('enum', z.enum(values));

// Keys are literal payload field identifiers. The evaluator must use only own properties.
const fields = new Map(Object.entries({
  PROCESS: {
    processId: num(pid), processName: str(255, true), parentProcessId: num(pid, true),
    parentProcessName: str(255, true), executablePath: str(512, true),
  },
  FILE: {
    path: str(512), fileName: str(255), extension: str(255),
    fileSizeBytes: field('number', integer(0, Number.MAX_SAFE_INTEGER), true, ['FILE_CREATED', 'FILE_MODIFIED', 'FILE_RENAMED']),
    previousPath: field('text', text(512), false, ['FILE_RENAMED']),
  },
  NETWORK: {
    addressFamily: choice('IPv4', 'IPv6'), protocol: choice('TCP', 'UDP'),
    observationKind: choice('TCP_LISTENER', 'TCP_CONNECTION', 'UDP_ENDPOINT'),
    localAddress: field('ip', text(64)), remoteAddress: field('ip', text(64), true),
    localPort: num(integer(0, 65535)), remotePort: num(integer(1, 65535), true),
    state: field('enum', z.enum(['Closed', 'Listen', 'SynSent', 'SynReceived', 'Established', 'FinWait1', 'FinWait2',
      'CloseWait', 'Closing', 'LastAck', 'TimeWait', 'DeleteTcb']), true),
    processId: num(pid, true), processName: str(255, true),
  },
  WINDOWS_SECURITY: {
    eventId: field('enum', z.literal(4688)), eventVersion: field('enum', integer(0, 2)),
    processId: num(pid), processName: str(255), parentProcessId: num(pid, true), parentProcessName: str(255, true),
  },
}).map(([category, entries]) => [category, new Map(Object.entries(entries))]));

const nullableRuleFields = (category, type) => [...(fields.get(category) ?? [])]
  .filter(([, spec]) => spec.nullable && (!spec.types || spec.types.includes(type)))
  .map(([name]) => name);

const group = z.strictObject({
  operator: z.enum(['all', 'any']),
  conditions: z.array(z.unknown()).min(1).max(limits.group),
});
const predicate = z.strictObject({ operator: z.string().max(32), field: z.string().max(32), value: z.unknown().optional() });
const unique = (schema) => schema.refine((items) => new Set(items).size === items.length, 'Duplicate values');
const explanationText = z.string().max(256).refine((value) => value.trim().length > 0 && !/[\x00-\x1f]/.test(value));
const definition = z.strictObject({
  key: z.string().max(100).regex(/^builtin\.[a-z0-9]+(?:[.-][a-z0-9]+)*$/),
  version: integer(1, 2147483647),
  grammarVersion: z.literal(1),
  title: text(255).refine((value) => value.trim().length > 0),
  description: text(1024),
  category: z.enum(['PROCESS', 'FILE', 'NETWORK', 'WINDOWS_SECURITY']),
  eventTypes: unique(z.array(text(100)).min(1).max(limits.eventTypes)),
  schemaVersions: z.tuple([z.literal(1)]),
  sources: unique(z.array(text(64)).min(1).max(4)),
  severity: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']),
  confidence: z.enum(['LOW', 'MEDIUM', 'HIGH']),
  explanationPolicy: z.strictObject({
    severityRationale: explanationText,
    confidenceRationale: explanationText,
    limitations: explanationText,
    guidance: explanationText,
  }).optional(),
  evidenceFields: unique(z.array(text(32)).max(limits.evidence)),
  condition: z.unknown(),
});

// Bound raw work before Zod traverses arrays or serializes the accepted tree.
const boundedJson = (input) => {
  const pending = [[input, 0]];
  let remaining = 2048;
  while (pending.length) {
    const [value, depth] = pending.pop();
    if (--remaining < 0 || depth > 14) return false;
    if (value === null || typeof value === 'boolean' || Number.isFinite(value)) continue;
    if (typeof value === 'string') {
      if (value.length > 1024) return false;
      continue;
    }
    if (typeof value !== 'object' || isProxy(value)) return false;
    const array = Array.isArray(value);
    if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)) return false;
    const keys = Reflect.ownKeys(value);
    if (keys.length > 25 || (array && keys.length !== value.length + 1)) return false;
    for (const key of keys) {
      if (array && key === 'length') continue;
      if (typeof key !== 'string' || key.length > 32 || ['__proto__', 'constructor', 'prototype'].includes(key)) return false;
      if (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)) return false;
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (!property.enumerable || !Object.hasOwn(property, 'value')) return false;
      pending.push([property.value, depth + 1]);
    }
  }
  return Buffer.byteLength(JSON.stringify(input)) <= limits.bytes;
};

const predicateAllowed = (node, spec) => {
  if (node.operator === 'ipEquals') {
    return spec && spec.kind === 'ip' && canonicalAddress(node.value) !== null;
  }
  if (!spec || !operators[spec.kind].includes(node.operator)) return false;
  if (node.operator === 'exists') return !Object.hasOwn(node, 'value');
  const operand = spec.value;
  if (node.operator === 'in') return unique(z.array(operand).min(1).max(limits.list)).safeParse(node.value).success;
  if (['contains', 'startsWith', 'endsWith'].includes(node.operator) && node.value === '') return false;
  return operand.safeParse(node.value).success;
};

const detectionRuleSchema = z.unknown().refine(boundedJson, 'Expected a bounded JSON rule')
  .pipe(definition).superRefine((rule, context) => {
    const reject = (path, message) => context.addIssue({ code: 'custom', path, message });
    if (!rule.eventTypes.every((type) => rule.sources.every((source) => supportsTelemetry(1, rule.category, type, source)))) {
      reject(['eventTypes'], 'Unsupported category, type or source combination');
    }
    const registry = fields.get(rule.category);
    const applicable = (name) => {
      const spec = registry.get(name);
      return spec && (!spec.types || rule.eventTypes.every((type) => spec.types.includes(type))) ? spec : undefined;
    };
    if (!rule.evidenceFields.every(applicable)) reject(['evidenceFields'], 'Unsupported evidence field for scope');

    const pending = [[rule.condition, 1]];
    let count = 0;
    while (pending.length) {
      const [node, depth] = pending.pop();
      if (++count > limits.nodes || depth > limits.depth) {
        reject(['condition'], 'Condition node or depth limit exceeded');
        return;
      }
      const parsedGroup = group.safeParse(node);
      if (parsedGroup.success) {
        for (const child of parsedGroup.data.conditions) pending.push([child, depth + 1]);
      } else {
        const parsed = predicate.safeParse(node);
        if (!parsed.success || !predicateAllowed(parsed.data, applicable(parsed.data.field))) {
          reject(['condition'], 'Unsupported condition shape, operator, field or operand');
          return;
        }
      }
    }
  });

const prepareBuiltInRule = (input) => {
  const { key, version, category, ...definition } = detectionRuleSchema.parse(input);
  return { key, version, category, definition };
};

module.exports = { detectionRuleSchema, prepareBuiltInRule, nullableRuleFields };
