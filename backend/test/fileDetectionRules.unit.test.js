const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildFileRule } = require('../src/services/fileDetectionRules');
const { evaluateRule } = require('../src/services/detectionRuleEvaluator');
const { productionSchema } = require('../src/validations/telemetry.validation');
const { projectEvent } = require('../src/services/eventProjection');
const { file } = require('./fixtures/telemetry-v1.json');

const source = 'C:\\Fixture\\Protected\\original.txt';
const target = 'C:\\Fixture\\Protected\\renamed.dat';
const config = { name: 'fixture', version: 1 };
const created = { ...config, pattern: 'created-name', fileName: 'renamed.dat' };
const protectedFile = { ...config, pattern: 'protected-path', path: target };
const rename = { ...config, pattern: 'rename-pair', previousPath: source, path: target };
const event = (eventType, changes = {}) => {
  const { eventId, ...row } = productionSchema.parse({ ...file, eventType, payload: {
    path: target, fileName: 'renamed.dat', extension: '.dat', fileSizeBytes: null,
    previousPath: eventType === 'FILE_RENAMED' ? source : null, ...changes,
  } });
  return projectEvent({ ...row, producerEventId: eventId, createdAt: row.occurredAt });
};

for (const [input, type, fields, confidence] of [
  [created, 'FILE_CREATED', ['fileName'], 'LOW'],
  [protectedFile, 'FILE_MODIFIED', ['path'], 'MEDIUM'],
  [protectedFile, 'FILE_DELETED', ['path'], 'MEDIUM'],
  [rename, 'FILE_RENAMED', ['previousPath', 'path', 'extension'], 'MEDIUM'],
]) {
  test(`${input.pattern} matches ${type} through the production contract and evaluator`, () => {
    const rule = buildFileRule(input);
    const row = event(type);
    const output = evaluateRule(row, rule);
    assert.equal(output.outcome, 'MATCH');
    assert.deepEqual(output.rule, { key: `builtin.file-${input.pattern}.fixture`, version: 1, grammarVersion: 1 });
    assert.equal(rule.severity, 'LOW');
    assert.equal(rule.confidence, confidence);
    assert.deepEqual(output.evidence.conditions.map(({ field, observed }) => [field, observed]),
      fields.map((field) => [field, row.payload[field]]));
  });
}

test('filename matches exact case and operation, with unrelated same names kept at low confidence', () => {
  const rule = buildFileRule(created);
  for (const fileName of ['Renamed.dat', 'renamed.dat.tmp', 'document.docx', '~temporary.tmp', '<inert>.txt']) {
    assert.equal(evaluateRule(event('FILE_CREATED', { fileName }), rule).outcome, 'NO_MATCH');
  }
  assert.equal(evaluateRule(event('FILE_MODIFIED'), rule).outcome, 'NOT_APPLICABLE');
  assert.equal(evaluateRule(event('FILE_CREATED', { path: 'D:\\Unrelated\\renamed.dat' }), rule).outcome, 'MATCH');
});

test('protected path excludes siblings, alias spellings, ambiguous paths and unrelated activity', () => {
  const rule = buildFileRule(protectedFile);
  for (const path of [target.toLowerCase(), target.replaceAll('\\', '/'), target + '.tmp',
    'C:\\Fixture\\Protected-old\\renamed.dat', 'C:\\Fixture\\Protected\\..\\renamed.dat',
    'renamed.dat', '\\\\server\\share\\renamed.dat']) {
    assert.equal(evaluateRule(event('FILE_MODIFIED', { path }), rule).outcome, 'NO_MATCH');
  }
  assert.equal(evaluateRule(event('FILE_CREATED'), rule).outcome, 'NOT_APPLICABLE');
});

test('rename requires both exact paths and destination extension, without using file size', () => {
  const rule = buildFileRule(rename);
  for (const changes of [{ previousPath: target }, { path: source }, { extension: '.txt' }]) {
    assert.equal(evaluateRule(event('FILE_RENAMED', changes), rule).outcome, 'NO_MATCH');
  }
  const missing = event('FILE_RENAMED');
  delete missing.payload.previousPath;
  assert.equal(evaluateRule(missing, rule).outcome, 'EVALUATION_ERROR');
  for (const fileSizeBytes of [0, null]) assert.equal(evaluateRule(event('FILE_RENAMED', { fileSizeBytes }), rule).outcome, 'MATCH');
  const dotfile = 'C:\\Fixture\\Protected\\.marker';
  assert.equal(evaluateRule(event('FILE_RENAMED', { path: dotfile, fileName: '.marker', extension: '.marker' }),
    buildFileRule({ ...rename, path: dotfile })).outcome, 'MATCH');
});

test('file policy rejects ambiguous configuration and unsupported scope', () => {
  for (const path of ['C:\\', 'C:\\A\\..\\B', 'C:/file.txt', target + '\\', '\\\\server\\share\\x', 'C:\\*.txt']) {
    assert.throws(() => buildFileRule({ ...protectedFile, path }));
  }
  assert.throws(() => buildFileRule({ ...created, fileName: '' }));
  assert.throws(() => buildFileRule({ ...rename, previousPath: target }));
  assert.throws(() => buildFileRule({ ...rename, ownerId: 'foreign' }));
  const rule = buildFileRule(rename);
  assert.equal(evaluateRule({ ...event('FILE_RENAMED'), source: 'unsupported' }, rule).outcome, 'NOT_APPLICABLE');
});
