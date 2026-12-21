const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildCrossFamilyRule, patterns } = require('../src/services/crossFamilyCorrelationRules');
const { prepareCorrelationRule } = require('../src/services/correlationRule.service');
const { evaluateCorrelation } = require('../src/services/correlationEvaluator');
const { observation, id } = require('./correlationEvaluator.fixture');

const evaluate = (pattern, anchor, candidates, context = []) => {
  const { key, row } = prepareCorrelationRule(buildCrossFamilyRule(pattern));
  return evaluateCorrelation({ persistedRule: { ...row, id: id(53), rule: { key } }, anchor, candidates, context });
};
const processStart = observation('process', 53);

test('the allowlisted library is immutable by version and carries conservative explanations', () => {
  assert.deepEqual(patterns, ['process-security-start', 'process-network-sample']);
  assert.throws(() => buildCrossFamilyRule('file-process'), RangeError);
  for (const pattern of patterns) {
    const rule = buildCrossFamilyRule(pattern);
    assert.equal(rule.version, 1);
    assert.equal(rule.severity, 'LOW');
    assert.equal(rule.confidence, 'LOW');
    for (const field of ['severityRationale', 'confidenceRationale', 'limitations', 'investigationGuidance']) {
      assert.ok(rule[field].length > 20);
    }
    assert.doesNotThrow(() => prepareCorrelationRule(rule));
  }
});

test('PROCESS and Security 4688 retain two identities at both inclusive window boundaries', () => {
  for (const ms of [-2000, 0, 2000]) {
    const security = observation('security', 54, { ms });
    const plan = evaluate('process-security-start', processStart, [security]);
    assert.equal(plan.matches, 1);
    assert.equal(plan.evidence[0].deltaMs, ms);
    assert.deepEqual(plan.evidence[0].sources, ['windows.process_snapshot', 'windows.eventlog.security']);
    assert.equal(plan.evidence[0].anchorId, processStart.id);
    assert.equal(plan.evidence[0].eventId, security.id);
    assert.equal(plan.rule.confidence, 'LOW');
    assert.ok(plan.rule.investigationGuidance.includes('original process Event'));
  }
  assert.equal(evaluate('process-security-start', processStart, [observation('security', 54, { ms: 2001 })]).matches, 0);
});

test('same names alone, missing fields, duplicate delivery, and foreign endpoints cannot corroborate a start', () => {
  const candidate = observation('security', 54);
  const unrelated = observation('security', 55, { payload: { processId: 88 } });
  assert.equal(evaluate('process-security-start', processStart, [unrelated]).outcome, 'NO_MATCH');
  const mismatch = observation('security', 56, { payload: { processName: 'different.exe' } });
  assert.equal(evaluate('process-security-start', processStart, [mismatch]).outcome, 'INDETERMINATE');
  assert.equal(evaluate('process-security-start', { ...processStart, payload: { ...processStart.payload, processName: null } },
    [candidate]).outcome, 'INDETERMINATE');
  assert.equal(evaluate('process-security-start', processStart,
    [{ ...candidate, producerEventId: processStart.producerEventId }]).outcome, 'NOT_APPLICABLE');
  const denied = evaluate('process-security-start', processStart, [{ ...candidate, endpointId: id(99) }]);
  assert.equal(denied.code, 'INVALID_OBSERVATION_SCOPE');
  assert.deepEqual(denied.evidence, []);
});

test('intervening exits and competing process starts veto both cross-family candidates', () => {
  const exit = observation('process', 57, { ms: 100, eventType: 'PROCESS_TERMINATED' });
  const otherStart = observation('process', 58, { ms: 100 });
  const security = observation('security', 54, { ms: 500 });
  const network = observation('network', 55, { ms: 500, payload: { processName: 'fixture' } });
  for (const [pattern, candidate] of [['process-security-start', security], ['process-network-sample', network]]) {
    assert.equal(evaluate(pattern, processStart, [candidate], [exit]).evidence[0].code, 'INTERVENING_TERMINATION');
    assert.equal(evaluate(pattern, processStart, [candidate], [otherStart]).outcome, 'INDETERMINATE');
  }
});

test('network attribution requires PID and basename without interpreting UDP as a connection', () => {
  const sample = (ms, payload = {}) => observation('network', 54, { ms, payload: { processName: 'FIXTURE', ...payload } });
  assert.equal(evaluate('process-network-sample', processStart, [sample(5000)]).matches, 1);
  assert.equal(evaluate('process-network-sample', processStart, [sample(5001)]).matches, 0);
  assert.equal(evaluate('process-network-sample', processStart, [sample(-1)]).matches, 0);
  assert.equal(evaluate('process-network-sample', processStart, [sample(1, { processName: null })]).outcome, 'INDETERMINATE');
  assert.equal(evaluate('process-network-sample', processStart, [sample(1, { processId: null, processName: null })]).matches, 0);
  const udp = sample(1);
  const plan = evaluate('process-network-sample', processStart, [udp]);
  assert.equal(plan.evidence[0].code, 'SAMPLED_NETWORK_OWNER_CANDIDATE');
  assert.equal(udp.payload.observationKind, 'UDP_ENDPOINT');
  assert.equal(udp.payload.remoteAddress, null);
  assert.equal(udp.payload.direction, null);
  assert.ok(plan.rule.limitations.includes('UDP bindings have no observed peer'));
});
