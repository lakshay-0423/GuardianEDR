const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { compileRule } = require('../src/services/detectionRuleEvaluator');
const { productionSchema } = require('../src/validations/telemetry.validation');
const { projectEvent } = require('../src/services/eventProjection');
const { buildDetectionEvidence } = require('../src/services/detectionExplanation');
const { ruleFor } = require('./detectionEvaluator.fixture');
const fixtures = require('./fixtures/telemetry-v1.json');

const samples = Object.values(fixtures).map((wire) => {
  const { eventId, ...event } = productionSchema.parse(wire);
  const row = projectEvent({ ...event, producerEventId: eventId, createdAt: event.occurredAt });
  const definition = { ...ruleFor(row), version: 2, explanationPolicy: {
    severityRationale: 'Limited-impact synthetic observation.', confidenceRationale: 'Configured metadata matched.',
    limitations: 'Synthetic evaluator sample.', guidance: 'Review the associated observation.',
  } };
  const compiled = compileRule(definition);
  assert.equal(compiled.ok, true);
  return { row, definition, evaluate: compiled.evaluate };
});

const count = 1000;
const measure = (snapshot) => {
  let maxEvidenceBytes = 0;
  let maxExplanationBytes = 0;
  const started = performance.now();
  for (let index = 0; index < count; index++) {
    const { row, definition, evaluate } = samples[index % samples.length];
    const output = evaluate(row);
    assert.equal(output.outcome, 'MATCH');
    const evidence = snapshot ? buildDetectionEvidence({ ...row, id: 'fixture-event', endpointId: 'fixture-endpoint' },
      { policyRevisionId: 'fixture-policy' }, { id: 'fixture-version', definition }, output) : output.evidence;
    maxEvidenceBytes = Math.max(maxEvidenceBytes, Buffer.byteLength(JSON.stringify(evidence)));
    if (snapshot) maxExplanationBytes = Math.max(maxExplanationBytes, Buffer.byteLength(JSON.stringify(evidence.explanation)));
  }
  return { evaluations: count, elapsedMs: performance.now() - started, maxEvidenceBytes, maxExplanationBytes };
};
measure(false);
measure(true);
console.log(JSON.stringify({ evaluatorOnly: measure(false), withSnapshot: measure(true), rssBytes: process.memoryUsage().rss }));
