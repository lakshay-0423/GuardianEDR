const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { evaluateCorrelation } = require('../src/services/correlationEvaluator');
const { observation, rule } = require('./correlationEvaluator.fixture');

const iterations = Number(process.argv[2] ?? 200);
if (!Number.isInteger(iterations) || iterations < 1 || iterations > 1000) {
  throw new RangeError('Iteration count must be 1–1000');
}

const anchor = observation('process', 10, { source: 'windows.wmi' });
const candidates = Array.from({ length: 64 }, (_, index) =>
  observation('network', 100 + index, { ms: index, payload: { processName: 'fixture.exe' } }));
const path = 'C:\\fixture\\' + 'x'.repeat(32756);
const context = Array.from({ length: 64 }, (_, index) => observation('process', 200 + index, {
  ms: index, payload: { processId: 500 + index, executablePath: path },
}));
const input = { persistedRule: rule({
  candidate: { category: 'NETWORK', eventType: 'NETWORK_CONNECTION_OBSERVED' },
}), anchor, candidates, context };
for (let index = 0; index < 20; index++) evaluateCorrelation(input);

const samples = [];
let result;
for (let index = 0; index < iterations; index++) {
  const start = performance.now();
  result = evaluateCorrelation(input);
  samples.push(performance.now() - start);
}
assert.equal(result.matches, 64);
assert.deepEqual(result, evaluateCorrelation({ ...input, candidates: candidates.toReversed(), context: context.toReversed() }));
assert.equal(evaluateCorrelation({ ...input, contextTruncated: true }).examined, 0);
assert.ok(result.evidence.every((entry) => Buffer.byteLength(JSON.stringify(entry)) <= 1024));
samples.sort((a, b) => a - b);
const percentile = (fraction) => Number(samples[Math.ceil(iterations * fraction) - 1].toFixed(3));
console.log(JSON.stringify({
  node: process.version, host: process.platform + '/' + process.arch, iterations,
  candidates: candidates.length, context: context.length, contextImagePathCharacters: path.length,
  matches: result.matches, evidenceBytes: Buffer.byteLength(JSON.stringify(result.evidence)),
  medianMs: percentile(0.5), p95Ms: percentile(0.95), maxMs: percentile(1),
}));
