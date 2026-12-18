const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { compileRule } = require('../src/services/detectionRuleEvaluator');
const { productionSchema } = require('../src/validations/telemetry.validation');
const { projectEvent } = require('../src/services/eventProjection');
const { ruleFor } = require('./detectionEvaluator.fixture');
const fixtures = require('./fixtures/telemetry-v1.json');

const samples = Object.values(fixtures).map((wire) => {
  const { eventId, ...event } = productionSchema.parse(wire);
  const row = projectEvent({ ...event, producerEventId: eventId, createdAt: event.occurredAt });
  const compiled = compileRule(ruleFor(row));
  assert.equal(compiled.ok, true);
  return { row, evaluate: compiled.evaluate };
});

const count = 1000;
let maxEvidenceBytes = 0;
const started = performance.now();
for (let index = 0; index < count; index++) {
  const { row, evaluate } = samples[index % samples.length];
  const output = evaluate(row);
  assert.equal(output.outcome, 'MATCH');
  maxEvidenceBytes = Math.max(maxEvidenceBytes, Buffer.byteLength(JSON.stringify(output.evidence)));
}
const elapsedMs = performance.now() - started;
console.log(JSON.stringify({ evaluations: count, elapsedMs, evaluationsPerSecond: count * 1000 / elapsedMs,
  maxEvidenceBytes, rssBytes: process.memoryUsage().rss }));
