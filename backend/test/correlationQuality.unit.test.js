const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildCrossFamilyRule, patterns } = require('../src/services/crossFamilyCorrelationRules');
const { prepareCorrelationRule } = require('../src/services/correlationRule.service');
const { evaluateCorrelation } = require('../src/services/correlationEvaluator');
const { assessObservationPair } = require('../src/services/observationIdentity.service');
const { id, observation } = require('./correlationEvaluator.fixture');
const { corpus, process, candidate, processEvent } = require('./correlationQuality.fixture');

const persisted = (definition, identity) => {
  const { key, row } = prepareCorrelationRule(definition);
  return { ...row, id: identity, rule: { key } };
};
const run = (sample) => evaluateCorrelation({
  persistedRule: persisted(buildCrossFamilyRule(sample.pattern), id(2058)), ...sample.input,
});

test('the independently labeled corpus covers every shipped rule version', () => {
  assert.deepEqual([...new Set(corpus.map(({ pattern, version }) => pattern + ':' + version))].sort(),
    patterns.map((pattern) => pattern + ':' + buildCrossFamilyRule(pattern).version).sort());
});

for (const sample of corpus) {
  test(sample.pattern + ' / ' + sample.name, () => {
    const result = run(sample);
    assert.equal(result.outcome, sample.outcome, sample.rationale);
    assert.equal(Boolean(result.incomplete), Boolean(sample.incomplete));
    if (sample.code) assert.equal(result.code, sample.code);
    if (sample.evidenceCode) assert.equal(result.evidence[0].code, sample.evidenceCode);
    if (sample.missing) assert.ok(result.evidence[0].missing.includes(sample.missing));
    const matches = result.evidence.filter(({ outcome }) => outcome === 'MATCH');
    assert.equal(matches.length, sample.outcome === 'MATCH' ? 1 : 0);
    for (const entry of matches) {
      assert.equal(result.rule.version, sample.version);
      assert.equal(result.rule.confidence, 'LOW');
      assert.equal(entry.identity, 'POSSIBLY_SAME_PROCESS_INSTANCE');
      assert.equal(entry.strength, 'LIMITED');
      assert.equal(entry.anchorId, sample.input.anchor.id);
      assert.notEqual(entry.eventId, entry.anchorId);
      assert.deepEqual(entry.sources, [sample.input.anchor.source, sample.input.candidates.find(({ id: key }) => key === entry.eventId).source]);
    }
    if (sample.matchIds) assert.deepEqual(matches.map(({ eventId }) => eventId), sample.matchIds);
    assert.deepEqual(result, run({ ...sample, input: { ...sample.input, candidates: sample.input.candidates.toReversed() } }));
  });
}

test('conflicting image paths, file attribution, and competing parents remain unresolved', () => {
  const left = processEvent(2020, 0, 'PROCESS_STARTED', { executablePath: 'C:\\fixture\\fixture.exe' });
  const right = processEvent(2021, 200, 'PROCESS_TERMINATED', { executablePath: 'D:\\fixture\\fixture.exe' });
  const pathConflict = assessObservationPair(left, right);
  assert.equal(pathConflict.explanationCode, 'CONFLICTING_IMAGE_PATHS');
  assert.deepEqual(pathConflict.conflicting, ['executablePath']);
  const file = assessObservationPair(process, observation('file', 2022));
  assert.equal(file.explanationCode, 'FILE_PROCESS_ATTRIBUTION_UNAVAILABLE');
  assert.ok(file.missing.includes('fileProcessAttribution'));
  const parent = processEvent(2023, -300, 'PROCESS_STARTED', { processId: 12, processName: 'fixture-parent.exe' });
  const child = candidate('security', 0);
  const competing = { ...parent, id: id(2024) };
  assert.equal(assessObservationPair(parent, child).strength, 'LIMITED');
  const parentResult = assessObservationPair(parent, child, [competing]);
  assert.equal(parentResult.explanationCode, 'AMBIGUOUS_CREATOR_LIFETIME');
  assert.equal(parentResult.strength, 'INSUFFICIENT');
});

test('fixture-only version pins do not rewrite source identities or rule versions', () => {
  const input = { anchor: process, candidates: [candidate('security', 1500)], context: [] };
  const definition = buildCrossFamilyRule('process-security-start');
  const original = evaluateCorrelation({ ...input, persistedRule: persisted(definition, id(2029)) });
  const revised = evaluateCorrelation({ ...input, persistedRule: persisted({ ...definition, version: 2, windowMs: 1000 }, id(2030)) });
  assert.equal(original.outcome, 'MATCH');
  assert.equal(original.evidence[0].eventId, input.candidates[0].id);
  assert.equal(original.rule.version, 1);
  assert.equal(revised.rule.version, 2);
  assert.equal(revised.outcome, 'INDETERMINATE');
  assert.notEqual(original.rule.id, revised.rule.id);
});

test('report denominators separately from indeterminate, invalid and inapplicable cases', (t) => {
  for (const pattern of patterns) {
    const counts = { total: 0, tp: 0, tn: 0, fp: 0, fn: 0, binaryAbstentions: 0,
      indeterminate: 0, notApplicable: 0, invalid: 0, incomplete: 0, hiddenCollisions: 0, hiddenCollisionSuggestions: 0 };
    for (const sample of corpus.filter((entry) => entry.pattern === pattern)) {
      const { outcome, incomplete } = run(sample);
      counts.total++;
      if (incomplete) counts.incomplete++;
      if (outcome === 'INDETERMINATE') counts.indeterminate++;
      if (outcome === 'NOT_APPLICABLE') counts.notApplicable++;
      if (outcome === 'EVALUATION_ERROR') counts.invalid++;
      if (sample.hiddenCollision) {
        counts.hiddenCollisions++;
        if (outcome === 'MATCH') counts.hiddenCollisionSuggestions++;
      }
      if (sample.binary === null) continue;
      if (outcome === 'MATCH') counts[sample.binary ? 'tp' : 'fp']++;
      else if (outcome === 'NO_MATCH') counts[sample.binary ? 'fn' : 'tn']++;
      else counts.binaryAbstentions++;
    }
    const denominators = { precision: counts.tp + counts.fp, recall: counts.tp + counts.fn, falsePositiveRate: counts.fp + counts.tn };
    assert.equal(counts.fp + counts.fn + counts.binaryAbstentions, 0);
    t.diagnostic(JSON.stringify({ pattern, ...counts, denominators, precision: counts.tp / denominators.precision,
      recall: counts.tp / denominators.recall, falsePositiveRate: counts.fp / denominators.falsePositiveRate }));
  }
});
