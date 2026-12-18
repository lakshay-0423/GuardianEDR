const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { compileRule, evaluateRule } = require('../src/services/detectionRuleEvaluator');
const { productionSchema } = require('../src/validations/telemetry.validation');
const { projectEvent } = require('../src/services/eventProjection');
const fixtures = require('./fixtures/telemetry-v1.json');
const { ruleFor } = require('./detectionEvaluator.fixture');

const fromWire = (wire) => {
  const { eventId, ...event } = productionSchema.parse(wire);
  return projectEvent({ ...event, producerEventId: eventId, id: randomUUID(), endpointId: randomUUID(), createdAt: event.occurredAt });
};
const events = Object.fromEntries(Object.values(fixtures).map((event) => [event.category, fromWire(event)]));
const processEvent = events.PROCESS;
const processRule = ruleFor(processEvent);
const withCondition = (field, operator, value) => ({ field, operator, ...(value !== undefined && { value }) });
const evaluate = (condition, payload = {}, event = processEvent) =>
  evaluateRule({ ...event, payload: { ...event.payload, ...payload } }, { ...ruleFor(event), condition, evidenceFields: [condition.field] });

const operatorCases = [
  ['equals', 'processName', 'Tool.exe', 'Tool.exe', 'tool.exe'],
  ['notEquals', 'processName', 'Tool.exe', 'Other.exe', 'Tool.exe'],
  ['in', 'processId', [2, 3], 3, 4],
  ['exists', 'processName', undefined, '', null],
  ['greaterThan', 'processId', 2, 3, 2],
  ['greaterThanOrEqual', 'processId', 2, 2, 1],
  ['lessThan', 'processId', 2, 1, 2],
  ['lessThanOrEqual', 'processId', 2, 2, 3],
  ['contains', 'processName', 'ool', 'Tool.exe', 'TOOL.exe'],
  ['startsWith', 'processName', 'To', 'Tool.exe', 'tool.exe'],
  ['endsWith', 'processName', '.exe', 'Tool.exe', 'Tool.EXE'],
];

for (const [operator, field, expected, yes, no] of operatorCases) {
  test(`${operator} uses typed, literal comparison`, () => {
    const condition = withCondition(field, operator, expected);
    assert.equal(evaluate(condition, { [field]: yes }).outcome, 'MATCH');
    assert.equal(evaluate(condition, { [field]: no }).outcome, 'NO_MATCH');
  });
}

test('missing and null remain distinct and never turn notEquals into a match', () => {
  const rule = { ...processRule, evidenceFields: ['parentProcessName'],
    condition: withCondition('parentProcessName', 'notEquals', 'expected.exe') };
  const absent = { ...processEvent.payload };
  delete absent.parentProcessName;
  const missing = evaluateRule({ ...processEvent, payload: absent }, rule);
  const nullable = evaluateRule({ ...processEvent, payload: { ...absent, parentProcessName: null } }, rule);
  assert.equal(missing.outcome, 'INDETERMINATE');
  assert.equal(nullable.outcome, 'INDETERMINATE');
  assert.equal(missing.evidence.conditions[0].availability, 'MISSING');
  assert.equal(Object.hasOwn(missing.evidence.conditions[0], 'observed'), false);
  assert.equal(nullable.evidence.conditions[0].observed, null);
  const exists = { ...rule, condition: withCondition('parentProcessName', 'exists') };
  assert.equal(evaluateRule({ ...processEvent, payload: absent }, exists).outcome, 'NO_MATCH');
  assert.equal(evaluateRule({ ...processEvent, payload: { ...absent, parentProcessName: null } }, exists).outcome, 'NO_MATCH');
  assert.equal(evaluateRule({ ...processEvent, payload: { ...absent, parentProcessName: false } }, rule).explanationCode, 'INVALID_EVENT');
});

