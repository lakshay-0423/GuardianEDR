const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildSecurityRule } = require('../src/services/securityDetectionRules');
const { evaluateRule } = require('../src/services/detectionRuleEvaluator');
const { productionSchema } = require('../src/validations/telemetry.validation');
const fixture = Object.values(require('./fixtures/telemetry-v1.json')).find(({ category }) => category === 'WINDOWS_SECURITY');
const event = (eventVersion = 2, payload = {}) => productionSchema.parse({ ...fixture, payload: {
  ...fixture.payload, processName: 'fixture.exe', eventVersion,
  parentProcessName: eventVersion === 2 ? 'launcher.exe' : null, recordId: '18446744073709551615', ...payload,
} });
const config = { name: 'fixture', version: 1 };
const basename = buildSecurityRule({ ...config, pattern: 'basename', basenames: ['fixture.exe'] });
const pair = buildSecurityRule({ ...config, pattern: 'creator-child', creator: 'launcher.exe', child: 'fixture.exe' });

test('exact basename matches Windows 4688 versions 0 through 2', () => {
  for (const version of [0, 1, 2]) {
    const input = event(version);
    const result = evaluateRule(input, basename);
    assert.equal(result.outcome, 'MATCH');
    assert.deepEqual(result.rule, { key: 'builtin.security-4688-basename.fixture', version: 1, grammarVersion: 1 });
    assert.equal(result.evidence.conditions.find(({ field }) => field === 'processName').observed, 'fixture.exe');
    assert.equal(input.payload.recordId, '18446744073709551615');
  }
  assert.equal(basename.severity, 'LOW');
  assert.equal(basename.confidence, 'LOW');
});

test('creator-child matches v2 with both names and missing names cannot match', () => {
  const result = evaluateRule(event(), pair);
  assert.equal(result.outcome, 'MATCH');
  assert.deepEqual(result.rule, { key: 'builtin.security-4688-creator-child.fixture', version: 1, grammarVersion: 1 });
  assert.deepEqual(result.evidence.conditions.filter(({ observed }) => observed !== undefined).map(({ observed }) => observed),
    ['launcher.exe', 'fixture.exe']);
  assert.equal(pair.severity, 'LOW');
  assert.equal(pair.confidence, 'LOW');
  for (const version of [0, 1]) assert.equal(evaluateRule(event(version), pair).outcome, 'NO_MATCH');
  assert.equal(evaluateRule(event(2, { parentProcessName: null }), pair).outcome, 'INDETERMINATE');
  assert.equal(evaluateRule(event(2, { parentProcessName: 'explorer.exe' }), pair).outcome, 'NO_MATCH');
});

test('legitimate unrelated names, lookalikes and unsupported source categories do not match', () => {
  for (const processName of ['explorer.exe', 'Fixture.exe', 'fixture.exe.old']) {
    assert.equal(evaluateRule(event(2, { processName }), basename).outcome, 'NO_MATCH');
  }
  for (const change of [{ source: 'windows.wmi' }, { category: 'PROCESS' }, { schemaVersion: null }]) {
    assert.equal(evaluateRule({ ...event(), ...change }, basename).outcome, 'NOT_APPLICABLE');
  }
});

test('unsupported IDs, versions, types and unapproved rule fields fail closed', () => {
  for (const payload of [{ eventId: 4625 }, { eventVersion: 3 }, { eventVersion: '2' }, { recordId: 9007199254740992 }]) {
    const input = event();
    assert.equal(evaluateRule({ ...input, payload: { ...input.payload, ...payload } }, basename).outcome, 'EVALUATION_ERROR');
  }
  for (const field of ['recordId', 'username', 'commandLine', 'executablePath', 'rawXml']) {
    assert.equal(evaluateRule(event(), { ...basename, condition: { operator: 'exists', field } }).explanationCode, 'INVALID_RULE');
  }
  for (const basenames of [[], ['*'], ['C:\\fixture.exe']]) {
    assert.throws(() => buildSecurityRule({ ...config, pattern: 'basename', basenames }));
  }
});
