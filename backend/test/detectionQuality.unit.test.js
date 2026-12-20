const assert = require('node:assert/strict');
const { test } = require('node:test');
const { evaluateRule } = require('../src/services/detectionRuleEvaluator');
const { productionSchema } = require('../src/validations/telemetry.validation');
const { buildDetectionEvidence } = require('../src/services/detectionExplanation');
const { catalogue } = require('../src/services/ownerDetectionTemplates');
const { patterns } = require('./detectionQuality.fixture');

const variants = {
  'PROCESS:basename': ['processName', 'Fixture.exe', 'fixture-helper.exe'],
  'PROCESS:image-path': ['executablePath', 'c:\\fixture\\MARKER.EXE', 'D:\\Fixture\\marker.exe'],
  'PROCESS:parent-child': ['parentProcessName', 'Launcher.exe', 'other.exe'],
  'FILE:created-name': ['fileName', 'Marker.exe', 'marker-helper.exe'],
  'FILE:protected-path': ['path', 'c:\\fixture\\marker.exe', 'C:\\FixtureSibling\\marker.exe'],
  'FILE:rename-pair': ['previousPath', 'c:\\fixture\\marker.tmp', 'C:\\FixtureSibling\\marker.tmp'],
  'NETWORK:remote-ip': ['remoteAddress', '::2', '::ffff:127.0.0.1'],
  'NETWORK:listener': ['localAddress', 'fe80::1%13', '::'],
  'NETWORK:process-binding': ['processName', 'Fixture.exe', 'other.exe'],
  'WINDOWS_SECURITY:basename': ['processName', 'Fixture.exe', 'fixture-helper.exe'],
  'WINDOWS_SECURITY:creator-child': ['parentProcessName', 'Fixture-parent.exe', 'other.exe'],
};
const nullable = new Set(['processName', 'executablePath', 'parentProcessName', 'remoteAddress']);
const outcome = { positive: 'MATCH', negative: 'NO_MATCH', unknown: 'INDETERMINATE',
  irrelevant: 'NOT_APPLICABLE', invalid: 'EVALUATION_ERROR' };
const withPayload = (event, patch) => ({ ...event, payload: { ...event.payload, ...patch } });

test('labeled inventory tracks the supported templates', () => {
  assert.deepEqual(patterns.map(([, config, event]) => event.category + ':' + config.pattern).sort(),
    [...catalogue.keys()].sort());
});

