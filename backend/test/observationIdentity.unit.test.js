const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const fixtures = require('./fixtures/telemetry-v1.json');
const { productionSchema } = require('../src/validations/telemetry.validation');
const { assessObservationPair: assess, limits } = require('../src/services/observationIdentity.service');

const persisted = (kind, id, { ms = 0, payload, ...changes } = {}) => {
  const wire = fixtures[kind];
  const input = productionSchema.parse({ ...wire, ...changes,
    occurredAt: new Date(Date.parse(wire.occurredAt) + ms).toISOString(),
    payload: { ...wire.payload, ...payload },
  });
  const { eventId, ...event } = input;
  return { ...event, id, endpointId: 'fixture-endpoint', producerEventId: id === kind ? eventId : randomUUID() };
};
const start = (id, changes = {}) => persisted('process', id, { source: 'windows.wmi', ...changes });
const stop = (id, changes = {}) => start(id, { eventType: 'PROCESS_TERMINATED', ...changes });
const security = (changes = {}) => persisted('security', 'security', changes);

test('normalized PROCESS and 4688 source references survive a possible shared start', () => {
  const process = start('process');
  const record = security({ ms: -100, payload: { recordId: '18446744073709551615' } });
  const result = assess(process, record);
  assert.deepEqual(assess(record, process), result);
  assert.equal(result.relationship, 'POSSIBLY_SAME_PROCESS_INSTANCE');
  assert.equal(result.strength, 'LIMITED');
  assert.deepEqual(result.events.map(({ id, producerEventId, source }) => ({ id, producerEventId, source })), [
    { id: 'process', producerEventId: process.producerEventId, source: 'windows.wmi' },
    { id: 'security', producerEventId: record.producerEventId, source: 'windows.eventlog.security' },
  ]);
  assert.ok(result.missing.includes('verifiedProcessStartTime'));
  assert.ok(result.missing.includes('bootOrSessionIdentity'));
  assert.equal(record.payload.recordId, '18446744073709551615');
});

test('endpoint isolation and PID-only cases never produce identity candidates', () => {
  const process = start('process');
  assert.equal(assess(process, { ...security(), endpointId: 'different' }).explanationCode, 'DIFFERENT_ENDPOINTS');
  const network = persisted('network', 'network');
  assert.equal(assess(process, network).explanationCode, 'PID_WITHOUT_CORROBORATION');
  assert.equal(assess(process, process).explanationCode, 'SAME_EVENT_REFERENCE');
  assert.equal(assess(process, { ...process, id: 'duplicate-row' }).explanationCode, 'SAME_PRODUCER_EVENT_REFERENCE');
});

test('terminations between two same-PID starts reject a possible link after PID reuse', () => {
  const process = start('process');
  const record = security({ ms: 1000 });
  const termination = stop('termination', { ms: 500 });
  assert.equal(assess(record, process, [termination]).explanationCode, 'INTERVENING_TERMINATION');
  assert.equal(assess(process, stop('older', { ms: -100 })).relationship, 'UNRESOLVED_IDENTITY');
  assert.equal(assess(stop('later', { ms: 800 }), process).explanationCode, 'ORDERED_START_STOP_CANDIDATE');
});

test('conflicting names, truncated WMI names, and different image paths stay unresolved', () => {
  assert.equal(assess(start('process'), security({ payload: { processName: 'other.exe' } })).explanationCode,
    'CONFLICTING_OR_TRUNCATED_NAMES');
  assert.equal(assess(start('process'), stop('termination', { ms: 500, payload: { processName: 'fixt' } })).relationship,
    'UNRESOLVED_IDENTITY');
  assert.equal(assess(start('process', { payload: { executablePath: 'C:/one/fixture.exe' } }),
    stop('termination', { ms: 500, payload: { executablePath: 'C:/two/fixture.exe' } })).explanationCode, 'CONFLICTING_IMAGE_PATHS');
});

test('multiple plausible starts are ambiguous and context is bounded', () => {
  const process = start('process');
  const competing = start('competing', { ms: 50 });
  assert.equal(assess(process, security(), [competing]).explanationCode, 'MULTIPLE_PLAUSIBLE_STARTS');
  assert.equal(assess(process, security(), Array(limits.contextRows + 1).fill(competing)).explanationCode,
    'CANDIDATE_LIMIT_EXCEEDED');
});

test('creator links need name, PID and compatible occurrence order', () => {
  const parent = start('parent', { ms: -200, payload: { processId: 12, processName: 'fixture-parent' } });
  assert.equal(assess(parent, security()).relationship, 'POSSIBLE_PARENT_CHILD');
  assert.equal(assess(parent, security({ payload: { eventVersion: 0, parentProcessName: null } })).explanationCode,
    'CREATOR_NAME_UNAVAILABLE');
  const terminated = stop('parent-stop', { ms: -100, payload: { processId: 12 } });
  assert.equal(assess(parent, security(), [terminated]).explanationCode, 'AMBIGUOUS_CREATOR_LIFETIME');
});

test('snapshot delay and network sampling use distinct bounded windows', () => {
  const record = security();
  assert.equal(assess(persisted('process', 'snapshot', { ms: 2001 }), record).relationship, 'UNRESOLVED_IDENTITY');
  assert.equal(assess(persisted('process', 'snapshot', { ms: 2000 }), record).strength, 'LIMITED');
  assert.equal(assess(record, persisted('network', 'network', { ms: 5000, payload: { processName: 'fixture' } })).explanationCode,
    'SAMPLED_NETWORK_OWNER_CANDIDATE');
  assert.equal(assess(record, persisted('network', 'network', { ms: -1, payload: { processName: 'fixture' } })).relationship,
    'UNRESOLVED_IDENTITY');
});

test('file metadata and legacy or malformed data cannot establish process identity', () => {
  const process = start('process');
  assert.equal(assess(process, persisted('file', 'file')).explanationCode, 'FILE_PROCESS_ATTRIBUTION_UNAVAILABLE');
  assert.equal(assess(process, { ...security(), schemaVersion: null }).explanationCode, 'UNSUPPORTED_OR_INVALID_OBSERVATION');
  assert.equal(assess(process, { ...security(), occurredAt: '2025-01-02T03:04:05' }).explanationCode,
    'UNSUPPORTED_OR_INVALID_OBSERVATION');
});
