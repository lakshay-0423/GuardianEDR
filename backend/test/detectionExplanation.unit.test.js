const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildDetectionEvidence } = require('../src/services/detectionExplanation');
const { evaluateRule } = require('../src/services/detectionRuleEvaluator');
const { detectionRuleSchema } = require('../src/validations/detectionRule.validation');
const { buildProcessRule } = require('../src/services/processDetectionRules');
const { buildFileRule } = require('../src/services/fileDetectionRules');
const { buildNetworkRule } = require('../src/services/networkDetectionRules');
const { buildSecurityRule } = require('../src/services/securityDetectionRules');
const { productionSchema } = require('../src/validations/telemetry.validation');
const fixtures = require('./fixtures/telemetry-v1.json');

const path = 'C:\\Fixture\\marker.exe';
const previousPath = 'C:\\Fixture\\marker.tmp';
const provenance = 'Synthetic policy';
const cases = [
  [buildProcessRule, { pattern: 'basename', basenames: ['fixture.exe'] }, fixtures.process, {}, 'LOW'],
  [buildProcessRule, { pattern: 'image-path', imagePath: path }, fixtures.process, { executablePath: path }, 'MEDIUM'],
  [buildProcessRule, { pattern: 'parent-child', parent: 'launcher.exe', child: 'fixture.exe' }, fixtures.process, { parentProcessName: 'launcher.exe' }, 'LOW'],
  [buildFileRule, { pattern: 'created-name', fileName: 'marker.exe' }, { ...fixtures.file, eventType: 'FILE_CREATED' }, { fileName: 'marker.exe', previousPath: null }, 'LOW'],
  [buildFileRule, { pattern: 'protected-path', path }, { ...fixtures.file, eventType: 'FILE_MODIFIED' }, { path, previousPath: null }, 'MEDIUM'],
  [buildFileRule, { pattern: 'rename-pair', path, previousPath }, fixtures.file, { path, previousPath, extension: '.exe' }, 'MEDIUM'],
  [buildNetworkRule, { pattern: 'remote-ip', address: '::1', provenance }, fixtures.network, {
    protocol: 'TCP', observationKind: 'TCP_CONNECTION', remoteAddress: '::1', remotePort: 443, state: 'Established',
  }, 'LOW'],
  [buildNetworkRule, { pattern: 'listener', address: 'fe80::1%12', provenance }, fixtures.network, {
    protocol: 'TCP', observationKind: 'TCP_LISTENER', state: 'Listen',
  }, 'MEDIUM'],
  [buildNetworkRule, { pattern: 'process-binding', address: 'fe80::1%12', localPort: 5353, processName: 'fixture.exe', protocol: 'UDP', provenance },
    fixtures.network, { processName: 'fixture.exe' }, 'MEDIUM'],
  [buildSecurityRule, { pattern: 'basename', basenames: ['fixture.exe'] }, fixtures.security, {}, 'LOW'],
  [buildSecurityRule, { pattern: 'creator-child', creator: 'fixture-parent.exe', child: 'fixture.exe' }, fixtures.security, {}, 'LOW'],
];

for (const [build, config, fixture, override, confidence] of cases) {
  test(`v2 ${fixture.category} ${config.pattern} preserves matching and snapshots reviewed rationale`, () => {
    const row = productionSchema.parse({ ...fixture, payload: { ...fixture.payload, ...override } });
    const context = { ...config, name: 'explanation-fixture' };
    const previous = build({ ...context, version: 1 });
    const rule = build({ ...context, version: 2 });
    assert.equal(previous.explanationPolicy, undefined);
    assert.equal(evaluateRule(row, previous).outcome, 'MATCH');
    const result = evaluateRule(row, rule);
    assert.equal(result.outcome, 'MATCH');
    const event = { ...row, id: 'source-event', endpointId: 'endpoint', producerEventId: row.eventId };
    const storedVersion = { id: 'rule-version', definition: rule };
    const job = { policyRevisionId: 'sealed-policy' };
    const evidence = buildDetectionEvidence(event, job, storedVersion, result);
    assert.deepEqual(buildDetectionEvidence(event, job, storedVersion, result), evidence);
    assert.deepEqual(evidence.evaluation, { outcome: 'MATCH', ruleKey: rule.key, ruleVersion: 2,
      ruleVersionId: storedVersion.id, policyRevisionId: job.policyRevisionId });
    assert.equal(evidence.explanation.confidence, confidence);
    assert.equal(evidence.explanation.severity, 'LOW');
    assert.ok(evidence.explanation.guidance);
    assert.equal(evidence.observation.source, row.source);
    assert.ok(evidence.conditions.some(({ observed }) => observed !== undefined));
    assert.doesNotMatch(JSON.stringify(evidence), /compromised|ransomware|command-and-control|commandLine|rawXml/i);
  });
}

test('evidence budget retains authoritative references when condition entries must be omitted', () => {
  const rule = buildFileRule({ name: 'bounded', version: 2, pattern: 'rename-pair', path, previousPath });
  const event = { ...fixtures.file, id: 'event', endpointId: 'endpoint', producerEventId: fixtures.file.eventId };
  const output = { outcome: 'MATCH', rule: { key: rule.key, version: 2 },
    evidence: { conditions: Array.from({ length: 16 }, () => ({ observed: 'x'.repeat(512) })), truncated: false } };
  const evidence = buildDetectionEvidence(event, { policyRevisionId: 'policy' }, { id: 'id', definition: rule }, output);
  assert.ok(Buffer.byteLength(JSON.stringify(evidence)) <= 7200);
  assert.equal(evidence.truncated, true);
  assert.equal(evidence.observation.eventId, 'event');
  assert.ok(evidence.conditions.length < 16);
  for (const severity of ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']) assert.equal(detectionRuleSchema.safeParse({ ...rule, severity }).success, true);
  for (const confidence of ['LOW', 'MEDIUM', 'HIGH']) assert.equal(detectionRuleSchema.safeParse({ ...rule, confidence }).success, true);
  assert.equal(detectionRuleSchema.safeParse({ ...rule, severity: 'INFO' }).success, false);
  assert.equal(detectionRuleSchema.safeParse({ ...rule, confidence: 0.99 }).success, false);
  assert.equal(detectionRuleSchema.safeParse({ ...rule, explanationPolicy: { ...rule.explanationPolicy, guidance: 'x'.repeat(257) } }).success, false);
});