test('unsupported coordinates and disabled policy are inapplicable and scoped policy cannot silently change identity', () => {
  for (const [change, code] of [
    [{ category: 'FILE' }, 'CATEGORY_MISMATCH'], [{ schemaVersion: 2 }, 'SCHEMA_VERSION_MISMATCH'],
    [{ eventType: 'UNSUPPORTED' }, 'EVENT_TYPE_MISMATCH'], [{ source: 'unsupported' }, 'SOURCE_MISMATCH'],
    [{ schemaVersion: null, source: null }, 'LEGACY_EVENT'],
  ]) {
    const output = evaluateRule({ ...processEvent, ...change }, processRule);
    assert.equal(output.outcome, 'NOT_APPLICABLE');
    assert.equal(output.explanationCode, code);
    assert.deepEqual(output.evidence.conditions, []);
  }
  const policy = { revisionId: randomUUID(), ruleKey: processRule.key, ruleVersion: processRule.version, enabled: false };
  assert.equal(evaluateRule(processEvent, processRule, policy).explanationCode, 'POLICY_DISABLED');
  assert.equal(evaluateRule(processEvent, processRule, { ...policy, enabled: true }).policyRevisionId, policy.revisionId);
  assert.equal(evaluateRule(processEvent, processRule, { ...policy, ruleVersion: 2 }).explanationCode, 'INVALID_POLICY');
});

test('mixed and nested groups short circuit in declaration order', () => {
  const unknown = withCondition('parentProcessName', 'equals', 'parent.exe');
  const yes = withCondition('processId', 'exists');
  const no = withCondition('processName', 'equals', 'absent.exe');
  const group = (operator, ...conditions) => ({ operator, conditions });
  const event = { ...processEvent, payload: { ...processEvent.payload, parentProcessName: null } };
  for (const [condition, outcome, ids] of [
    [group('all', unknown, no, yes), 'NO_MATCH', ['0.0', '0.1']],
    [group('any', unknown, yes, no), 'MATCH', ['0.0', '0.1']],
    [group('all', yes, group('any', no, unknown)), 'INDETERMINATE', ['0.0', '0.1.0', '0.1.1']],
    [group('any', no, no), 'NO_MATCH', ['0.0', '0.1']],
  ]) {
    const output = evaluateRule(event, { ...processRule, condition });
    assert.equal(output.outcome, outcome);
    assert.deepEqual(output.evidence.conditions.map(({ conditionId }) => conditionId), ids);
  }
});

test('invalid definitions and malformed persisted events return sanitized errors', () => {
  for (const condition of [
    { operator: 'all', conditions: [] }, { operator: 'not', conditions: [processRule.condition] },
    withCondition('processId', 'equals', '1'), withCondition('processName', 'regex', 'x'),
    withCondition('constructor.prototype', 'exists'), withCondition('commandLine', 'exists'),
  ]) assert.equal(evaluateRule(processEvent, { ...processRule, condition }).explanationCode, 'INVALID_RULE');
  assert.equal(evaluateRule(processEvent, { ...processRule, grammarVersion: 99 }).outcome, 'EVALUATION_ERROR');
  for (const payload of [
    { ...processEvent.payload, processId: '1' }, { ...processEvent.payload, processId: false },
    { ...processEvent.payload, processId: null }, Object.create(processEvent.payload), {},
    JSON.parse('{"__proto__":{"processName":"unsafe"}}'),
  ]) assert.equal(evaluateRule({ ...processEvent, payload }, processRule).explanationCode, 'INVALID_EVENT');
  const payload = { ...processEvent.payload };
  Object.defineProperty(payload, 'processId', { enumerable: true, get: () => assert.fail('Getter invoked') });
  assert.equal(evaluateRule({ ...processEvent, payload }, processRule).explanationCode, 'INVALID_EVENT');
  let called = false;
  const proxy = new Proxy({}, { getPrototypeOf: () => { called = true; return Object.prototype; } });
  assert.equal(evaluateRule({ ...processEvent, payload: proxy }, processRule).explanationCode, 'INVALID_EVENT');
  assert.equal(called, false);
});

test('maximum 64-node rule remains deterministic while evidence is bounded', () => {
  const leaf = processRule.condition;
  const group = (conditions) => ({ operator: 'all', conditions });
  const tree = group([16, 16, 16, 11].map((count) => group(Array(count).fill(leaf))));
  const rule = { ...processRule, eventTypes: [...processRule.eventTypes], condition: tree };
  const compiled = compileRule(rule);
  assert.equal(compiled.ok, true);
  const output = compiled.evaluate(processEvent);
  assert.equal(output.outcome, 'MATCH');
  assert.equal(output.evidence.conditions.length, 16);
  assert.equal(output.evidence.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(output.evidence)) < 8192);
  tree.conditions[3].conditions.push(leaf);
  rule.eventTypes[0] = 'PROCESS_TERMINATED';
  for (let run = 0; run < 25; run++) assert.deepEqual(compiled.evaluate(processEvent), output);
  assert.equal(compileRule({ ...rule, eventTypes: processRule.eventTypes }).ok, false);
});

