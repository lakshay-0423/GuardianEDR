const assert = require('node:assert/strict');
const { test } = require('node:test');
const { agentTelemetrySchema, normalizedSchema } = require('../src/validations/telemetry.validation');
const { process: event, file, network } = require('./fixtures/telemetry-v1.json');

test('v1 accepts shared C# contracts and keeps Windows Security ingestion disabled', () => {
  const legacyNetwork = {
    ...event, category: 'NETWORK', eventType: 'NETWORK_CONNECTION_OBSERVED', source: 'windows.network',
    payload: { localAddress: '::1', localPort: 0, remoteAddress: null, remotePort: null,
      protocol: 'TCP', direction: null, processId: null },
  };
  const security = {
    ...event, category: 'WINDOWS_SECURITY', eventType: 'SECURITY_EVENT_OBSERVED', source: 'windows.eventlog.security',
    payload: { channel: 'Security', provider: 'Fixture', eventId: 4624, recordId: '18446744073709551615', computerName: null },
  };
  const synthetic = normalizedSchema(false);
  assert.equal(agentTelemetrySchema.parse(event).occurredAt.toISOString(), event.occurredAt);
  assert.deepEqual(agentTelemetrySchema.parse(file).payload, file.payload);
  assert.deepEqual(agentTelemetrySchema.parse(network).payload, network.payload);
  assert.equal(agentTelemetrySchema.safeParse(legacyNetwork).success, false);
  assert.deepEqual(synthetic.parse(security).payload, security.payload);
  assert.equal(agentTelemetrySchema.safeParse(security).success, false);
  assert.equal(synthetic.safeParse({ ...file, payload: { ...file.payload, previousPath: null } }).success, false);
  assert.equal(synthetic.safeParse({ ...network, payload: { ...network.payload, localAddress: 'invalid', localPort: 65536 } }).success, false);
  assert.equal(synthetic.safeParse({ ...security, payload: { ...security.payload, recordId: 'invalid', rawXml: '<event/>' } }).success, false);
  assert.equal(synthetic.safeParse({ ...security, payload: { ...security.payload, recordId: '18446744073709551616' } }).success, false);
});

test('network validation enforces IP families, nullability and provider-specific observation semantics', () => {
  const payload = { ...network.payload, addressFamily: 'IPv4', localAddress: '127.0.0.1',
    localPort: 43000, protocol: 'TCP', observationKind: 'TCP_CONNECTION', state: 'Established',
    remoteAddress: '127.0.0.1', remotePort: 1234 };
  assert.deepEqual(agentTelemetrySchema.parse({ ...network, payload }).payload, payload);
  for (const overrides of [
    { protocol: 'ICMP' }, { localAddress: 'invalid' }, { localPort: -1 }, { remotePort: 65536 },
    { addressFamily: 'IPv6' }, { remoteAddress: '::1' }, { remotePort: null }, { direction: 'OUTBOUND' },
    { observationKind: 'TCP_LISTENER', state: 'Listen' }, { state: 'Listen' }, { arbitrary: 1 },
    { processId: null, processName: 'fixture' }, { state: undefined }, { localPort: NaN },
  ]) assert.equal(agentTelemetrySchema.safeParse({ ...network, payload: { ...payload, ...overrides } }).success, false);
  for (const overrides of [{ eventType: 'FILE_CREATED' }, { source: 'windows.wmi' }, { schemaVersion: 2 },
    { occurredAt: '2025-01-02T03:04:05+01:00' }, { ownerId: event.eventId }])
    assert.equal(agentTelemetrySchema.safeParse({ ...network, ...overrides }).success, false);
});

test('strict envelopes reject invalid identity, contracts, timestamps and payloads', () => {
  const { eventId, ...missingId } = event;
  for (const candidate of [
    missingId, { ...event, eventId: 'bad' }, { ...event, schemaVersion: 2 },
    { ...event, category: 'UNKNOWN' }, { ...event, eventType: 'FILE_RENAMED' },
    { ...event, source: 'windows.filesystemwatcher' },
    { ...event, ownerId: eventId }, { ...event, endpointId: eventId }, { ...event, ingestedAt: event.occurredAt },
    { ...event, payload: { ...event.payload, processId: 0 } },
    { ...event, payload: { ...event.payload, processId: 2147483648 } },
    { ...event, payload: { ...event.payload, processId: Infinity } },
    { ...event, payload: { ...event.payload, processName: 'x'.repeat(256) } },
    { ...event, payload: { ...event.payload, commandLine: '\0' } },
    { ...event, payload: { ...event.payload, unexpected: {} } },
    ...['2025-02-30T03:04:05Z', '2025-01-02T03:04:05', '2025-01-02T03:04:05+00:00',
      '2025-01-02T03:04Z', '2025-01-02T03:04:05.1234Z', 123, new Date(Date.now() + 3600000).toISOString()]
      .map((occurredAt) => ({ ...event, occurredAt })),
  ]) assert.equal(agentTelemetrySchema.safeParse(candidate).success, false, JSON.stringify(candidate).slice(0, 160));
  const legacy = agentTelemetrySchema.parse({
    timestamp: event.occurredAt, eventType: event.eventType, payload: { ...event.payload, processName: '  fixture.exe  ' },
  });
  assert.equal(legacy.payload.processName, 'fixture.exe');
  const legacyBody = { eventType: event.eventType, payload: event.payload };
  assert.equal(agentTelemetrySchema.parse({ ...legacyBody, timestamp: '2025-01-02T08:34:05.123+05:30' })
    .timestamp.toISOString(), event.occurredAt);
  for (const timestamp of [null, 0, '2025-01-02T03:04:05'])
    assert.equal(agentTelemetrySchema.safeParse({ ...legacyBody, timestamp }).success, false);
});

test('file envelopes enforce operation-specific paths and metadata', () => {
  const ordinary = { ...file.payload, previousPath: null };
  for (const eventType of ['FILE_CREATED', 'FILE_MODIFIED', 'FILE_DELETED'])
    assert.equal(agentTelemetrySchema.safeParse({
      ...file, eventType, payload: { ...ordinary, fileSizeBytes: eventType === 'FILE_DELETED' ? null : 3 },
    }).success, true);
  for (const invalid of [
    { ...file, payload: ordinary }, { ...file, payload: { ...file.payload, path: undefined } },
    { ...file, payload: { ...file.payload, path: 'x'.repeat(32768) } },
    { ...file, payload: { ...file.payload, fileSizeBytes: -1 } },
    { ...file, payload: { ...file.payload, content: 'fixture' } },
    { ...file, eventType: 'PROCESS_STARTED' }, { ...file, eventType: 'FILE_UNKNOWN' },
    { ...file, source: 'windows.wmi' }, { ...file, schemaVersion: 999 },
    { ...file, occurredAt: '2025-01-02T03:04:05' }, { ...file, ownerId: file.eventId },
    { ...file, eventType: 'FILE_DELETED', payload: ordinary },
  ]) assert.equal(agentTelemetrySchema.safeParse(invalid).success, false);
});
