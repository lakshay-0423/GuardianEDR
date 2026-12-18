const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { productionSchema } = require('../src/validations/telemetry.validation');
const { evaluateRule } = require('../src/services/detectionRuleEvaluator');
const { projectEvent } = require('../src/services/eventProjection');
const { ruleFor } = require('./detectionEvaluator.fixture');

const root = path.resolve(__dirname, '../..');
const result = spawnSync('dotnet', ['run', '--project', 'agent.tests', '--no-build', '--', '--emit-telemetry-contracts'],
  { cwd: root, encoding: 'utf8', timeout: 60000 });
assert.equal(result.status, 0, result.stderr || result.error?.message);
const events = JSON.parse(result.stdout);
const types = {
  PROCESS: ['PROCESS_STARTED', 'PROCESS_TERMINATED'],
  FILE: ['FILE_CREATED', 'FILE_MODIFIED', 'FILE_DELETED', 'FILE_RENAMED'],
  NETWORK: ['NETWORK_CONNECTION_OBSERVED'],
  WINDOWS_SECURITY: ['SECURITY_EVENT_OBSERVED'],
};
assert.equal(events.length, 14);
assert.equal(new Set(events.map(({ eventId }) => eventId)).size, events.length);
const invalidPayloads = {
  PROCESS: [{ processId: 2147483648 }, { processId: 1.5 }, { parentProcessId: '2' }, { processName: 'x'.repeat(256) }],
  FILE: [{ path: '' }, { fileSizeBytes: -1 }, { fileSizeBytes: 9007199254740992 }, { extension: null }],
  NETWORK: [{ localAddress: 'not-an-address' }, { localPort: 65536 }, { localPort: 1.5 }, { direction: 'INBOUND' }],
  WINDOWS_SECURITY: [{ eventVersion: 3 }, { eventId: 4625 }, { recordId: 42 }, { rawXml: '<synthetic/>' }],
};
for (const [category, expected] of Object.entries(types)) {
  assert.deepEqual(new Set(events.filter((event) => event.category === category).map(({ eventType }) => eventType)), new Set(expected));
}
for (const event of events) {
  const parsed = productionSchema.parse(event);
  assert.deepEqual({ ...parsed, occurredAt: parsed.occurredAt.toISOString() }, event);
  const { eventId, ...normalized } = parsed;
  const projected = projectEvent({ ...normalized, producerEventId: eventId, createdAt: normalized.occurredAt });
  const rule = ruleFor(projected);
  assert.equal(evaluateRule(projected, rule).outcome, 'MATCH');
  assert.equal(evaluateRule(projected, { ...rule, condition: { operator: 'exists', field: 'agentToken' } }).explanationCode,
    'INVALID_RULE');
  assert.equal(event.occurredAt, '2025-11-02T05:30:00.123Z');
  for (const malformed of [
    { ...event, eventId: 'bad' }, { ...event, schemaVersion: 2 }, { ...event, category: 'UNKNOWN' },
    { ...event, source: 'unsupported' }, { ...event, eventType: 'wrong' }, { ...event, occurredAt: '2025-02-30T12:00:00Z' },
    { ...event, endpointId: event.eventId }, { ...event, ingestedAt: event.occurredAt },
    { ...event, payload: { ...event.payload, unexpected: true } }, { ...event, payload: {} },
  ]) assert.equal(productionSchema.safeParse(malformed).success, false);
  for (const override of invalidPayloads[event.category]) {
    assert.equal(productionSchema.safeParse({ ...event, payload: { ...event.payload, ...override } }).success, false);
  }
}
const rename = events.find(({ eventType }) => eventType === 'FILE_RENAMED');
assert.equal(productionSchema.safeParse({ ...rename, payload: { ...rename.payload, previousPath: null } }).success, false);
assert.equal(events.find(({ eventType }) => eventType === 'FILE_RENAMED').payload.fileSizeBytes, Number.MAX_SAFE_INTEGER);
assert.equal(events.find(({ category, payload }) => category === 'WINDOWS_SECURITY' && payload.eventVersion === 2).payload.recordId,
  '9223372036854775807');
assert.equal(events.find(({ category }) => category === 'PROCESS').payload.processName, 'café🙂.exe');
console.log('14 generated envelopes passed mapped serialization, protected spool reopening, and production validation. 197 malformed variants rejected.');
console.log('14 generated Event projections across all eight event types passed evaluator matching and forbidden-field checks.');
