const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildNetworkRule } = require('../src/services/networkDetectionRules');
const { evaluateRule } = require('../src/services/detectionRuleEvaluator');
const { productionSchema } = require('../src/validations/telemetry.validation');
const { canonicalAddress, addressEquals } = require('../src/utils/networkAddress');
const { network } = require('./fixtures/telemetry-v1.json');

const rule = (pattern, options) => buildNetworkRule({ name: 'fixture', version: 1,
  provenance: 'Synthetic policy reference', pattern, ...options });
const event = (payload = {}) => productionSchema.parse({ ...network, payload: {
  addressFamily: 'IPv6', protocol: 'TCP', observationKind: 'TCP_CONNECTION', state: 'Established',
  localAddress: '::1', localPort: 50000, remoteAddress: '2001:db8::2', remotePort: 443,
  direction: null, processId: 42, processName: 'fixture.exe', ...payload,
} });
const listener = { observationKind: 'TCP_LISTENER', state: 'Listen', remoteAddress: null, remotePort: null };
const udp = { ...listener, observationKind: 'UDP_ENDPOINT', protocol: 'UDP', state: null };

test('address canonicalization retains family, mapped addresses and numeric scope identity', () => {
  assert.equal(addressEquals('2001:0DB8:0:0::2', '2001:db8::2'), true);
  assert.equal(addressEquals('::ffff:192.0.2.8', '::ffff:c000:208'), true);
  assert.equal(addressEquals('::ffff:192.0.2.8', '192.0.2.8'), false);
  assert.equal(addressEquals('fe80::1%003', 'fe80:0::1%3'), true);
  assert.equal(addressEquals('fe80::1%3', 'fe80::1'), false);
  assert.equal(addressEquals('fe80::1%3', 'fe80::1%4'), false);
  for (const value of ['010.0.0.1', '192.0.2.0/24', '2001:db8::g', 'fe80::1%foo', 'fe80::1%4294967296']) {
    assert.equal(canonicalAddress(value), null);
  }
});

test('remote IP policy matches canonical TCP peers with role-specific numeric ports and original evidence', () => {
  const definition = rule('remote-ip', { address: '2001:0db8::2', remotePort: 443 });
  const outcome = evaluateRule(event({ remoteAddress: '2001:0DB8:0::2' }), definition);
  assert.equal(outcome.outcome, 'MATCH');
  assert.deepEqual(outcome.rule, { key: 'builtin.network-remote-ip.fixture', version: 1, grammarVersion: 1 });
  assert.equal(definition.severity, 'LOW');
  assert.equal(definition.confidence, 'LOW');
  assert.equal(outcome.evidence.conditions.find(({ field }) => field === 'remoteAddress').observed, '2001:0DB8:0::2');
  for (const change of [{ remoteAddress: '2001:db8::3' }, { remotePort: 8443, localPort: 443 }, listener, udp]) {
    assert.equal(evaluateRule(event(change), definition).outcome, 'NO_MATCH');
  }
  assert.equal(evaluateRule(event({ remoteAddress: null, remotePort: null }), definition).outcome, 'INDETERMINATE');
  const ipv4 = event({ addressFamily: 'IPv4', localAddress: '127.0.0.1', remoteAddress: '192.0.2.8' });
  assert.equal(evaluateRule(ipv4, definition).outcome, 'NO_MATCH');
  assert.equal(evaluateRule(ipv4, rule('remote-ip', { address: '192.0.2.8' })).outcome, 'MATCH');
});

test('listener and process binding distinguish loopback, wildcard, TCP, UDP and unavailable identity', () => {
  const tcpRule = rule('listener', { address: '::1', localPort: 50000 });
  assert.equal(evaluateRule(event(listener), tcpRule).outcome, 'MATCH');
  for (const change of [{}, udp, { ...listener, localAddress: '::' }, { ...listener, localPort: 50001 }]) {
    assert.equal(evaluateRule(event(change), tcpRule).outcome, 'NO_MATCH');
  }
  assert.equal(evaluateRule(event({ ...listener, localAddress: '::' }), rule('listener', { address: '0:0::0' })).outcome, 'MATCH');
  const udpRule = rule('process-binding', { protocol: 'UDP', address: '::1', localPort: 0, processName: 'fixture.exe' });
  assert.equal(evaluateRule(event({ ...udp, localPort: 0 }), udpRule).outcome, 'MATCH');
  assert.equal(evaluateRule(event({ ...listener, localPort: 0 }), udpRule).outcome, 'NO_MATCH');
  assert.equal(evaluateRule(event({ ...udp, localPort: 0, processName: 'Fixture.exe' }), udpRule).outcome, 'NO_MATCH');
  assert.equal(evaluateRule(event({ ...udp, localPort: 0, processName: null }), udpRule).outcome, 'INDETERMINATE');
});

test('invalid configuration and IP operators outside NETWORK address fields are rejected', () => {
  for (const address of ['', 'fixture.test', '::/0', '0.0.0.0', '::', '::1%bad']) {
    assert.throws(() => rule('remote-ip', { address }));
  }
  for (const remotePort of [0, 65536, '443']) assert.throws(() => rule('remote-ip', { address: '::1', remotePort }));
  assert.throws(() => rule('listener', { address: '::1', provenance: ' ' }));
  const definition = { ...rule('listener', { address: '::1' }),
    condition: { operator: 'ipEquals', field: 'processName', value: '::1' } };
  assert.equal(evaluateRule(event(listener), definition).explanationCode, 'INVALID_RULE');
  assert.equal(evaluateRule({ ...event(listener), category: 'FILE' }, rule('listener', { address: '::1' })).outcome, 'NOT_APPLICABLE');
});