for (const [build, config, original, overrides, confidence] of patterns) {
  const template = original.category + ':' + config.pattern;
  const [field, lookalike, different] = variants[template];
  const event = withPayload(original, overrides);
  const missing = withPayload(event, field === 'remoteAddress' ? { remotePort: null } : {});
  delete missing.payload[field];
  const nulls = withPayload(event, field === 'remoteAddress'
    ? { remoteAddress: null, remotePort: null } : { [field]: null });
  const optionalField = { PROCESS: 'username', FILE: 'fileSizeBytes',
    NETWORK: config.pattern === 'process-binding' ? 'remoteAddress' : 'processName', WINDOWS_SECURITY: 'recordId' }[event.category];
  const missingLabel = nullable.has(field) && template !== 'WINDOWS_SECURITY:basename' ? 'unknown' : 'invalid';
  const allowsEmpty = (event.category === 'PROCESS' || template === 'NETWORK:process-binding');
  const cases = [
    ['benign-indicator-collision', 'positive', event, 'Benign activity exactly matches the configured indicator'],
    ['lookalike', 'negative', withPayload(event, { [field]: lookalike }), 'Literal value or scoped address differs'],
    ['different-indicator', 'negative', withPayload(event, { [field]: different }), 'Different fixture indicator'],
    ['missing', missingLabel,
      missing, 'No usable value for the configured comparison'],
    ['null', missingLabel,
      nulls, 'Explicit unavailability cannot produce a match'],
    ['typed', 'invalid', withPayload(event, { [field]: 123 }), 'Wrong field type'],
    ['empty', allowsEmpty ? 'negative' : 'invalid', withPayload(event, { [field]: '' }), 'Empty text is rejected or fails the literal comparison'],
    ['source', 'irrelevant', { ...event, source: 'fixture.other' }, 'Source outside the template'],
    ['schema', 'irrelevant', { ...event, schemaVersion: 99 }, 'Unsupported schema version'],
    ['event-type', 'irrelevant', { ...event, eventType: event.category === 'PROCESS' ? 'PROCESS_TERMINATED' : 'UNSUPPORTED_FIXTURE' },
      'Operation outside the template'],
    ['optional-null', 'positive', withPayload(event, { [optionalField]: null }),
      'Unrelated metadata does not block a match'],
  ];
  if (event.category === 'PROCESS') cases.push(['wmi', 'positive', { ...event, source: 'windows.wmi' }, 'WMI is also in scope']);
  if (config.pattern === 'remote-ip') cases.push(
    ['udp-scope', 'negative', withPayload(event, { protocol: 'UDP', observationKind: 'UDP_ENDPOINT',
      state: null, remoteAddress: null, remotePort: null }), 'A UDP binding has no remote peer'],
    ['listener-scope', 'negative', withPayload(event, { observationKind: 'TCP_LISTENER',
      state: 'Listen', remoteAddress: null, remotePort: null }), 'A TCP listener has no remote peer']);
  if (config.pattern === 'listener') cases.push(['port-mismatch', 'positive',
    withPayload(event, { localPort: 5354 }), 'No port restriction was configured']);
  if (config.pattern === 'process-binding') cases.push(['port-mismatch', 'negative',
    withPayload(event, { localPort: 5354 }), 'Configured port differs']);
  if (config.pattern === 'protected-path') cases.push(['deletion', 'positive',
    { ...withPayload(event, { fileSizeBytes: null }), eventType: 'FILE_DELETED' }, 'Deletion is in scope']);
  if (config.pattern === 'rename-pair') cases.push(['destination-extension', 'negative',
    withPayload(event, { extension: '.txt' }), 'Destination extension differs']);
  if (event.category === 'FILE') cases.push(['zero-length', 'positive', withPayload(event, { fileSizeBytes: 0 }), 'Zero is a valid size']);
  if (config.pattern === 'remote-ip') cases.push(['equivalent-ip', 'positive',
    withPayload(event, { remoteAddress: '0:0:0:0:0:0:0:1' }), 'Equivalent IPv6 address']);
  if (event.category === 'WINDOWS_SECURITY') {
    for (const eventVersion of [0, 1]) cases.push(['event-version-' + eventVersion,
      config.pattern === 'basename' ? 'positive' : 'negative',
      withPayload(event, { eventVersion, parentProcessName: null }), 'Creator-child applies to version 2']);
    cases.push(['large-record', 'positive', withPayload(event, { recordId: '18446744073709551615' }), 'Record ID retains string precision'],
      ['other-audit-id', 'invalid', withPayload(event, { eventId: 4624 }), 'Only 4688 is supported'],
      ['other-audit-version', 'invalid', withPayload(event, { eventVersion: 3 }), 'Unsupported audit version']);
  }
  if (event.category === 'FILE' || event.category === 'PROCESS') {
    const withoutOptional = withPayload(event, {});
    const fieldToRemove = event.category === 'PROCESS' ? 'parentProcessId' : 'fileSizeBytes';
    delete withoutOptional.payload[fieldToRemove];
    // Evaluate the persisted shape separately from the strict current wire payload.
    cases.push(['optional-omitted', 'positive', withoutOptional, 'Missing unrelated metadata does not affect matching']);
  }
  for (const version of [1, 2]) {
    const rule = build({ ...config, name: 'quality-fixture', version });
    test(template + ' v' + version + ' labeled outcomes', (t) => {
      const counts = { TP: 0, FP: 0, TN: 0, FN: 0, indeterminate: 0, notApplicable: 0, invalid: 0 };
      for (const [id, label, input, reason] of cases) {
        const fixture = template + '/' + version + '/' + id;
        const verdict = evaluateRule(input, rule);
        assert.equal(verdict.outcome, outcome[label], fixture + ' ' + reason);
        assert.deepEqual(evaluateRule(input, rule), verdict, fixture + ' deterministic output');
        if (label === 'positive') {
          counts.TP++;
          const normalized = id === 'optional-omitted' ? input : productionSchema.parse(input);
          const evidence = buildDetectionEvidence({ ...normalized, id: 'fixture-source', endpointId: 'fixture-endpoint',
            producerEventId: normalized.eventId }, { policyRevisionId: 'fixture-policy' },
          { id: 'fixture-version', definition: rule }, verdict);
          assert.equal(evidence.observation.source, input.source);
          assert.equal(evidence.evaluation.ruleKey, rule.key);
          assert.equal(evidence.evaluation.ruleVersion, version);
          assert.equal(evidence.explanation.severity, 'LOW');
          assert.equal(evidence.explanation.confidence, confidence);
          const observed = evidence.conditions.find((condition) => condition.field === field);
          assert.equal(observed?.observed, input.payload[field]);
          if (input.category === 'WINDOWS_SECURITY') assert.equal(evidence.source.recordId, input.payload.recordId);
        } else if (label === 'negative') counts.TN++;
        else if (label === 'unknown') counts.indeterminate++;
        else if (label === 'irrelevant') counts.notApplicable++;
        else counts.invalid++;
      }
      t.diagnostic(JSON.stringify({ key: rule.key, version, cases: cases.length, ...counts }));
    });
  }
}
