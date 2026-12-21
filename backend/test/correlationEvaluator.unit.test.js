const assert = require('node:assert/strict');
const { test } = require('node:test');
const { evaluateCorrelation } = require('../src/services/correlationEvaluator');
const { id, observation, rule } = require('./correlationEvaluator.fixture');

const anchor = observation('process', 10);
const security = (options) => observation('security', 11, options);
const evaluate = (candidates, overrides = {}) => evaluateCorrelation({
  persistedRule: rule(), anchor, candidates, context: [], ...overrides,
});

test('matches inclusive UTC boundaries and preserves deterministic Event order independently of arrival', () => {
  const pair = [security({ ms: 2000, payload: { processId: 100 } }),
    observation('security', 12, { ms: -2000, payload: { processId: 101 } }), observation('security', 13)];
  pair[0].createdAt = new Date('2026-01-01T00:00:00Z');
  const result = evaluate(pair);
  assert.deepEqual(result, evaluate(pair.toReversed()));
  assert.equal(result.outcome, 'MATCH');
  assert.equal(result.matches, 1);
  assert.deepEqual(result.evidence.map(({ deltaMs }) => deltaMs), [-2000, 0, 2000]);
  assert.equal(result.rule.version, 1);
  assert.equal(result.endpointId, anchor.endpointId);
  assert.equal(evaluate([security({ ms: -2000 })]).outcome, 'MATCH');
  assert.equal(evaluate([security({ ms: 2000 })]).outcome, 'MATCH');
  assert.equal(evaluate([security({ ms: 2001 })]).code, 'NO_ELIGIBLE_CANDIDATES');
  assert.equal(evaluate([security({ ms: 1500 })], { persistedRule: rule({ windowMs: 1499 }) }).outcome, 'INDETERMINATE');
});

test('known different PIDs, missing fields, and conflicting names produce distinct outcomes', () => {
  assert.equal(evaluate([security({ payload: { processId: 100 } })]).outcome, 'NO_MATCH');
  assert.equal(evaluate([security({ payload: { processName: 'truncated' } })]).outcome, 'INDETERMINATE');
  const unnamed = observation('process', 20, { payload: { processName: null } });
  const outcome = evaluate([security()], { anchor: unnamed });
  assert.equal(outcome.outcome, 'INDETERMINATE');
  assert.ok(outcome.evidence[0].missing.includes('executableBasename'));
  const weak = evaluate([security({ payload: { processId: 100 } })], { persistedRule: rule({ relationship: 'SHARED_EXECUTABLE_NAME' }) });
  assert.equal(weak.outcome, 'MATCH');
  assert.equal(weak.evidence[0].identity, 'SHARED_EXECUTABLE_NAME');
});

test('requires explicit creator metadata and earlier occurrence for parent-child matches', () => {
  const parent = observation('process', 20, { payload: { processId: 12, processName: 'fixture-parent' } });
  const policy = { anchor: parent, persistedRule: rule({ relationship: 'POSSIBLE_PARENT_CHILD' }) };
  assert.equal(evaluate([security({ ms: 1 })], policy).outcome, 'MATCH');
  assert.equal(evaluate([security()], policy).outcome, 'INDETERMINATE');
  assert.equal(evaluate([security({ ms: 1, payload: { parentProcessName: null } })], policy).outcome, 'INDETERMINATE');
  assert.equal(evaluate([security({ ms: 1, payload: { parentProcessName: 'other.exe' } })], policy).outcome, 'NO_MATCH');
});

test('PID reuse and multiple plausible starts are indeterminate', () => {
  const stop = observation('process', 20, { ms: 500, eventType: 'PROCESS_TERMINATED', source: 'windows.wmi' });
  const candidate = security({ ms: 1000 });
  assert.equal(evaluate([candidate], { context: [stop] }).evidence[0].code, 'INTERVENING_TERMINATION');
  const competing = observation('process', 21, { ms: 500, source: 'windows.wmi' });
  const ambiguous = evaluate([candidate], { context: [competing] });
  assert.equal(ambiguous.outcome, 'INDETERMINATE');
  assert.equal(ambiguous.evidence[0].code, 'MULTIPLE_PLAUSIBLE_STARTS');
  const alternative = observation('security', 22, { ms: 700 });
  assert.equal(evaluate([candidate, alternative]).outcome, 'INDETERMINATE');
});

test('rejects foreign inputs and invalid rules without returning their Event references', () => {
  const alien = { ...security(), endpointId: id(99) };
  const result = evaluate([alien]);
  assert.equal(result.code, 'INVALID_OBSERVATION_SCOPE');
  assert.deepEqual(result.evidence, []);
  assert.equal(evaluate([security()], { context: [alien] }).outcome, 'EVALUATION_ERROR');
  assert.equal(evaluate([security()], { persistedRule: { ...rule(), expression: 'fixture' } }).code, 'INVALID_RULE');
  assert.equal(evaluate([security()], { persistedRule: { ...rule(), windowMs: 30001 } }).code, 'INVALID_RULE');
  assert.equal(evaluate([security()], { anchor: security() }).outcome, 'NOT_APPLICABLE');
  assert.equal(evaluate([{ ...security(), payload: {} }]).code, 'INVALID_CANDIDATE_OBSERVATION');
});

test('candidate and context caps fail closed; capped evidence cannot silently fabricate or hide matches', () => {
  const candidates = Array.from({ length: 64 }, (_, index) =>
    observation('security', 100 + index, { ms: index, payload: { processId: 300 + index } }));
  const policy = { persistedRule: rule({ relationship: 'SHARED_EXECUTABLE_NAME' }) };
  assert.equal(evaluate(candidates, policy).matches, 64);
  assert.equal(evaluate([...candidates, security()], policy).code, 'CANDIDATE_LIMIT_EXCEEDED');
  assert.equal(evaluate(candidates, { ...policy, candidatesTruncated: true }).examined, 0);
  assert.equal(evaluate([security()], { contextTruncated: true }).code, 'CONTEXT_LIMIT_EXCEEDED');
  const truncated = evaluate([security()], { persistedRule: rule({ maxEvidenceBytes: 256 }) });
  assert.equal(truncated.code, 'EVIDENCE_LIMIT');
  assert.equal(truncated.outcome, 'INDETERMINATE');
  assert.equal(truncated.matches, 0);
  assert.equal(truncated.omitted, 1);
  assert.equal(evaluate([]).outcome, 'INDETERMINATE');
});
