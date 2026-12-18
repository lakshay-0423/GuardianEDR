const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildProcessRule } = require('../src/services/processDetectionRules');
const { evaluateRule } = require('../src/services/detectionRuleEvaluator');
const { detectionRuleSchema } = require('../src/validations/detectionRule.validation');
const { productionSchema } = require('../src/validations/telemetry.validation');
const { projectEvent } = require('../src/services/eventProjection');
const { process: fixture } = require('./fixtures/telemetry-v1.json');

const matchImage = 'C:\\Fixture\\Approved Scope\\fixture.exe';
const configs = {
  basename: { basenames: ['fixture.exe', 'fixture'] },
  'image-path': { imagePath: matchImage },
  'parent-child': { parent: 'fixture-parent.exe', child: 'fixture.exe' },
};
const rule = (pattern, extra = {}) => buildProcessRule({ pattern, name: 'unit-fixture', version: 1, ...configs[pattern], ...extra });
const makeEvent = (payload = {}, scope = {}) => {
  const { eventId, ...event } = productionSchema.parse({ ...fixture, ...scope, payload: {
    ...fixture.payload, processName: 'fixture.exe', executablePath: matchImage, parentProcessName: 'fixture-parent.exe', ...payload,
  } });
  return projectEvent({ ...event, producerEventId: eventId, createdAt: event.occurredAt });
};

for (const [pattern, fields, confidence] of [
  ['basename', ['processName'], 'LOW'],
  ['image-path', ['executablePath'], 'MEDIUM'],
  ['parent-child', ['parentProcessName', 'processName'], 'LOW'],
]) {
  test(`${pattern} matches the approved normalized observation and returns scoped evidence`, () => {
    const definition = rule(pattern);
    assert.equal(detectionRuleSchema.safeParse(definition).success, true);
    assert.deepEqual(definition.evidenceFields, fields);
    assert.equal(definition.severity, 'LOW');
    assert.equal(definition.confidence, confidence);
    for (const source of ['windows.wmi', 'windows.process_snapshot']) {
      const event = makeEvent({}, { source });
      const result = evaluateRule(event, definition);
      assert.equal(result.outcome, 'MATCH');
      assert.equal(result.explanationCode, 'RULE_CONDITION_MATCH');
      assert.deepEqual(result.rule, { key: `builtin.process-${pattern}.unit-fixture`, version: 1, grammarVersion: 1 });
      assert.deepEqual(result.evidence.conditions.map(({ field, observed }) => [field, observed]),
        fields.map((field) => [field, event.payload[field]]));
    }
  });
}

test('basename requires an exact explicit spelling and treats unrelated same names as weak evidence', () => {
  const definition = rule('basename');
  for (const name of ['explorer.exe', 'svchost.exe', 'powershell.exe', 'dism.exe', 'Fixture.exe', 'fixture.exe.old']) {
    assert.equal(evaluateRule(makeEvent({ processName: name }), definition).outcome, 'NO_MATCH');
  }
  assert.equal(evaluateRule(makeEvent({ processName: 'fixture' }), definition).outcome, 'MATCH');
  const unrelated = makeEvent({ executablePath: 'D:\\Unrelated\\fixture.exe', parentProcessName: 'explorer.exe' });
  assert.equal(evaluateRule(unrelated, definition).outcome, 'MATCH');
  assert.equal(definition.confidence, 'LOW');
  assert.equal(definition.severity, 'LOW');
});

test('full path is literal and excludes sibling, descendant, alternate-case, and traversal lookalikes', () => {
  for (const path of [
    'C:\\Fixture\\Approved Scope Sibling\\fixture.exe', matchImage + '.old',
    'C:\\Fixture\\Approved Scope\\sub\\fixture.exe', matchImage.toLowerCase(),
    matchImage.replaceAll('\\', '/'), 'C:\\Fixture\\Approved Scope\\..\\fixture.exe',
  ]) assert.equal(evaluateRule(makeEvent({ executablePath: path }), rule('image-path')).outcome, 'NO_MATCH');
});

test('parent-child requires both declared executable names, never PID alone', () => {
  const definition = rule('parent-child');
  for (const payload of [{ parentProcessName: 'explorer.exe' }, { processName: 'dism.exe' }, { parentProcessName: 'FIXTURE-PARENT.EXE' }]) {
    assert.equal(evaluateRule(makeEvent(payload), definition).outcome, 'NO_MATCH');
  }
  assert.equal(evaluateRule(makeEvent({ parentProcessName: null, parentProcessId: 12 }), definition).outcome, 'INDETERMINATE');
});

test('missing and null identifying evidence cannot trigger a process rule', () => {
  for (const [pattern, field] of [['basename', 'processName'], ['image-path', 'executablePath'], ['parent-child', 'parentProcessName']]) {
    assert.equal(evaluateRule(makeEvent({ [field]: null }), rule(pattern)).outcome, 'INDETERMINATE');
    const persisted = makeEvent();
    delete persisted.payload[field];
    assert.equal(evaluateRule(persisted, rule(pattern)).outcome, 'INDETERMINATE');
  }
});

test('termination and unsupported source observations are inapplicable', () => {
  for (const pattern of Object.keys(configs)) {
    assert.equal(evaluateRule(makeEvent({}, { eventType: 'PROCESS_TERMINATED' }), rule(pattern)).explanationCode, 'EVENT_TYPE_MISMATCH');
    assert.equal(evaluateRule({ ...makeEvent(), source: 'unapproved.source' }, rule(pattern)).explanationCode, 'SOURCE_MISMATCH');
  }
});

test('invalid configuration cannot register an empty, wildcard, noncanonical, or ambiguous indicator', () => {
  for (const basenames of [[], [''], ['*'], ['a.exe', 'a.exe'], ['folder\\a.exe']]) {
    assert.throws(() => rule('basename', { basenames }));
  }
  for (const imagePath of ['relative.exe', 'C:\\', 'C:\\test\\..\\a.exe', 'C:\\test\\*.exe', 'C:\\test\\a.exe:stream']) {
    assert.throws(() => rule('image-path', { imagePath }));
  }
  assert.throws(() => rule('parent-child', { parent: '' }));
  assert.throws(() => rule('basename', { version: 0 }));
  assert.throws(() => rule('basename', { name: 'bad.key' }));
  assert.throws(() => rule('basename', { severity: 'CRITICAL' }));
});