test('evidence allowlist excludes unrelated values and preserves fitting source text verbatim', () => {
  const condition = withCondition('processName', 'equals', 'Café.exe');
  const payload = { ...processEvent.payload, processName: 'Café.exe', commandLine: 'private fixture data' };
  const event = { ...processEvent, payload };
  const rule = { ...processRule, condition };
  const hidden = evaluateRule(event, rule);
  assert.equal(hidden.outcome, 'MATCH');
  assert.equal(Object.hasOwn(hidden.evidence.conditions[0], 'observed'), false);
  const visible = evaluateRule(event, { ...rule, evidenceFields: ['processName'] });
  assert.equal(visible.evidence.conditions[0].observed, 'Café.exe');
  assert.doesNotMatch(JSON.stringify(visible), /private fixture data/);
  const path = 'x'.repeat(32767);
  const long = evaluate(withCondition('executablePath', 'exists'), { executablePath: path });
  assert.equal(long.outcome, 'MATCH');
  assert.equal(long.evidence.truncated, true);
  assert.equal(Object.hasOwn(long.evidence.conditions[0], 'observed'), false);
});

test('network ports preserve zero, optional peers stay unknown, and IP matching is literal', () => {
  const event = events.NETWORK;
  const payload = { addressFamily: 'IPv6', localAddress: '::', localPort: 0, protocol: 'UDP',
    observationKind: 'UDP_ENDPOINT', remoteAddress: null, remotePort: null, state: null };
  const udpBinding = { ...ruleFor(event), condition: { operator: 'all', conditions: [
    withCondition('protocol', 'equals', 'UDP'), withCondition('localPort', 'equals', 0),
  ] } };
  assert.equal(evaluateRule({ ...event, payload: { ...event.payload, ...payload } }, udpBinding).outcome, 'MATCH');
  assert.equal(evaluate(withCondition('localPort', 'equals', 0), payload, event).outcome, 'MATCH');
  assert.equal(evaluate(withCondition('remotePort', 'notEquals', 443), payload, event).outcome, 'INDETERMINATE');
  assert.equal(evaluate(withCondition('localAddress', 'equals', '::'), payload, event).outcome, 'MATCH');
  assert.equal(evaluate(withCondition('localAddress', 'equals', '0:0:0:0:0:0:0:0'), payload, event).outcome, 'NO_MATCH');
  assert.equal(evaluate(withCondition('localAddress', 'equals', '0.0.0.0'), payload, event).outcome, 'NO_MATCH');
});

test('file paths remain literal and maximum safe file size retains integer precision', () => {
  const event = events.FILE;
  const path = 'C:\\Synthetic\\Marker.exe';
  const payload = { path, fileSizeBytes: Number.MAX_SAFE_INTEGER };
  assert.equal(evaluate(withCondition('path', 'startsWith', 'C:\\Synthetic\\'), payload, event).outcome, 'MATCH');
  assert.equal(evaluate(withCondition('path', 'startsWith', 'c:\\synthetic\\'), payload, event).outcome, 'NO_MATCH');
  const result = evaluate(withCondition('fileSizeBytes', 'equals', Number.MAX_SAFE_INTEGER), payload, event);
  assert.equal(result.outcome, 'MATCH');
  assert.equal(result.evidence.conditions[0].observed, Number.MAX_SAFE_INTEGER);
});

test('persisted 4688 validation is clock-independent and keeps record IDs out of the rule surface', () => {
  const event = events.WINDOWS_SECURITY;
  const payload = { ...event.payload, observedAt: '2099-01-01T00:00:00Z', recordId: '18446744073709551615' };
  const input = { ...event, payload };
  assert.equal(evaluateRule(input, ruleFor(input)).outcome, 'MATCH');
  const wire = Object.values(fixtures).find(({ category }) => category === 'WINDOWS_SECURITY');
  assert.equal(productionSchema.safeParse({ ...wire, payload }).success, false);
  assert.equal(input.payload.recordId, '18446744073709551615');
  assert.equal(evaluate(withCondition('recordId', 'exists'), payload, event).explanationCode, 'INVALID_RULE');
  assert.equal(evaluateRule({ ...input, payload: { ...payload, recordId: Number(payload.recordId) } },
    ruleFor(input)).explanationCode, 'INVALID_EVENT');
});

test('all representative wire fixtures evaluate through the production Event projection', () => {
  assert.equal(Object.keys(events).length, 4);
  for (const event of Object.values(events)) {
    assert.equal(evaluateRule(event, ruleFor(event)).outcome, 'MATCH');
  }
});
