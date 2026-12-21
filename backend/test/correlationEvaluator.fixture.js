const fixtures = require('./fixtures/telemetry-v1.json');
const { productionSchema } = require('../src/validations/telemetry.validation');
const { prepareCorrelationRule } = require('../src/services/correlationRule.service');

const id = (number) => '00000000-0000-4000-8000-' + String(number).padStart(12, '0');
const endpointId = id(1);
const definition = {
  key: 'builtin.identity-fixture', version: 1, anchor: { category: 'PROCESS', eventType: 'PROCESS_STARTED' },
  candidate: { category: 'WINDOWS_SECURITY', eventType: 'SECURITY_EVENT_OBSERVED' },
  relationship: 'POSSIBLY_SAME_PROCESS_INSTANCE', windowMs: 2000, maxCandidates: 64, maxEvidenceBytes: 1024,
  severity: 'LOW', confidence: 'LOW', severityRationale: 'Fixture.', confidenceRationale: 'Limited identity.', limitations: 'Fixture only.',
};
const rule = (overrides = {}) => {
  const { key, row } = prepareCorrelationRule({ ...definition, ...overrides });
  return { ...row, id: id(2), rule: { key } };
};
const observation = (kind, number, { ms = 0, payload, ...overrides } = {}) => {
  const fixture = fixtures[kind];
  const { eventId, ...row } = productionSchema.parse({
    ...fixture, ...overrides, eventId: id(number + 10000),
    occurredAt: new Date(Date.parse(fixture.occurredAt) + ms).toISOString(),
    payload: { ...fixture.payload, ...payload },
  });
  return { ...row, id: id(number), endpointId, producerEventId: eventId };
};

module.exports = { definition, id, endpointId, observation, rule };
