const { explanationPolicy } = require('./ruleExplanationPolicy');
const { z } = require('zod');
const { canonicalAddress } = require('../utils/networkAddress');
const { ruleIdentity, windowsName, equals, registerBuiltInRule } = require('./builtInRuleRegistry');

const address = z.string().max(64).transform(canonicalAddress).pipe(z.string());
const localPort = z.number().int().min(0).max(65535);
const shared = {
  ...ruleIdentity,
  provenance: z.string().trim().min(1).max(512).refine((value) => !/[\x00-\x1f]/.test(value)),
};
const configuration = z.discriminatedUnion('pattern', [
  z.strictObject({ ...shared, pattern: z.literal('remote-ip'), address: address.refine((value) => !['0.0.0.0', '::'].includes(value.split('%')[0])),
    remotePort: localPort.min(1).optional() }),
  z.strictObject({ ...shared, pattern: z.literal('listener'), address, localPort: localPort.optional() }),
  z.strictObject({ ...shared, pattern: z.literal('process-binding'), address, localPort,
    processName: windowsName, protocol: z.enum(['TCP', 'UDP']) }),
]);

const buildNetworkRule = (input) => {
  const config = configuration.parse(input);
  const remote = config.pattern === 'remote-ip';
  const processBinding = config.pattern === 'process-binding';
  const protocol = processBinding ? config.protocol : 'TCP';
  const kind = remote ? 'TCP_CONNECTION' : protocol === 'TCP' ? 'TCP_LISTENER' : 'UDP_ENDPOINT';
  const addressField = remote ? 'remoteAddress' : 'localAddress';
  const conditions = [equals('observationKind', kind), equals('protocol', protocol),
    { operator: 'ipEquals', field: addressField, value: config.address }];
  const port = remote ? config.remotePort : config.localPort;
  if (port !== undefined) conditions.push(equals(remote ? 'remotePort' : 'localPort', port));
  if (processBinding) conditions.push(equals('processName', config.processName));

  return {
    key: `builtin.network-${config.pattern}.${config.name}`,
    version: config.version,
    ...explanationPolicy('network', config.pattern, config.version),
    grammarVersion: 1,
    category: 'NETWORK',
    eventTypes: ['NETWORK_CONNECTION_OBSERVED'],
    schemaVersions: [1],
    sources: ['windows.network'],
    title: remote ? 'Configured remote address observed' : processBinding
      ? 'Configured process binding observed' : 'Configured TCP listener observed',
    description: `Configured policy or indicator provenance: ${config.provenance}`,
    severity: 'LOW',
    confidence: remote ? 'LOW' : 'MEDIUM',
    evidenceFields: conditions.map(({ field }) => field),
    condition: { operator: 'all', conditions },
  };
};

const registerNetworkRule = async (db, input) => registerBuiltInRule(db, buildNetworkRule(input));

module.exports = { buildNetworkRule, registerNetworkRule };
